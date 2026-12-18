package com.musedeck.app

/**
 * Laporan diagnostik yang bisa dibagikan pengguna + perapian log.
 *
 * Aturan keras: laporan TIDAK memuat nama akun, email, isi .conf,
 * private key, password, cookie, atau token. Hanya versi, perangkat,
 * keadaan fitur, dan ekor log peristiwa (kode peristiwa, bukan isi
 * rahasia). [redactSensitive] adalah lapis terakhir sebelum dibagikan.
 * Modul murni (tanpa Android) supaya bisa di-unit-test.
 */

data class DiagnosticsInfo(
    val appVersion: String,
    val versionCode: Int,
    val androidRelease: String,
    val sdkInt: Int,
    val device: String,
    val webViewVersion: String,
    val multiProfileSupported: Boolean,
    val accountCount: Int,
    val profileCount: Int,
    val selectedProfile: String?,
    val vpnStatus: String,
    val uiLanguage: String,
    val isolationSummary: String,
    val updateAutoCheck: Boolean,
    val updateNotify: Boolean,
    val skippedUpdateVersion: String?,
    val previousCrash: Boolean,
    val customDownloadFolder: Boolean,
    val notifyVpnEvents: Boolean,
    val notifyDownloads: Boolean,
    val notifySound: Boolean,
    val logTail: String
)

private val EMAIL_PATTERN =
    Regex("""[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}""")
private val SECRET_ASSIGNMENT = Regex(
    """(?i)(privatekey|presharedkey|password|passwd|token|secret|cookie|authorization)\s*[:=]\s*\S+"""
)
private val LONG_BASE64 = Regex("""[A-Za-z0-9+/]{40,}={0,2}""")

/** Samarkan pola rahasia yang mungkin nyasar ke log sebelum dibagikan. */
fun redactSensitive(text: String): String = text
    .replace(SECRET_ASSIGNMENT) { "${it.groupValues[1]}=[disembunyikan]" }
    .replace(EMAIL_PATTERN, "[email disembunyikan]")
    .replace(LONG_BASE64, "[token disembunyikan]")

/** Potong log ke ekor maksimum [maxChars], mulai dari awal baris utuh. */
fun trimLogTail(text: String, maxChars: Int): String {
    if (text.length <= maxChars) return text
    val cut = text.substring(text.length - maxChars)
    val firstNewline = cut.indexOf('\n')
    return if (firstNewline >= 0) cut.substring(firstNewline + 1) else cut
}

fun buildDiagnosticsReport(info: DiagnosticsInfo, language: UiLanguage): String {
    val id = language == UiLanguage.INDONESIAN
    fun line(labelId: String, labelEn: String, value: Any?): String =
        "${if (id) labelId else labelEn}: $value"
    fun yesNo(value: Boolean): String =
        if (value) (if (id) "ya" else "yes") else (if (id) "tidak" else "no")
    val none = if (id) "(tidak ada)" else "(none)"
    return buildString {
        appendLine("Muse Deck — ${if (id) "laporan diagnostik" else "diagnostics report"}")
        appendLine(
            line(
                "Versi aplikasi", "App version",
                "${info.appVersion} (${info.versionCode})"
            )
        )
        appendLine(
            line(
                "Android", "Android",
                "${info.androidRelease} (API ${info.sdkInt})"
            )
        )
        appendLine(line("Perangkat", "Device", info.device))
        appendLine(line("WebView", "WebView", info.webViewVersion))
        appendLine(
            line(
                "Profil WebView terpisah didukung",
                "Separate WebView profiles supported",
                yesNo(info.multiProfileSupported)
            )
        )
        appendLine(line("Jumlah akun", "Accounts", info.accountCount))
        appendLine(line("Jumlah profil VPN", "VPN profiles", info.profileCount))
        appendLine(
            line(
                "Profil VPN terpilih", "Selected VPN profile",
                info.selectedProfile ?: none
            )
        )
        appendLine(line("Status VPN", "VPN status", info.vpnStatus))
        appendLine(line("Bahasa tampilan", "Display language", info.uiLanguage))
        appendLine(line("Isolasi privasi", "Privacy isolation", info.isolationSummary))
        appendLine(
            line(
                "Cek pembaruan otomatis", "Automatic update check",
                yesNo(info.updateAutoCheck)
            )
        )
        appendLine(
            line(
                "Notifikasi pembaruan berkala", "Periodic update notifications",
                yesNo(info.updateNotify)
            )
        )
        appendLine(
            line(
                "Versi pembaruan dilewati", "Skipped update version",
                info.skippedUpdateVersion ?: none
            )
        )
        appendLine(
            line(
                "Berhenti tidak normal sebelumnya", "Previous abnormal exit",
                yesNo(info.previousCrash)
            )
        )
        appendLine(
            line(
                "Folder download custom", "Custom download folder",
                yesNo(info.customDownloadFolder)
            )
        )
        appendLine(
            line(
                "Notifikasi VPN/download/suara",
                "VPN/download/sound notifications",
                "${yesNo(info.notifyVpnEvents)}/${yesNo(info.notifyDownloads)}" +
                    "/${yesNo(info.notifySound)}"
            )
        )
        appendLine()
        appendLine(
            if (id) {
                "Catatan: laporan ini tidak memuat nama akun, email, isi " +
                    ".conf, kunci, password, atau cookie."
            } else {
                "Note: this report contains no account names, emails, " +
                    ".conf contents, keys, passwords, or cookies."
            }
        )
        appendLine()
        appendLine(if (id) "Log peristiwa terakhir:" else "Recent event log:")
        val tail = redactSensitive(trimLogTail(info.logTail.trim(), 8_000))
        append(if (tail.isEmpty()) none else tail)
    }
}
