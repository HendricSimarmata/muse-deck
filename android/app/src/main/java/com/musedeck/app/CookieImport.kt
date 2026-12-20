package com.musedeck.app

import org.json.JSONArray
import org.json.JSONObject

/**
 * Impor cookie sesi Muse MILIK PENGGUNA SENDIRI untuk satu akun.
 *
 * Cookie sesi setara kunci masuk akun: nilainya tidak pernah masuk
 * log, UI (selain jumlahnya), laporan diagnostik, atau repo. Di
 * perangkat disimpan terenkripsi AES-GCM dengan kunci Android
 * Keystore per akun (lihat Store), hanya disuntikkan ke WebView
 * akun itu, dan hanya untuk host muse.ai / subdomainnya. Domain
 * lain ditolak supaya cookie situs lain tidak ikut tertanam.
 */

data class ImportedCookie(
    val name: String,
    val value: String,
    val domain: String,
    val path: String
)

class CookieImportException(message: String) : Exception(message)

private const val MAX_COOKIE_TEXT = 64 * 1024
private const val MAX_COOKIES = 100
private val COOKIE_NAME = Regex("""[!#$%&'*+\-.^_`|~0-9A-Za-z]+""")

private fun checkedDomain(raw: String?): String {
    val domain = raw?.trim()?.lowercase()?.trimStart('.')?.trimEnd('.')
        .orEmpty()
    if (domain.isEmpty()) return "muse.ai"
    if (domain != "muse.ai" && !domain.endsWith(".muse.ai")) {
        throw CookieImportException(
            "Domain cookie \"$domain\" ditolak: hanya muse.ai dan " +
                "subdomainnya yang diterima."
        )
    }
    return domain
}

private fun checkedCookie(
    name: String?,
    value: String?,
    domain: String?,
    path: String?
): ImportedCookie {
    val n = name?.trim().orEmpty()
    val v = value?.trim().orEmpty()
    if (!COOKIE_NAME.matches(n)) {
        throw CookieImportException("Nama cookie tidak valid: \"$n\".")
    }
    if (v.isEmpty() || v.any { it.isISOControl() || it.isWhitespace() || it == ';' }) {
        throw CookieImportException("Nilai cookie \"$n\" tidak valid.")
    }
    val p = path?.trim().orEmpty().ifEmpty { "/" }
    // ';' di path adalah injeksi atribut Set-Cookie (mis.
    // "/;Domain=evil.example") saat header suntik dibangun.
    if (!p.startsWith("/") ||
        p.any { it.isISOControl() || it.isWhitespace() || it == ';' }
    ) {
        throw CookieImportException("Path cookie \"$n\" tidak valid.")
    }
    return ImportedCookie(n, v, checkedDomain(domain), p)
}

/**
 * Parse teks tempelan pengguna. Format yang diterima:
 * 1. Header cookie: `nama=nilai; nama2=nilai2`
 * 2. JSON array: `[{"name":"..","value":"..","domain":"..","path":"/"}]`
 * 3. JSON object: `{"nama":"nilai", ...}`
 * Atribut Set-Cookie (Domain/Path/Expires/Secure/HttpOnly/SameSite)
 * pada format header dihormati/dilewati, bukan jadi cookie sendiri.
 */
fun parseCookieImport(raw: String?): List<ImportedCookie> {
    val text = raw?.trim().orEmpty()
    if (text.isEmpty()) {
        throw CookieImportException("Teks cookie kosong.")
    }
    if (text.length > MAX_COOKIE_TEXT) {
        throw CookieImportException("Teks cookie terlalu besar (maks 64 KB).")
    }
    val cookies = when {
        text.startsWith("[") -> parseJsonArray(text)
        text.startsWith("{") -> parseJsonObject(text)
        else -> parseHeader(text)
    }
    if (cookies.isEmpty()) {
        throw CookieImportException("Tidak ada cookie yang terbaca.")
    }
    if (cookies.size > MAX_COOKIES) {
        throw CookieImportException("Terlalu banyak cookie (maks $MAX_COOKIES).")
    }
    // Nama+domain+path sama: yang terakhir menang.
    return cookies.associateBy { Triple(it.name, it.domain, it.path) }
        .values.toList()
}

private fun parseHeader(text: String): List<ImportedCookie> {
    val result = mutableListOf<ImportedCookie>()
    var domain: String? = null
    var path: String? = null
    // Atribut Set-Cookie berlaku untuk cookie sebelumnya; kumpulkan
    // dulu pasangan mentah lalu terapkan atribut global sederhana.
    val pairs = mutableListOf<Pair<String, String>>()
    for (part in text.split(';')) {
        val piece = part.trim()
        if (piece.isEmpty()) continue
        val eq = piece.indexOf('=')
        val name = if (eq >= 0) piece.substring(0, eq).trim() else piece
        val value = if (eq >= 0) piece.substring(eq + 1).trim() else ""
        when (name.lowercase()) {
            "domain" -> domain = value
            "path" -> path = value
            "expires", "max-age", "secure", "httponly", "samesite",
            "partitioned" -> Unit
            else -> pairs.add(name to value)
        }
    }
    for ((name, value) in pairs) {
        result.add(checkedCookie(name, value, domain, path))
    }
    return result
}

private fun parseJsonArray(text: String): List<ImportedCookie> {
    val arr = try {
        JSONArray(text)
    } catch (e: Exception) {
        throw CookieImportException("JSON cookie tidak terbaca.")
    }
    val result = mutableListOf<ImportedCookie>()
    for (i in 0 until arr.length()) {
        val obj = arr.optJSONObject(i)
            ?: throw CookieImportException("Entri cookie JSON ke-${i + 1} rusak.")
        result.add(
            checkedCookie(
                obj.optString("name", ""),
                obj.optString("value", ""),
                obj.optString("domain", ""),
                obj.optString("path", "/")
            )
        )
    }
    return result
}

private fun parseJsonObject(text: String): List<ImportedCookie> {
    val obj = try {
        JSONObject(text)
    } catch (e: Exception) {
        throw CookieImportException("JSON cookie tidak terbaca.")
    }
    val result = mutableListOf<ImportedCookie>()
    val keys = obj.keys()
    while (keys.hasNext()) {
        val name = keys.next()
        result.add(checkedCookie(name, obj.optString(name, ""), null, "/"))
    }
    return result
}

/** Serialisasi untuk penyimpanan terenkripsi (bukan untuk ditampilkan). */
fun serializeCookies(cookies: List<ImportedCookie>): String {
    val arr = JSONArray()
    for (cookie in cookies) {
        arr.put(
            JSONObject()
                .put("name", cookie.name)
                .put("value", cookie.value)
                .put("domain", cookie.domain)
                .put("path", cookie.path)
        )
    }
    return arr.toString()
}

fun deserializeCookies(text: String): List<ImportedCookie> =
    parseCookieImport(text)

/** Baris Set-Cookie untuk CookieManager WebView akun ini. */
fun cookieHeaderValue(cookie: ImportedCookie): String =
    "${cookie.name}=${cookie.value}; Domain=${cookie.domain}; " +
        "Path=${cookie.path}; Secure"
