package com.musedeck.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AccountEmailTest {

    @Test
    fun `email valid dinormalisasi`() {
        assertEquals("nama@contoh.com", normalizeEmail("  Nama@Contoh.COM "))
        assertEquals("a.b+tag@sub.domain.co.id", normalizeEmail("a.b+tag@sub.domain.co.id"))
    }

    @Test
    fun `email rusak ditolak`() {
        for (bad in listOf(
            null, "", "tanpa-at", "a@b", "a@@b.com", "@b.com", "a@.com",
            "a@b..com", ".a@b.com", "a.@b.com", "a b@c.com", "a@c.c",
            "a@-b.com", "a@b-.com", "a@b.123"
        )) {
            assertNull("harus ditolak: $bad", normalizeEmail(bad))
        }
    }

    @Test
    fun `autofill hanya host muse ai`() {
        assertTrue(isAutofillHost("muse.ai"))
        assertTrue(isAutofillHost("www.muse.ai"))
        assertTrue(isAutofillHost("MUSE.AI"))
        assertFalse(isAutofillHost("muse.ai.evil.com"))
        assertFalse(isAutofillHost("evil-muse.ai"))
        assertFalse(isAutofillHost("google.com"))
        assertFalse(isAutofillHost(null))
    }

    @Test
    fun `syarat autofill semua harus lolos`() {
        assertTrue(shouldAutofillEmail("muse.ai", "a@b.com", true, false))
        assertFalse(shouldAutofillEmail("muse.ai", "a@b.com", false, false))
        assertFalse(shouldAutofillEmail("muse.ai", "a@b.com", true, true))
        assertFalse(shouldAutofillEmail("muse.ai", "", true, false))
        assertFalse(shouldAutofillEmail("muse.ai", "rusak", true, false))
        assertFalse(shouldAutofillEmail("example.com", "a@b.com", true, false))
    }

    @Test
    fun `script tidak menyentuh password dan hanya field kosong`() {
        val script = emailAutofillScript("a@b.com")
        assertTrue(script.contains("\"a@b.com\""))
        assertTrue(script.contains("type === 'password'"))
        assertTrue(script.contains("el.value.trim() !== ''"))
        assertFalse(script.contains("querySelectorAll('input[type=password]')"))
    }

    @Test
    fun `literal js ter-escape`() {
        assertEquals("\"a\\\"b\\\\c\"", jsStringLiteral("a\"b\\c"))
        assertEquals("\"\\u003c/script\\u003e\"", jsStringLiteral("</script>"))
    }
}
