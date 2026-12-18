package com.musedeck.app

import java.net.HttpURLConnection
import java.net.URL

/**
 * Probe IP publik dari dalam aplikasi. Karena tunnel hanya mencakup
 * package ini (IncludedApplications), probe ini melihat IP yang sama
 * dengan yang dilihat WebView akun — itulah buktinya sebelum status
 * boleh jadi "Terhubung".
 *
 * Layanan cek IP melihat IP yang sedang dipakai (asli saat VPN mati,
 * IP VPN saat nyala), tidak melihat akun Muse. Sama seperti desktop.
 */
object IpProbe {
    private val ENDPOINTS = listOf(
        "https://api.ipify.org",
        "https://api64.ipify.org",
        "https://icanhazip.com"
    )
    private val IP_RE = Regex("^[0-9a-fA-F:.]{3,45}$")

    /** Panggil dari thread latar. Null bila semua endpoint gagal. */
    fun fetchPublicIp(timeoutMs: Int = 8_000): String? {
        for (endpoint in ENDPOINTS) {
            try {
                val conn = URL(endpoint).openConnection() as HttpURLConnection
                conn.connectTimeout = timeoutMs
                conn.readTimeout = timeoutMs
                conn.instanceFollowRedirects = true
                conn.setRequestProperty("User-Agent", "MuseDeck")
                conn.inputStream.bufferedReader().use { reader ->
                    val body = reader.readText().trim()
                    if (IP_RE.matches(body)) return body
                }
            } catch (e: Exception) {
                // Coba endpoint cadangan berikutnya.
            }
        }
        return null
    }
}
