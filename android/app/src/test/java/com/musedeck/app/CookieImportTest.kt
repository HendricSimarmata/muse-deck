package com.musedeck.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class CookieImportTest {

    @Test
    fun `format header terbaca`() {
        val cookies = parseCookieImport("sesi=abc123; tema=gelap")
        assertEquals(2, cookies.size)
        assertEquals("muse.ai", cookies[0].domain)
        assertEquals("/", cookies[0].path)
    }

    @Test
    fun `atribut set-cookie bukan cookie sendiri`() {
        val cookies = parseCookieImport(
            "sesi=abc; Domain=.muse.ai; Path=/chat; Secure; HttpOnly; " +
                "SameSite=Lax; Expires=Wed, 01 Jan 2030 00:00:00 GMT"
        )
        assertEquals(1, cookies.size)
        assertEquals("muse.ai", cookies[0].domain)
        assertEquals("/chat", cookies[0].path)
    }

    @Test
    fun `format json array dan object`() {
        val arr = parseCookieImport(
            """[{"name":"sesi","value":"abc","domain":".muse.ai","path":"/"}]"""
        )
        assertEquals(1, arr.size)
        assertEquals("abc", arr[0].value)
        val obj = parseCookieImport("""{"sesi":"abc","tema":"gelap"}""")
        assertEquals(2, obj.size)
    }

    @Test
    fun `domain luar muse ai ditolak`() {
        assertThrows(CookieImportException::class.java) {
            parseCookieImport(
                """[{"name":"sesi","value":"abc","domain":"evil.com"}]"""
            )
        }
        assertThrows(CookieImportException::class.java) {
            parseCookieImport("sesi=abc; Domain=muse.ai.evil.com")
        }
    }

    @Test
    fun `input rusak ditolak`() {
        for (bad in listOf(null, "", "   ", "tanpa-sama-dengan", "=nilai",
            "nama=", "nama=nilai ada spasi", "[{rusak]", "{rusak}")) {
            assertThrows(
                "harus ditolak: $bad", CookieImportException::class.java
            ) { parseCookieImport(bad) }
        }
    }

    @Test
    fun `serialisasi bolak-balik dan header suntik`() {
        val cookies = parseCookieImport("sesi=abc123; tema=gelap")
        val restored = deserializeCookies(serializeCookies(cookies))
        assertEquals(cookies, restored)
        val header = cookieHeaderValue(cookies[0])
        assertTrue(header.startsWith("sesi=abc123; Domain=muse.ai; Path=/"))
        assertTrue(header.contains("Secure"))
    }

    @Test
    fun `path cookie injeksi atribut ditolak`() {
        assertThrows(CookieImportException::class.java) {
            parseCookieImport(
                "[{\"name\":\"a\",\"value\":\"b\"," +
                    "\"path\":\"/;Domain=evil.example\"}]"
            )
        }
    }

    @Test
    fun `duplikat nama yang terakhir menang`() {
        val cookies = parseCookieImport("sesi=lama; sesi=baru")
        assertEquals(1, cookies.size)
        assertEquals("baru", cookies[0].value)
    }
}
