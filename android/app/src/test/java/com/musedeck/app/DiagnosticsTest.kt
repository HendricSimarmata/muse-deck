package com.musedeck.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DiagnosticsTest {

    @Test
    fun `redaksi menyamarkan email kunci dan token`() {
        val raw = "login nama@contoh.com PrivateKey = abcdefghij " +
            "token=xyz123 " + "A".repeat(44)
        val clean = redactSensitive(raw)
        assertFalse(clean.contains("nama@contoh.com"))
        assertFalse(clean.contains("abcdefghij"))
        assertFalse(clean.contains("xyz123"))
        assertFalse(clean.contains("A".repeat(44)))
    }

    @Test
    fun `ekor log mulai dari baris utuh`() {
        val log = "baris-satu\nbaris-dua\nbaris-tiga\n"
        assertEquals(log, trimLogTail(log, 1_000))
        val trimmed = trimLogTail(log, 12)
        assertTrue(trimmed.startsWith("baris-"))
        assertFalse(trimmed.contains("satu"))
    }

    @Test
    fun `laporan dua bahasa tanpa data pribadi`() {
        val info = DiagnosticsInfo(
            appVersion = "0.2.4",
            versionCode = 6,
            androidRelease = "15",
            sdkInt = 35,
            device = "Google Pixel",
            webViewVersion = "130.0",
            multiProfileSupported = true,
            accountCount = 2,
            profileCount = 1,
            selectedProfile = "Australia (host:443)",
            vpnStatus = "CONNECTED",
            uiLanguage = "INDONESIAN",
            isolationSummary = "tz=auto lang=auto",
            updateAutoCheck = true,
            updateNotify = false,
            skippedUpdateVersion = null,
            previousCrash = false,
            customDownloadFolder = false,
            notifyVpnEvents = true,
            notifyDownloads = true,
            notifySound = false,
            logTail = "2026-12-18 app_start email=rahasia@contoh.com"
        )
        val id = buildDiagnosticsReport(info, UiLanguage.INDONESIAN)
        assertTrue(id.contains("Versi aplikasi: 0.2.4 (6)"))
        assertTrue(id.contains("tidak memuat nama akun"))
        assertFalse(id.contains("rahasia@contoh.com"))
        val en = buildDiagnosticsReport(info, UiLanguage.ENGLISH)
        assertTrue(en.contains("App version: 0.2.4 (6)"))
        assertTrue(en.contains("diagnostics report"))
    }
}
