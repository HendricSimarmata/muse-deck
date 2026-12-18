package com.musedeck.app

/**
 * Status sesi + terakhir aktif per akun.
 *
 * Kuota/kredit Muse TIDAK ditampilkan: tidak ada jalur resmi/stabil
 * yang bisa dibaca aplikasi pihak ketiga, dan mengarang angka dari
 * endpoint internal yang tidak terdokumentasi adalah kebohongan UI.
 * Yang jujur bisa ditampilkan: halaman akun terakhir termuat di mana
 * (Muse / halaman login / belum dibuka) dan kapan terakhir aktif.
 * Modul murni (tanpa Android) supaya bisa di-unit-test.
 */

enum class SessionStatus { NOT_OPENED, MUSE_LOADED, LOGIN_PAGE, OTHER_PAGE }

/** Kategorikan URL terakhir akun tanpa menyimpan URL/query-nya. */
fun sessionStatusForUrl(host: String?, path: String?): SessionStatus {
    val h = host?.trim()?.lowercase() ?: return SessionStatus.NOT_OPENED
    if (h.isEmpty()) return SessionStatus.NOT_OPENED
    val segments = path?.lowercase().orEmpty()
        .split('/').filter { it.isNotEmpty() }
    val looksLogin = h == "accounts.google.com" || segments.any {
        it in setOf("login", "signin", "sign-in", "auth", "oauth", "authorize")
    }
    return when {
        looksLogin -> SessionStatus.LOGIN_PAGE
        h == "muse.ai" || h.endsWith(".muse.ai") -> SessionStatus.MUSE_LOADED
        else -> SessionStatus.OTHER_PAGE
    }
}

fun sessionStatusLabel(status: SessionStatus, language: UiLanguage): String {
    val id = language == UiLanguage.INDONESIAN
    // Jujur soal batasnya: "Sudah login" berarti halaman Muse
    // terakhir termuat (bukan halaman login), bukan janji sesi
    // server masih valid. Belum dibuka = belum diketahui.
    return when (status) {
        SessionStatus.NOT_OPENED ->
            if (id) "Belum diketahui (belum dibuka)"
            else "Unknown (not opened yet)"
        SessionStatus.MUSE_LOADED ->
            if (id) "Sudah login (halaman Muse termuat)"
            else "Signed in (Muse page loaded)"
        SessionStatus.LOGIN_PAGE ->
            if (id) "Belum login (halaman login)"
            else "Not signed in (login page)"
        SessionStatus.OTHER_PAGE ->
            if (id) "Belum diketahui (halaman lain)"
            else "Unknown (other page)"
    }
}

/** "baru saja" / "5 mnt lalu" / "3 jam lalu" / "2 hari lalu". */
fun relativeTimeLabel(lastActiveMs: Long, nowMs: Long, language: UiLanguage): String {
    val id = language == UiLanguage.INDONESIAN
    if (lastActiveMs <= 0L) {
        return if (id) "Terakhir aktif: belum pernah" else "Last active: never"
    }
    val diffMin = ((nowMs - lastActiveMs) / 60_000L).coerceAtLeast(0L)
    return when {
        diffMin < 1 -> if (id) "Terakhir aktif: baru saja" else "Last active: just now"
        diffMin < 60 ->
            if (id) "Terakhir aktif: $diffMin mnt lalu"
            else "Last active: $diffMin min ago"
        diffMin < 24 * 60 -> {
            val hours = diffMin / 60
            if (id) "Terakhir aktif: $hours jam lalu"
            else "Last active: $hours h ago"
        }
        else -> {
            val days = diffMin / (24 * 60)
            if (id) "Terakhir aktif: $days hari lalu"
            else "Last active: $days d ago"
        }
    }
}

/**
 * Shortcut keyboard fisik (hardware keyboard/tablet): Ctrl+1..9 pindah
 * akun, Ctrl+Tab akun berikut, Ctrl+Shift+Tab akun sebelum, Ctrl+T
 * tambah akun. Mengembalikan aksi atau null (biarkan WebView).
 * Keycode memakai nilai android.view.KeyEvent, ditulis sebagai angka
 * supaya modul ini murni: TAB=61, T=48, 1..9 = 8..16.
 */
sealed interface ShortcutAction {
    data class SwitchTo(val index: Int) : ShortcutAction
    data object NextAccount : ShortcutAction
    data object PreviousAccount : ShortcutAction
    data object AddAccount : ShortcutAction
}

fun shortcutAction(
    keyCode: Int,
    ctrlPressed: Boolean,
    shiftPressed: Boolean
): ShortcutAction? {
    if (!ctrlPressed) return null
    return when {
        keyCode in 8..16 -> ShortcutAction.SwitchTo(keyCode - 8)
        keyCode == 61 && shiftPressed -> ShortcutAction.PreviousAccount
        keyCode == 61 -> ShortcutAction.NextAccount
        keyCode == 48 -> ShortcutAction.AddAccount
        else -> null
    }
}

/** Nama file download aman: tanpa path, tanpa karakter kontrol. */
fun safeDownloadFileName(raw: String?): String {
    val cleaned = (raw ?: "")
        .substringAfterLast('/')
        .substringAfterLast('\\')
        .replace(Regex("[\\u0000-\\u001f\\u007f/:*?\"<>|]"), "_")
        .trim()
        .trim('.')
        .take(120)
        .trim()
    return cleaned.ifEmpty { "download" }
}
