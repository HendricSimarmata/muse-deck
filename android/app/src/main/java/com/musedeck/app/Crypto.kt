package com.musedeck.app

import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Enkripsi config .conf tersimpan: AES-256-GCM.
 *
 * Kunci berasal dari Android Keystore (lihat Store.keystoreKey); fungsi di sini
 * murni JVM (kunci diberikan pemanggil) supaya bisa di-unit-test tanpa
 * emulator. Format blob: base64( iv 12 byte || ciphertext+tag ).
 * Plaintext tidak pernah ditulis ke disk/log.
 */
object Crypto {
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val IV_BYTES = 12
    private const val TAG_BITS = 128

    fun encrypt(key: SecretKey, plaintext: String): String {
        // IV TIDAK boleh disediakan pemanggil: kunci Android Keystore
        // menolaknya ("Caller-provided IV not permitted") demi randomized
        // encryption. Biarkan provider membuat IV, lalu baca dari cipher.
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key)
        val iv = cipher.iv
        require(iv.size == IV_BYTES) { "IV enkripsi tidak valid." }
        val body = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
        return Base64.getEncoder().encodeToString(iv + body)
    }

    /** Throw bila blob rusak/kunci salah — pemanggil menampilkan pesan plain. */
    fun decrypt(key: SecretKey, blob: String): String {
        val raw = try {
            Base64.getDecoder().decode(blob.trim())
        } catch (e: IllegalArgumentException) {
            throw WgConfException("Config tersimpan rusak (bukan base64). Import ulang file .conf.")
        }
        if (raw.size <= IV_BYTES) {
            throw WgConfException("Config tersimpan rusak (terlalu pendek). Import ulang file .conf.")
        }
        val iv = raw.copyOfRange(0, IV_BYTES)
        val body = raw.copyOfRange(IV_BYTES, raw.size)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, iv))
        return try {
            String(cipher.doFinal(body), Charsets.UTF_8)
        } catch (e: Exception) {
            throw WgConfException(
                "Config tersimpan tidak bisa dibuka (kunci perangkat berubah?). " +
                    "Hapus profil ini lalu import ulang file .conf."
            )
        }
    }
}
