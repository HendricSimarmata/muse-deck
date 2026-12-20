package com.musedeck.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UiLanguageTest {

    @Test
    fun `default ikut sistem - Indonesia hanya untuk id dan in`() {
        assertEquals(UiLanguage.INDONESIAN, defaultUiLanguage("id"))
        assertEquals(UiLanguage.INDONESIAN, defaultUiLanguage("id-ID"))
        assertEquals(UiLanguage.INDONESIAN, defaultUiLanguage("in"))
        assertEquals(UiLanguage.INDONESIAN, defaultUiLanguage("in_ID"))
        assertEquals(UiLanguage.ENGLISH, defaultUiLanguage("en"))
        assertEquals(UiLanguage.ENGLISH, defaultUiLanguage("en-US"))
        assertEquals(UiLanguage.ENGLISH, defaultUiLanguage("ja"))
        assertEquals(UiLanguage.ENGLISH, defaultUiLanguage(null))
        assertEquals(UiLanguage.ENGLISH, defaultUiLanguage(""))
    }

    @Test
    fun `pilihan tersimpan menang atas sistem`() {
        assertEquals(
            UiLanguage.ENGLISH,
            resolveUiLanguage("ENGLISH", "id-ID")
        )
        assertEquals(
            UiLanguage.INDONESIAN,
            resolveUiLanguage("INDONESIAN", "en-US")
        )
        // Nilai rusak dianggap belum memilih: kembali ke default sistem.
        assertEquals(
            UiLanguage.INDONESIAN,
            resolveUiLanguage("RUSAK", "id")
        )
        assertEquals(UiLanguage.ENGLISH, resolveUiLanguage(null, "fr"))
    }

    @Test
    fun `onboarding - pengguna baru picker lalu tour`() {
        assertEquals(
            OnboardingStage.LANGUAGE_PICKER,
            onboardingStage(
                hasExistingData = false,
                languageChosen = false,
                tourDone = false
            )
        )
        assertEquals(
            OnboardingStage.TOUR,
            onboardingStage(
                hasExistingData = true,
                languageChosen = true,
                tourDone = false
            )
        )
    }

    @Test
    fun `onboarding - pengguna lama update tidak dipaksa`() {
        assertEquals(
            OnboardingStage.NONE,
            onboardingStage(
                hasExistingData = true,
                languageChosen = false,
                tourDone = false
            )
        )
    }

    @Test
    fun `onboarding - selesai atau dilewati tidak tampil lagi`() {
        assertEquals(
            OnboardingStage.NONE,
            onboardingStage(
                hasExistingData = false,
                languageChosen = true,
                tourDone = true
            )
        )
        assertEquals(
            OnboardingStage.NONE,
            onboardingStage(
                hasExistingData = true,
                languageChosen = false,
                tourDone = true
            )
        )
    }

    @Test
    fun `langkah tour dijepit di ujung`() {
        assertEquals(0, tourStepAfter(0, -1))
        assertEquals(1, tourStepAfter(0, 1))
        assertEquals(TOUR_STEP_COUNT - 1, tourStepAfter(TOUR_STEP_COUNT - 1, 1))
        assertEquals(TOUR_STEP_COUNT - 1, tourStepAfter(0, 99))
    }

    @Test
    fun `error parser diterjemahkan untuk English, utuh untuk Indonesia`() {
        val id = "Baris \"PreUp\" ditolak demi keamanan " +
            "(perintah script/routing tidak boleh ditanam dari file)."
        assertEquals(id, localizeErrorMessage(id, UiLanguage.INDONESIAN))
        assertEquals(
            "Line \"PreUp\" was rejected for safety " +
                "(script/routing commands must not be planted from a file).",
            localizeErrorMessage(id, UiLanguage.ENGLISH)
        )
        assertEquals(
            "The config file is empty.",
            localizeErrorMessage("File config kosong.", UiLanguage.ENGLISH)
        )
        assertEquals(
            "Address \"10.0.0.2\" has no /prefix (example: 10.0.0.2/32).",
            localizeErrorMessage(
                "Address \"10.0.0.2\" tidak punya /prefix (contoh: 10.0.0.2/32).",
                UiLanguage.ENGLISH
            )
        )
        // Pola tidak dikenal: detail jujur apa adanya, bukan generik.
        assertEquals(
            "sesuatu yang baru",
            localizeErrorMessage("sesuatu yang baru", UiLanguage.ENGLISH)
        )
        assertEquals(
            "Unknown reason.",
            localizeErrorMessage(null, UiLanguage.ENGLISH)
        )
        assertEquals(
            "Alasan tidak dikenal.",
            localizeErrorMessage("", UiLanguage.INDONESIAN)
        )
    }

    @Test
    fun `yang baru sekali untuk pengguna lama saja`() {
        // Pengguna lama hasil update, belum pernah melihat.
        assertTrue(
            shouldShowWhatsNew(
                hasExistingData = true,
                onboardingPending = false,
                seenVersion = null
            )
        )
        // Sudah dilihat versi ini / lebih baru: tidak lagi.
        assertFalse(
            shouldShowWhatsNew(true, false, WHATS_NEW_VERSION)
        )
        assertFalse(shouldShowWhatsNew(true, false, "9.9.9"))
        // Versi lama tersimpan: tampil versi baru.
        assertTrue(shouldShowWhatsNew(true, false, "0.3.7"))
        // Pengguna baru: tour pertama saja, bukan yang baru.
        assertFalse(shouldShowWhatsNew(false, false, null))
        // Onboarding belum beres: jangan tumpuk tour.
        assertFalse(shouldShowWhatsNew(true, true, null))
    }
}
