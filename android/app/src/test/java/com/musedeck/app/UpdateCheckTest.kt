package com.musedeck.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class UpdateCheckTest {

    @Test
    fun `tag gabungan dan android lama terbaca, tag lain diabaikan`() {
        assertEquals("0.3.0", androidVersionFromTag("v0.3.0"))
        assertEquals("0.2.6", androidVersionFromTag("v0.2.6-android"))
        assertEquals("0.2.4", androidVersionFromTag("v0.2.4-android"))
        assertNull(androidVersionFromTag("rilis-0.2.4-android"))
        assertNull(androidVersionFromTag(null))
    }

    @Test
    fun `banding versi numerik bukan leksikografis`() {
        assertTrue(compareVersions("0.2.10", "0.2.9") > 0)
        assertTrue(compareVersions("0.3.0", "0.2.9") > 0)
        assertEquals(0, compareVersions("0.2.4", "0.2.4"))
        assertTrue(compareVersions("0.2.3", "0.2.4") < 0)
    }

    @Test
    fun `lewati versi ini hanya melewati versi itu`() {
        val latest = ReleaseInfo("0.2.5", "v0.2.5-android", "https://example.com")
        assertTrue(shouldNotifyUpdate("0.2.4", latest, null))
        assertFalse(shouldNotifyUpdate("0.2.4", latest, "0.2.5"))
        // Versi lebih baru dari yang dilewati tetap diberitahukan.
        assertTrue(
            shouldNotifyUpdate(
                "0.2.4",
                ReleaseInfo("0.2.6", "v0.2.6-android", ""),
                "0.2.5"
            )
        )
        // Sudah terbaru / tidak ada rilis: diam.
        assertFalse(shouldNotifyUpdate("0.2.5", latest, null))
        assertFalse(shouldNotifyUpdate("0.2.4", null, null))
    }

    @Test
    fun `parse json rilis github`() {
        val json = """
            [
              {"tag_name": "v0.1.8", "html_url": "https://example.com/desktop"},
              {"tag_name": "v0.2.3-android", "html_url": "https://example.com/a"},
              {"tag_name": "v0.2.4-android", "html_url": "https://example.com/b",
               "draft": false},
              {"tag_name": "v0.3.0-android", "html_url": "https://example.com/c",
               "draft": true}
            ]
        """.trimIndent()
        val releases = parseReleasesJson(json)
        // v0.1.8 (desktop lama) ikut terbaca sebagai versi lama;
        // yang dipilih tetap yang tertinggi, draft tetap dilewati.
        assertEquals(3, releases.size)
        assertEquals("0.2.4", latestAndroidRelease(releases)?.version)
    }

    @Test
    fun `cek otomatis dibatasi interval`() {
        val day = 24L * 60 * 60 * 1000
        assertTrue(updateCheckDue(0L, 1_000L, day))
        assertFalse(updateCheckDue(1_000L, 1_000L + day - 1, day))
        assertTrue(updateCheckDue(1_000L, 1_000L + day, day))
    }
}
