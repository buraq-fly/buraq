// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.platform

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.File
import java.security.KeyStore
import java.security.MessageDigest
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Wraps the 32-byte SavedLinks key using an AES-256-GCM key held in AndroidKeyStore.
 * Wrapped ciphertexts live inside noBackupFilesDir so Android cloud backup never copies them.
 */
class AndroidKeystoreBridge(private val context: Context) {
    private val keyAlias = "fly.buraq.saved_links.wrap.v1"
    private val dir: File
        get() = File(context.noBackupFilesDir, "buraq-ks").apply { mkdirs() }

    private fun masterKey(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getKey(keyAlias, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        val spec = KeyGenParameterSpec.Builder(
            keyAlias,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setRandomizedEncryptionRequired(true)
            .build()
        gen.init(spec)
        return gen.generateKey()
    }

    private fun slot(account: String): File {
        val digest = MessageDigest.getInstance("SHA-256").digest(account.toByteArray(Charsets.UTF_8))
        val hex = digest.joinToString("") { "%02x".format(it) }
        return File(dir, "$hex.bin")
    }

    @Synchronized
    fun getOrCreate(account: String, create: ByteArray?): ByteArray? {
        val file = slot(account)
        if (file.exists()) {
            val blob = file.readBytes()
            if (blob.size < 13) error("Stored keystore entry is damaged")
            val iv = blob.copyOfRange(0, 12)
            val ct = blob.copyOfRange(12, blob.size)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, masterKey(), GCMParameterSpec(128, iv))
            cipher.updateAAD(account.toByteArray(Charsets.UTF_8))
            return cipher.doFinal(ct)
        }
        if (create == null) return null
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, masterKey())
        cipher.updateAAD(account.toByteArray(Charsets.UTF_8))
        val ct = cipher.doFinal(create)
        val iv = cipher.iv
        require(iv.size == 12)
        val tmp = File(dir, "${file.name}.tmp")
        tmp.writeBytes(iv + ct)
        if (!tmp.renameTo(file)) {
            file.writeBytes(iv + ct)
            tmp.delete()
        }
        return create.copyOf()
    }
}
