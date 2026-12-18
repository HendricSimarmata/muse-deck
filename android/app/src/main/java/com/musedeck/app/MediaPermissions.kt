package com.musedeck.app

/**
 * Logika izin mikrofon/kamera WebView. Modul murni (tanpa Android)
 * supaya bisa di-unit-test; MainActivity yang menampilkan dialog dan
 * meminta runtime permission Android.
 *
 * Aturan keras:
 * - Hanya muse.ai (+ subdomain) yang boleh memicu prompt; host lain
 *   ditolak diam-diam.
 * - Audio dan video diputuskan TERPISAH per akun + host + jenis.
 * - Hanya resource audio/video yang pernah di-grant; resource lain
 *   (protected media, MIDI sysex, dst.) tidak pernah ikut ter-grant.
 * - "Izinkan sekali" hanya untuk request itu, tidak disimpan.
 * - Geolocation dan RTCPeerConnection tetap diblokir di script isolasi;
 *   mengizinkan mikrofon tidak membuka WebRTC/IP leak.
 */
enum class MediaKind(val label: String, val resource: String) {
    AUDIO("Mikrofon", "android.webkit.resource.AUDIO_CAPTURE"),
    VIDEO("Kamera", "android.webkit.resource.VIDEO_CAPTURE")
}

/** Keputusan persisten per akun + host + jenis. */
enum class StoredMediaDecision { ALWAYS, BLOCKED }

/** Pilihan pengguna di dialog izin dalam aplikasi. */
enum class MediaUserChoice { ONCE, ALWAYS, BLOCK }

enum class MediaAction {
    /** Tampilkan dialog izin dalam aplikasi. */
    PROMPT,

    /** Sudah "selalu izinkan": lanjut ke cek runtime permission Android. */
    GRANT_STORED,

    /** Sudah "blokir": tolak tanpa dialog. */
    DENY_STORED,

    /** Host bukan muse.ai: tolak diam-diam, jangan pernah prompt. */
    DENY_HOST
}

data class MediaPermissionEntry(
    val accountId: String,
    val host: String,
    val kind: MediaKind,
    val decision: StoredMediaDecision
)

data class MediaChoiceOutcome(
    val grantNow: Boolean,
    val store: StoredMediaDecision?
)

/** Hanya muse.ai dan subdomainnya yang boleh meminta mic/kamera. */
fun isMediaHostAllowed(host: String?): Boolean {
    val h = host?.trim()?.lowercase()?.trimEnd('.') ?: return false
    return h == "muse.ai" || h.endsWith(".muse.ai")
}

/**
 * Jenis media yang diminta halaman, urutan deterministik audio lalu
 * video. Resource selain audio/video diabaikan di sini dan tidak akan
 * pernah di-grant (lihat [grantedResources]).
 */
fun mediaKindsIn(resources: List<String>): List<MediaKind> =
    MediaKind.entries.filter { kind -> resources.contains(kind.resource) }

/** Keputusan awal untuk satu jenis, sebelum dialog/runtime permission. */
fun mediaAction(host: String?, stored: StoredMediaDecision?): MediaAction = when {
    !isMediaHostAllowed(host) -> MediaAction.DENY_HOST
    stored == StoredMediaDecision.ALWAYS -> MediaAction.GRANT_STORED
    stored == StoredMediaDecision.BLOCKED -> MediaAction.DENY_STORED
    else -> MediaAction.PROMPT
}

/** Akibat pilihan dialog: grant sekarang dan/atau simpan keputusan. */
fun applyMediaChoice(choice: MediaUserChoice): MediaChoiceOutcome = when (choice) {
    MediaUserChoice.ONCE -> MediaChoiceOutcome(grantNow = true, store = null)
    MediaUserChoice.ALWAYS ->
        MediaChoiceOutcome(grantNow = true, store = StoredMediaDecision.ALWAYS)
    MediaUserChoice.BLOCK ->
        MediaChoiceOutcome(grantNow = false, store = StoredMediaDecision.BLOCKED)
}

/**
 * Resource yang boleh di-grant ke WebView: hanya audio/video yang
 * disetujui pengguna DAN lolos runtime permission. Resource lain yang
 * ikut diminta halaman (protected media, MIDI, dst.) selalu dibuang.
 */
fun grantedResources(
    requested: List<String>,
    approvedKinds: Set<MediaKind>
): List<String> = requested.filter { resource ->
    MediaKind.entries.any { it.resource == resource && it in approvedKinds }
}

// ---------- kunci penyimpanan (SharedPreferences) ----------

private const val MEDIA_KEY_PREFIX = "mediaPerm.v1|"

fun mediaPermissionKey(accountId: String, host: String, kind: MediaKind): String =
    "$MEDIA_KEY_PREFIX$accountId|${host.lowercase().trimEnd('.')}|${kind.name}"

/**
 * Baca satu entri tersimpan. Entri rusak / host di luar muse.ai /
 * keputusan tidak dikenal dianggap tidak ada (fail-closed: prompt lagi
 * atau tolak, tidak pernah grant dari data rusak).
 */
fun parseMediaPermissionEntry(key: String, rawValue: String?): MediaPermissionEntry? {
    if (!key.startsWith(MEDIA_KEY_PREFIX)) return null
    val parts = key.removePrefix(MEDIA_KEY_PREFIX).split("|")
    if (parts.size != 3) return null
    val (accountId, host, kindName) = parts
    if (accountId.isBlank() || !isMediaHostAllowed(host)) return null
    val kind = MediaKind.entries.firstOrNull { it.name == kindName } ?: return null
    val decision = StoredMediaDecision.entries.firstOrNull { it.name == rawValue }
        ?: return null
    return MediaPermissionEntry(accountId, host.lowercase().trimEnd('.'), kind, decision)
}

fun isMediaPermissionKey(key: String): Boolean = key.startsWith(MEDIA_KEY_PREFIX)
