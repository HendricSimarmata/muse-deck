package com.musedeck.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MediaPermissionsTest {

    @Test
    fun `hanya muse ai dan subdomain yang boleh prompt`() {
        assertTrue(isMediaHostAllowed("muse.ai"))
        assertTrue(isMediaHostAllowed("www.muse.ai"))
        assertTrue(isMediaHostAllowed("MUSE.AI"))
        assertTrue(isMediaHostAllowed("muse.ai."))
        assertFalse(isMediaHostAllowed("evil-muse.ai"))
        assertFalse(isMediaHostAllowed("muse.ai.evil.com"))
        assertFalse(isMediaHostAllowed("accounts.google.com"))
        assertFalse(isMediaHostAllowed(null))
        assertFalse(isMediaHostAllowed(""))
    }

    @Test
    fun `host lain ditolak diam-diam walau ada keputusan tersimpan`() {
        assertEquals(
            MediaAction.DENY_HOST,
            mediaAction("evil.com", StoredMediaDecision.ALWAYS)
        )
        assertEquals(MediaAction.DENY_HOST, mediaAction(null, null))
    }

    @Test
    fun `keputusan tersimpan selalu dan blokir dihormati`() {
        assertEquals(
            MediaAction.GRANT_STORED,
            mediaAction("muse.ai", StoredMediaDecision.ALWAYS)
        )
        assertEquals(
            MediaAction.DENY_STORED,
            mediaAction("muse.ai", StoredMediaDecision.BLOCKED)
        )
        assertEquals(MediaAction.PROMPT, mediaAction("muse.ai", null))
    }

    @Test
    fun `izinkan sekali grant tanpa menyimpan, selalu dan blokir menyimpan`() {
        val once = applyMediaChoice(MediaUserChoice.ONCE)
        assertTrue(once.grantNow)
        assertNull(once.store)

        val always = applyMediaChoice(MediaUserChoice.ALWAYS)
        assertTrue(always.grantNow)
        assertEquals(StoredMediaDecision.ALWAYS, always.store)

        val block = applyMediaChoice(MediaUserChoice.BLOCK)
        assertFalse(block.grantNow)
        assertEquals(StoredMediaDecision.BLOCKED, block.store)
    }

    @Test
    fun `audio dan video terpisah, resource lain tidak pernah di-grant`() {
        val requested = listOf(
            MediaKind.VIDEO.resource,
            "android.webkit.resource.PROTECTED_MEDIA_ID",
            MediaKind.AUDIO.resource,
            "android.webkit.resource.MIDI_SYSEX"
        )
        // Urutan deterministik: audio dulu, lalu video.
        assertEquals(
            listOf(MediaKind.AUDIO, MediaKind.VIDEO),
            mediaKindsIn(requested)
        )
        // Setuju mikrofon saja: kamera + resource lain tidak ikut.
        assertEquals(
            listOf(MediaKind.AUDIO.resource),
            grantedResources(requested, setOf(MediaKind.AUDIO))
        )
        assertEquals(
            listOf(MediaKind.VIDEO.resource, MediaKind.AUDIO.resource),
            grantedResources(requested, setOf(MediaKind.AUDIO, MediaKind.VIDEO))
        )
        assertTrue(grantedResources(requested, emptySet()).isEmpty())
        // Request tanpa audio/video: tidak ada yang bisa di-prompt/grant.
        assertTrue(
            mediaKindsIn(listOf("android.webkit.resource.PROTECTED_MEDIA_ID")).isEmpty()
        )
    }

    @Test
    fun `kunci tersimpan per akun host jenis dan entri rusak diabaikan`() {
        val key = mediaPermissionKey("akun-1", "muse.ai", MediaKind.AUDIO)
        val entry = parseMediaPermissionEntry(key, "ALWAYS")
        assertEquals(
            MediaPermissionEntry("akun-1", "muse.ai", MediaKind.AUDIO, StoredMediaDecision.ALWAYS),
            entry
        )
        // Akun/jenis lain adalah kunci lain.
        assertTrue(key != mediaPermissionKey("akun-2", "muse.ai", MediaKind.AUDIO))
        assertTrue(key != mediaPermissionKey("akun-1", "muse.ai", MediaKind.VIDEO))

        assertNull(parseMediaPermissionEntry(key, "KADANG"))
        assertNull(parseMediaPermissionEntry(key, null))
        assertNull(
            parseMediaPermissionEntry(
                mediaPermissionKey("akun-1", "evil.com", MediaKind.AUDIO), "ALWAYS"
            )
        )
        assertNull(parseMediaPermissionEntry("accounts", "ALWAYS"))
        assertTrue(isMediaPermissionKey(key))
        assertFalse(isMediaPermissionKey("accounts"))
    }
}
