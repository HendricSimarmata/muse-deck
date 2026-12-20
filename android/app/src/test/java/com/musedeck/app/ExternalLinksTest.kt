package com.musedeck.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.URLEncoder

class ExternalLinksTest {
    @Test
    fun externalHttpsLinkIsOpened() {
        assertEquals(
            "https://github.com/moccalatte/muse-deck/releases",
            ExternalLinks.externalTarget(
                "https://github.com/moccalatte/muse-deck/releases"
            )
        )
    }

    @Test
    fun internalAndAuthLinksStayInApp() {
        for (raw in listOf(
            "https://muse.ai/chat/123",
            "https://www.muse.ai/",
            "https://accounts.google.com/signin",
            "https://www.facebook.com/login"
        )) {
            assertNull(raw, ExternalLinks.externalTarget(raw))
        }
    }

    @Test
    fun dangerousSchemesAreRefused() {
        for (raw in listOf(
            "file:///etc/passwd",
            "javascript:alert(1)",
            "intent://scan/#Intent;scheme=zxing;end"
        )) {
            assertNull(raw, ExternalLinks.externalTarget(raw))
        }
    }

    @Test
    fun schemeCaseAndTrailingDotHost() {
        assertEquals(
            "HTTPS://github.com/moccalatte/muse-deck",
            ExternalLinks.externalTarget(
                "HTTPS://github.com/moccalatte/muse-deck"
            )
        )
        // Titik akar FQDN: host internal yang sama, tetap di aplikasi.
        assertNull(ExternalLinks.externalTarget("https://muse.ai./chat"))
        assertTrue(ExternalLinks.isInAppHost("www.muse.ai."))
    }

    @Test
    fun signalRoundTrips() {
        val target =
            "https://github.com/moccalatte/muse-deck/releases/tag/v0.3.3?x=1&y=2"
        val path = ExternalLinks.SIGNAL_PREFIX +
            URLEncoder.encode(target, "UTF-8")
        assertTrue(ExternalLinks.isSignalPath(path))
        assertEquals(target, ExternalLinks.parseSignal(path))
    }

    @Test
    fun signalToInternalIsRefused() {
        val path = ExternalLinks.SIGNAL_PREFIX +
            URLEncoder.encode("https://muse.ai/chat", "UTF-8")
        assertNull(ExternalLinks.parseSignal(path))
    }

    @Test
    fun signalNeedsInAppSourceOrGesture() {
        // Dari halaman muse.ai/login: boleh (klik tautan keluar).
        assertTrue(ExternalLinks.shouldOpenSignal("muse.ai", false))
        assertTrue(
            ExternalLinks.shouldOpenSignal("accounts.google.com", false)
        )
        // Halaman luar tanpa ketukan tidak boleh melempar browser.
        assertFalse(ExternalLinks.shouldOpenSignal("evil.example", false))
        assertFalse(ExternalLinks.shouldOpenSignal(null, false))
        // Ketukan sungguhan di halaman luar tetap membuka tautan.
        assertTrue(ExternalLinks.shouldOpenSignal("evil.example", true))
    }
}
