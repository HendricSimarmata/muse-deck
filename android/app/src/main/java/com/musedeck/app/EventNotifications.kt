package com.musedeck.app

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.RingtoneManager
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat

/**
 * Notifikasi sistem untuk peristiwa aplikasi: VPN putus/terhubung
 * kembali dan download selesai (folder custom). Suara opsional,
 * bawaan menyala. Channel bersuara dan senyap dipisah karena setelan
 * suara channel Android tidak bisa diubah sesudah dibuat.
 *
 * Tidak ada notifikasi tanpa izin POST_NOTIFICATIONS dari pengguna,
 * dan tiap jenis bisa dimatikan di dialog Notifikasi….
 */
object EventNotifications {
    private const val ID_VPN = 3001
    private const val ID_DOWNLOAD = 3002

    fun notifyVpnDropped(context: Context, store: Store) {
        if (!store.notifyVpnEvents) return
        val id = indonesian(store)
        post(
            context, store, ID_VPN, channelBase = "vpn_alert",
            channelName = if (id) "Status VPN" else "VPN status",
            title = if (id) {
                "VPN gagal/terputus — trafik diblokir"
            } else {
                "VPN failed/dropped — traffic blocked"
            },
            body = if (id) {
                "Tunnel putus. Muse Deck memblokir trafik akun supaya " +
                    "IP asli tidak bocor. Buka aplikasi untuk Coba lagi."
            } else {
                "The tunnel dropped. Muse Deck is blocking account " +
                    "traffic so your real IP does not leak. Open the " +
                    "app to try again."
            },
            priority = NotificationCompat.PRIORITY_DEFAULT,
            importance = NotificationManager.IMPORTANCE_DEFAULT
        )
    }

    fun notifyVpnReconnected(context: Context, store: Store) {
        if (!store.notifyVpnEvents) return
        val id = indonesian(store)
        post(
            context, store, ID_VPN, channelBase = "vpn_info",
            channelName = if (id) "Status VPN" else "VPN status",
            title = if (id) "VPN terhubung kembali" else "VPN reconnected",
            body = if (id) {
                "Tunnel naik lagi dan IP terverifikasi berganti."
            } else {
                "The tunnel is back up and the IP change is verified."
            },
            priority = NotificationCompat.PRIORITY_LOW,
            importance = NotificationManager.IMPORTANCE_LOW
        )
    }

    fun notifyDownloadDone(
        context: Context,
        store: Store,
        fileName: String,
        location: String,
        uriText: String? = null,
        mime: String? = null
    ) {
        if (!store.notifyDownloads) return
        val id = indonesian(store)
        // Ketuk notifikasi = buka file-nya langsung.
        val openIntent = if (!uriText.isNullOrEmpty()) {
            Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(android.net.Uri.parse(uriText),
                    mime ?: "*/*")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
        } else null
        post(
            context, store, ID_DOWNLOAD, channelBase = "downloads",
            channelName = if (id) "Download" else "Downloads",
            title = if (id) {
                "Tersimpan — ketuk untuk membuka"
            } else {
                "Saved — tap to open"
            },
            body = "$fileName — $location",
            priority = NotificationCompat.PRIORITY_DEFAULT,
            importance = NotificationManager.IMPORTANCE_DEFAULT,
            contentIntent = openIntent
        )
    }

    fun notifyDownloadProgress(
        context: Context,
        store: Store,
        fileName: String,
        done: Long,
        total: Long
    ) {
        if (!store.notifyDownloads || total <= 0) return
        if (android.os.Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(
                context, Manifest.permission.POST_NOTIFICATIONS
            ) != PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        val id = indonesian(store)
        val manager = NotificationManagerCompat.from(context)
        val channel = NotificationChannel(
            "downloads_progress",
            if (id) "Download" else "Downloads",
            NotificationManager.IMPORTANCE_LOW
        )
        channel.setSound(null, null)
        manager.createNotificationChannel(channel)
        val percent = (done * 100 / total).toInt().coerceIn(0, 100)
        val notification = NotificationCompat.Builder(
            context, "downloads_progress"
        )
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle(
                if (id) "Mengunduh $fileName"
                else "Downloading $fileName"
            )
            .setContentText("$percent%")
            .setProgress(100, percent, false)
            .setOngoing(done < total)
            .setOnlyAlertOnce(true)
            .build()
        try {
            manager.notify(ID_DOWNLOAD, notification)
        } catch (e: SecurityException) {
            // Izin dicabut: diam saja.
        }
    }

    /**
     * Cabut notifikasi progress download. Wajib dipanggil saat
     * download gagal/dibatalkan dan saat notifikasi download
     * dimatikan di tengah jalan: notifikasi ongoing tanpa ini
     * nyangkut selamanya di panel notifikasi.
     */
    fun cancelDownloadProgress(context: Context) {
        try {
            NotificationManagerCompat.from(context).cancel(ID_DOWNLOAD)
        } catch (e: Exception) {
            // Panel notifikasi tidak tersedia: tidak ada yang nyangkut.
        }
    }

    private fun indonesian(store: Store): Boolean =
        resolveUiLanguage(store.uiLanguageRaw, null) == UiLanguage.INDONESIAN

    private fun post(
        context: Context,
        store: Store,
        notificationId: Int,
        channelBase: String,
        channelName: String,
        title: String,
        body: String,
        priority: Int,
        importance: Int,
        contentIntent: Intent? = null
    ) {
        if (android.os.Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(
                context, Manifest.permission.POST_NOTIFICATIONS
            ) != PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        val sound = store.notifySound
        val channelId = if (sound) "${channelBase}_sound" else channelBase
        val manager = NotificationManagerCompat.from(context)
        val channel = NotificationChannel(channelId, channelName, importance)
        if (sound) {
            channel.setSound(
                RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION),
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build()
            )
        } else {
            channel.setSound(null, null)
        }
        manager.createNotificationChannel(channel)
        val intent = contentIntent
            ?: Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or
                    Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
        val pending = PendingIntent.getActivity(
            context, notificationId, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val notification = NotificationCompat.Builder(context, channelId)
            .setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(priority)
            .setAutoCancel(true)
            .setContentIntent(pending)
            .build()
        try {
            manager.notify(notificationId, notification)
        } catch (e: SecurityException) {
            // Izin dicabut di tengah jalan: diam saja.
        }
    }
}
