package com.musedeck.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Test
import javax.crypto.KeyGenerator

class CryptoTest {
    private fun aesKey() = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()

    @Test
    fun `enkripsi lalu dekripsi kembali utuh`() {
        val key = aesKey()
        val plain = "[Interface]\nPrivateKey = rahasia\n"
        val blob = Crypto.encrypt(key, plain)
        assertFalse("blob tidak boleh memuat plaintext", blob.contains("rahasia"))
        assertEquals(plain, Crypto.decrypt(key, blob))
    }

    @Test
    fun `iv acak membuat blob berbeda tiap enkripsi`() {
        val key = aesKey()
        assertFalse(Crypto.encrypt(key, "sama") == Crypto.encrypt(key, "sama"))
    }

    @Test
    fun `kunci salah dan blob rusak ditolak pesan plain`() {
        val blob = Crypto.encrypt(aesKey(), "isi config")
        assertThrows(WgConfException::class.java) { Crypto.decrypt(aesKey(), blob) }
        assertThrows(WgConfException::class.java) { Crypto.decrypt(aesKey(), "bukan base64!!") }
        assertThrows(WgConfException::class.java) { Crypto.decrypt(aesKey(), "aGVsbG8=") }
    }
}
