package com.musedeck.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AccountSessionTest {

    @Test
    fun `status sesi dari host dan path`() {
        assertEquals(SessionStatus.NOT_OPENED, sessionStatusForUrl(null, null))
        assertEquals(
            SessionStatus.MUSE_LOADED,
            sessionStatusForUrl("muse.ai", "/chat/123")
        )
        assertEquals(
            SessionStatus.LOGIN_PAGE,
            sessionStatusForUrl("muse.ai", "/login")
        )
        assertEquals(
            SessionStatus.LOGIN_PAGE,
            sessionStatusForUrl("accounts.google.com", "/signin")
        )
        assertEquals(
            SessionStatus.OTHER_PAGE,
            sessionStatusForUrl("example.com", "/")
        )
        // "auth" sebagai bagian kata lain bukan halaman login, dan
        // bukan bukti sudah login juga.
        assertEquals(
            SessionStatus.OTHER_PAGE,
            sessionStatusForUrl("muse.ai", "/authors")
        )
        // Bug HP fisik: beranda muse.ai menampilkan form login,
        // jadi root TIDAK boleh diklaim sudah login.
        assertEquals(
            SessionStatus.NOT_OPENED,
            sessionStatusForUrl("muse.ai", "/")
        )
        assertEquals(
            SessionStatus.NOT_OPENED,
            sessionStatusForUrl("muse.ai", null)
        )
    }

    @Test
    fun `status login dari sinyal halaman`() {
        // Form login di beranda muse.ai = Belum login.
        assertEquals(
            SessionStatus.LOGIN_PAGE,
            sessionStatusForPage(
                "muse.ai", "/",
                PageSignals(
                    hasEmailInput = true, hasPasswordInput = true,
                    hasSignInAction = true, hasChatComposer = false
                )
            )
        )
        // Email + tombol masuk tanpa password (magic link) = login.
        assertEquals(
            SessionStatus.LOGIN_PAGE,
            sessionStatusForPage(
                "muse.ai", "/",
                PageSignals(true, false, true, false)
            )
        )
        // Kotak chat = sudah login, walau di root.
        assertEquals(
            SessionStatus.MUSE_LOADED,
            sessionStatusForPage(
                "muse.ai", "/",
                PageSignals(false, false, false, true)
            )
        )
        // Form login menang atas kotak chat (mis. modal login).
        assertEquals(
            SessionStatus.LOGIN_PAGE,
            sessionStatusForPage(
                "muse.ai", "/chat/1",
                PageSignals(true, true, true, true)
            )
        )
        // Tanpa sinyal: kategori URL jujur, root belum diketahui.
        assertEquals(
            SessionStatus.NOT_OPENED,
            sessionStatusForPage("muse.ai", "/", null)
        )
        assertEquals(
            "Belum login",
            sessionStatusLabel(SessionStatus.LOGIN_PAGE, UiLanguage.INDONESIAN)
        )
        assertEquals(
            "Sudah login",
            sessionStatusLabel(SessionStatus.MUSE_LOADED, UiLanguage.INDONESIAN)
        )
        assertEquals(
            "baru saja",
            relativeTimeShort(1_000L, 2_000L, UiLanguage.INDONESIAN)
        )
    }

    @Test
    fun `terakhir aktif relatif dua bahasa`() {
        val now = 10_000_000_000L
        assertEquals(
            "Terakhir aktif: belum pernah",
            relativeTimeLabel(0L, now, UiLanguage.INDONESIAN)
        )
        assertEquals(
            "Last active: just now",
            relativeTimeLabel(now - 30_000L, now, UiLanguage.ENGLISH)
        )
        assertEquals(
            "Terakhir aktif: 5 mnt lalu",
            relativeTimeLabel(now - 5 * 60_000L, now, UiLanguage.INDONESIAN)
        )
        assertEquals(
            "Last active: 3 h ago",
            relativeTimeLabel(now - 3 * 3_600_000L, now, UiLanguage.ENGLISH)
        )
        assertEquals(
            "Terakhir aktif: 2 hari lalu",
            relativeTimeLabel(now - 2 * 86_400_000L, now, UiLanguage.INDONESIAN)
        )
    }

    @Test
    fun `shortcut keyboard fisik`() {
        assertEquals(ShortcutAction.SwitchTo(0), shortcutAction(8, true, false))
        assertEquals(ShortcutAction.SwitchTo(8), shortcutAction(16, true, false))
        assertEquals(ShortcutAction.NextAccount, shortcutAction(61, true, false))
        assertEquals(
            ShortcutAction.PreviousAccount, shortcutAction(61, true, true)
        )
        assertEquals(ShortcutAction.AddAccount, shortcutAction(48, true, false))
        assertNull(shortcutAction(8, false, false))
        assertNull(shortcutAction(29, true, false))
    }

    @Test
    fun `nama file download aman`() {
        assertEquals("laporan.pdf", safeDownloadFileName("laporan.pdf"))
        assertEquals("passwd", safeDownloadFileName("../../etc/passwd"))
        assertEquals("download", safeDownloadFileName(""))
        assertEquals("download", safeDownloadFileName(null))
        assertEquals("b_c.txt", safeDownloadFileName("a/b:c.txt"))
    }
}
