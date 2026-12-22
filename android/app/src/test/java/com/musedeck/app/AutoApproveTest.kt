package com.musedeck.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AutoApproveTest {

    private fun config(enabled: Boolean = true) = AutoApproveConfig(
        enabled = enabled,
        warned = true,
        trustedSites = listOf("example.com"),
        trustedCategories = listOf("download"),
        trustedChats = listOf("/chat/abc")
    )

    private fun card(summary: String): ApprovalCard {
        val site = summary.split(Regex("\\s+"))
            .map { it.trim { c -> !c.isLetterOrDigit() && c != '.' && c != '-' } }
            .firstNotNullOfOrNull { sanitizeTrustSite(it) } ?: ""
        return ApprovalCard("abc123", site, summary).sanitized()!!
    }

    @Test
    fun defaultIsFullyOff() {
        val config = AutoApproveConfig()
        assertFalse(config.enabled)
        assertFalse(config.warned)
        assertTrue(config.trustedSites.isEmpty())
        assertTrue(config.trustedCategories.isEmpty())
        assertTrue(config.trustedChats.isEmpty())
        assertEquals(
            AutoApproveDecision.Ignore,
            autoApproveDecide(
                config, true,
                card("Allow Muse to open example.com? Allow Deny"),
                "/chat/abc"
            )
        )
    }

    @Test
    fun trustedSiteCategoryAndChatClick() {
        val config = config()
        assertEquals(
            AutoApproveDecision.Click(AutoApproveMatchedBy.SITE),
            autoApproveDecide(
                config, true,
                card("Allow Muse to open example.com? Allow Deny"),
                "/chat/other"
            )
        )
        assertEquals(
            AutoApproveDecision.Click(AutoApproveMatchedBy.CATEGORY),
            autoApproveDecide(
                config, true,
                card("Allow Muse to download the report? Allow Deny"),
                "/chat/other"
            )
        )
        assertEquals(
            AutoApproveDecision.Click(AutoApproveMatchedBy.CHAT),
            autoApproveDecide(
                config, true,
                card("Allow Muse to do something new? Allow Deny"),
                "/chat/abc"
            )
        )
    }

    @Test
    @Test
    fun smartAutoApprovesLowRiskOnly() {
        val smart = AutoApproveConfig(enabled = true, smart = true, warned = true)
        assertEquals(
            AutoApproveDecision.Click(AutoApproveMatchedBy.SMART),
            autoApproveDecide(smart, true,
                card("Allow Muse to open example.org? Allow Deny"), "/chat/x")
        )
        assertEquals(
            AutoApproveDecision.Pending(checkout = false),
            autoApproveDecide(smart, true,
                card("Allow Muse to post this update? Allow Deny"), "/chat/x")
        )
        assertEquals(
            AutoApproveDecision.Pending(checkout = false),
            autoApproveDecide(smart, true,
                card("Allow Muse to delete all files? Allow Deny"), "/chat/x")
        )
    }

    @Test
    fun unknownCardIsPendingAndTrustIsPerAccount() {
        assertEquals(
            AutoApproveDecision.Pending(checkout = false),
            autoApproveDecide(
                config(), true,
                card("Allow Muse to open unknown.example.org? Allow Deny"),
                "/chat/other"
            )
        )
        val other = AutoApproveConfig(enabled = true, warned = true)
        assertEquals(
            AutoApproveDecision.Pending(checkout = false),
            autoApproveDecide(
                other, true,
                card("Allow Muse to open example.com? Allow Deny"),
                "/chat/abc"
            )
        )
    }

    @Test
    fun closedGatesNeverClick() {
        assertEquals(
            AutoApproveDecision.Ignore,
            autoApproveDecide(
                config(), gatesOpen = false,
                card("Allow Muse to open example.com? Allow Deny"),
                "/chat/abc"
            )
        )
    }

    @Test
    fun checkoutNeverClicksEvenWhenTrusted() {
        val summaries = listOf(
            "Allow Muse to complete checkout on example.com? Allow Deny",
            "Allow Muse to buy this item on example.com? Allow Deny",
            "Allow Muse to pay for the order on example.com? Allow Deny",
            "Allow Muse to download the invoice from example.com? Allow Deny",
            "Izinkan Muse membeli barang di example.com? Izinkan Tolak",
            "Izinkan Muse membayar tagihan di example.com? Izinkan Tolak",
            "Allow Muse to open example.com, total Rp 150.000? Allow Deny",
            "Allow Muse to open example.com for \$12? Allow Deny",
            "Izinkan Muse membuka example.com seharga 50 ribu? Izinkan Tolak",
            "Allow Muse to subscribe on example.com? Allow Deny",
            "Allow Muse to place the order in the cart? Allow Deny",
            "Izinkan Muse checkout di example.com? Izinkan Tolak"
        )
        for (summary in summaries) {
            assertEquals(
                summary,
                AutoApproveDecision.Pending(checkout = true),
                autoApproveDecide(config(), true, card(summary), "/chat/abc")
            )
        }
    }

    @Test
    fun checkoutFalseFriendsStayClickable() {
        assertFalse(
            isCheckoutText(
                "Allow Muse to open example.com in order to read it"
            )
        )
        assertFalse(
            isCheckoutText("Allow Muse to pay attention to example.com")
        )
        assertFalse(
            isCheckoutText(
                "Allow Muse to open buyer-guide.example.com"
            )
        )
        assertFalse(isCheckoutText("Izinkan Muse membuka example.com"))
    }

    @Test
    fun categoriesAreDerivedFromCardText() {
        val cases = mapOf(
            "Allow Muse to open example.com?" to "open-site",
            "Izinkan Muse membuka situs berita?" to "open-site",
            "Allow Muse to send an email to the team?" to "send-email",
            "Izinkan Muse mengirim surel?" to "send-email",
            "Allow Muse to send a message on WhatsApp?" to "send-message",
            "Izinkan Muse kirim pesan ke grup?" to "send-message",
            "Allow Muse to post this update?" to "post",
            "Izinkan Muse posting pengumuman?" to "post",
            "Allow Muse to download the file?" to "download",
            "Izinkan Muse mengunduh berkas?" to "download",
            "Allow Muse to upload the photo?" to "upload",
            "Izinkan Muse unggah foto?" to "upload",
            "Allow Muse to use this connector?" to "connector",
            "Izinkan Muse memakai konektor ini?" to "connector",
            "Allow Muse to access your device?" to "device",
            "Izinkan Muse mengakses perangkat?" to "device"
        )
        for ((text, want) in cases) {
            assertEquals(text, want, autoApproveCategoryFor(text, false))
        }
        assertNull(
            autoApproveCategoryFor(
                "Allow Muse to do something entirely new?", false
            )
        )
        assertEquals(
            "open-site",
            autoApproveCategoryFor("Allow Muse to use example.com?", true)
        )
        for (category in AUTO_APPROVE_CATEGORIES) {
            assertEquals(
                category, sanitizeTrustValue("category", category)
            )
        }
        assertNull(sanitizeTrustValue("category", "everything"))
    }

    @Test
    fun siteAndChatValidation() {
        assertEquals("example.com", sanitizeTrustSite("Example.COM."))
        for (bad in listOf(
            "", "example", "https://example.com", "example.com/path",
            "example.com:8080", "muse.ai", "www.muse.ai",
            "report.pdf", "-bad.example.com", "bad..example.com",
            "exam ple.com"
        )) {
            assertNull(bad, sanitizeTrustSite(bad))
        }
        assertEquals("/chat/abc-123", sanitizeTrustChat("/chat/abc-123"))
        for (bad in listOf("", "/", "chat/abc", "/chat/a b", "/chat/abc?x=1")) {
            assertNull(bad, sanitizeTrustChat(bad))
        }
    }

    @Test
    fun forgedSiteClaimIsDropped() {
        val forged = ApprovalCard(
            "abc123", "example.com",
            "Allow Muse to do something else? Allow Deny"
        ).sanitized()!!
        assertEquals("", forged.site)
        assertEquals(
            AutoApproveDecision.Pending(checkout = false),
            autoApproveDecide(config(), true, forged, "/chat/other")
        )
    }

    @Test
    fun sanitizedConfigCapsAndForceOff() {
        val raw = AutoApproveConfig(
            enabled = true,
            warned = true,
            trustedSites = listOf(
                "example.com", "EXAMPLE.com", "muse.ai", "not a site"
            ),
            trustedCategories = listOf("download", "everything"),
            trustedChats = listOf("/chat/abc", "/")
        )
        val cleaned = raw.sanitized()
        assertTrue(cleaned.enabled)
        assertEquals(listOf("example.com"), cleaned.trustedSites)
        assertEquals(listOf("download"), cleaned.trustedCategories)
        assertEquals(listOf("/chat/abc"), cleaned.trustedChats)
        val imported = raw.sanitized(forceOff = true)
        assertFalse(imported.enabled)
        assertFalse(imported.warned)
        assertEquals(1, imported.trustedSites.size)
    }

    @Test
    fun logIsCappedAndSanitized() {
        val log = mutableListOf<AutoApproveLogEntry>()
        for (i in 0 until AUTO_APPROVE_LOG_CAP + 5) {
            pushAutoApproveLog(
                log,
                AutoApproveLogEntry(
                    i.toLong(), "a1", "example.com", "open-site",
                    "/chat/abc", "Allow Muse to open example.com?",
                    "site"
                )
            )
        }
        assertEquals(AUTO_APPROVE_LOG_CAP, log.size)
        assertEquals(5L, log.first().tsMs)
        val cleaned = sanitizeAutoApproveLog(
            listOf(
                AutoApproveLogEntry(
                    1L, "a1", "muse.ai", "everything", "/",
                    "x".repeat(500), "forged"
                )
            )
        )
        assertEquals("", cleaned[0].site)
        assertNull(cleaned[0].category)
        assertEquals("", cleaned[0].chat)
        assertEquals(AUTO_APPROVE_SUMMARY_CAP, cleaned[0].summary.length)
        assertEquals("", cleaned[0].matchedBy)
    }

    @Test
    fun scriptsCarryTheGuards() {
        val init = autoApproveInitScript(enabledSeed = false)
        assertTrue(init.contains("MuseDeckApprove.report"))
        assertTrue(init.contains("role=\"log\""))
        assertTrue(init.contains("var seed = false"))
        assertFalse(init.contains("127.0.0.1"))
        val update = autoApproveUpdateScript(enabled = true)
        assertTrue(update.contains("__museDeckAutoApprove', '1'"))
        val click = autoApproveClickScript(
            "abc123", "Allow Muse to open example.com?"
        )
        assertTrue(click.contains("isCheckout(card.text)"))
        assertTrue(
            click.contains("__museDeckAutoApproveClicked[target] = true")
        )
        for (keyword in AUTO_APPROVE_CHECKOUT_KEYWORDS) {
            assertTrue("page script missing $keyword", init.contains(keyword))
        }
    }
}
