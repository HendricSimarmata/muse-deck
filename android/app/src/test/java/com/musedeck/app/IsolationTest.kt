package com.musedeck.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class IsolationTest {

    @Test
    fun `deteksi SG dari nama dan endpoint`() {
        assertEquals(
            "Asia/Singapore" to "en-SG",
            detectLocation("SG - Laksa", "sin-170.example.com:443")
        )
        assertEquals(
            "Asia/Singapore" to "en-SG",
            detectLocation("Singapore", null)
        )
    }

    @Test
    fun `auto vpn ikut profil, direct sistem`() {
        val s = IsolationSettings()
        val vpn = effectiveIsolation(s, true, "SG - Laksa", "sin-1.example.com:443")
        assertEquals("Asia/Singapore", vpn.timeZone)
        assertEquals("en-SG", vpn.language)
        val direct = effectiveIsolation(s, false, "SG - Laksa", null)
        assertNull(direct.timeZone)
        assertNull(direct.language)
    }

    @Test
    fun `auto vpn tak terdeteksi jatuh ke UTC bukan zona asli`() {
        val eff = effectiveIsolation(IsolationSettings(), true, "Profil saya", "vpn.example.org:51820")
        assertEquals("UTC", eff.timeZone)
        assertEquals("en-US", eff.language)
    }

    @Test
    fun `custom dan system dihormati, nilai rusak disanitasi`() {
        val custom = IsolationSettings(
            tzMode = IsolationMode.CUSTOM, tzCustom = "America/New_York",
            langMode = IsolationMode.CUSTOM, langCustom = "en-US"
        )
        assertEquals("America/New_York", effectiveIsolation(custom, false, null, null).timeZone)
        val system = IsolationSettings(
            tzMode = IsolationMode.SYSTEM, langMode = IsolationMode.SYSTEM
        )
        assertNull(effectiveIsolation(system, true, "SG", null).timeZone)
        assertEquals("UTC", sanitizeZone("'; alert(1); //"))
        assertEquals("en-US", sanitizeLanguage("x';evil"))
    }

    @Test
    fun `script memuat zona bahasa dan blokir geo webrtc`() {
        val script = isolationScript(EffectiveIsolation("Asia/Singapore", "en-SG"))
        assertTrue(script.contains("'Asia/Singapore'"))
        assertTrue(script.contains("'en-SG'"))
        assertTrue(script.contains("getCurrentPosition"))
        assertTrue(script.contains("RTCPeerConnection"))
        assertTrue(script.contains("getTimezoneOffset"))
        // Mic/kamera: prompt (dialog native memutuskan), bukan denied
        // palsu; geolocation tetap denied; RTC tetap diblokir walau
        // mikrofon diizinkan (tidak ada IP leak lewat WebRTC).
        assertTrue(script.contains("'camera', 'microphone'"))
        assertTrue(script.contains("state: 'prompt'"))
        assertTrue(script.contains("'geolocation', 'notifications'"))
        assertTrue(script.contains("window.RTCPeerConnection = BlockedRTC"))
    }
}
