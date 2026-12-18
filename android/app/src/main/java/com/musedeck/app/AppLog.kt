package com.musedeck.app

import android.content.Context
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Log peristiwa lokal untuk diagnostik startup/error.
 *
 * Hanya kode peristiwa + ringkasan aman (mis. "vpn_failed",
 * "import_failed: <pesan parser>"). JANGAN pernah menulis isi .conf,
 * private key, email, password, cookie, atau URL berisi token ke sini.
 * File dibatasi ukurannya (ekor dipertahankan) dan tidak pernah
 * dikirim ke mana pun kecuali pengguna sendiri membagikan laporan
 * diagnostik.
 */
object AppLog {
    private const val MAX_LOG_CHARS = 64_000
    private var logFile: File? = null
    private var crashFile: File? = null

    @Synchronized
    fun init(context: Context) {
        if (logFile != null) return
        val dir = File(context.applicationContext.filesDir, "logs")
            .apply { mkdirs() }
        logFile = File(dir, "app.log")
        crashFile = File(dir, "last-crash.txt")
        installCrashHandler()
    }

    @Synchronized
    fun log(event: String) {
        val file = logFile ?: return
        try {
            val stamp = SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US)
                .format(Date())
            val safe = redactSensitive(event.replace('\n', ' ')).take(500)
            file.appendText("$stamp $safe\n")
            if (file.length() > MAX_LOG_CHARS) {
                file.writeText(trimLogTail(file.readText(), MAX_LOG_CHARS / 2))
            }
        } catch (e: Exception) {
            // Log tidak boleh menjatuhkan aplikasi.
        }
    }

    @Synchronized
    fun readTail(maxChars: Int = 8_000): String {
        val file = logFile ?: return ""
        return try {
            if (file.exists()) trimLogTail(file.readText(), maxChars) else ""
        } catch (e: Exception) {
            ""
        }
    }

    /** True bila proses sebelumnya berhenti karena crash belum dilihat. */
    @Synchronized
    fun hasUnseenCrash(): Boolean = crashFile?.exists() == true

    @Synchronized
    fun readCrash(): String {
        val file = crashFile ?: return ""
        return try {
            if (file.exists()) redactSensitive(file.readText().take(8_000)) else ""
        } catch (e: Exception) {
            ""
        }
    }

    @Synchronized
    fun consumeCrash() {
        try {
            crashFile?.delete()
        } catch (e: Exception) {
            // Abaikan: penanda crash bukan data penting.
        }
    }

    private fun installCrashHandler() {
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, error ->
            try {
                val stamp = SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US)
                    .format(Date())
                val trace = error.stackTraceToString().take(6_000)
                crashFile?.writeText(
                    redactSensitive("$stamp crash thread=${thread.name}\n$trace")
                )
                log("crash ${error.javaClass.simpleName}")
            } catch (e: Exception) {
                // Jangan menutupi crash asli.
            }
            previous?.uncaughtException(thread, error)
        }
    }
}
