package com.musedeck.app

/**
 * Bahasa tampilan aplikasi (UI) saja: English atau Bahasa Indonesia.
 *
 * Ini TERPISAH dari bahasa halaman di privacy isolation
 * ([IsolationSettings.langMode]): bahasa UI mengubah teks Muse Deck,
 * bahasa halaman mengubah yang dilihat website. Mengganti satu tidak
 * pernah mengubah yang lain.
 *
 * Modul murni (tanpa Android) supaya bisa di-unit-test.
 */
enum class UiLanguage { ENGLISH, INDONESIAN }

/** Baca pilihan tersimpan; nilai rusak/tidak dikenal = belum memilih. */
fun parseUiLanguage(raw: String?): UiLanguage? =
    UiLanguage.entries.firstOrNull { it.name == raw }

/**
 * Default sebelum pengguna memilih: ikut bahasa sistem.
 * Sistem Bahasa Indonesia ("id", kode lama "in") -> Indonesia,
 * selain itu English.
 */
fun defaultUiLanguage(systemLanguage: String?): UiLanguage {
    val lang = systemLanguage?.trim()?.lowercase()?.substringBefore('-')
        ?.substringBefore('_')
    return if (lang == "id" || lang == "in") {
        UiLanguage.INDONESIAN
    } else {
        UiLanguage.ENGLISH
    }
}

/** Pilihan tersimpan selalu menang atas bahasa sistem. */
fun resolveUiLanguage(stored: String?, systemLanguage: String?): UiLanguage =
    parseUiLanguage(stored) ?: defaultUiLanguage(systemLanguage)

/** Tahap onboarding yang harus tampil saat aplikasi dibuka. */
enum class OnboardingStage {
    /** Pengguna baru: layar pilih bahasa besar dulu. */
    LANGUAGE_PICKER,

    /** Bahasa sudah dipilih, tour belum selesai/dilewati. */
    TOUR,

    /** Tidak ada onboarding (selesai, atau pengguna lama hasil update). */
    NONE
}

/**
 * Aturan onboarding:
 * - Tour sudah selesai/dilewati -> tidak tampil lagi.
 * - Pengguna lama (sudah punya data sebelum fitur ini) yang belum
 *   pernah memilih bahasa -> TIDAK dipaksa onboarding saat update.
 * - Pengguna baru -> pilih bahasa dulu, lalu tour.
 * - Bahasa sudah dipilih tapi tour belum selesai (mis. aplikasi
 *   ditutup di tengah tour) -> tour dilanjutkan, bukan picker lagi.
 */
fun onboardingStage(
    hasExistingData: Boolean,
    languageChosen: Boolean,
    tourDone: Boolean
): OnboardingStage = when {
    tourDone -> OnboardingStage.NONE
    !languageChosen && hasExistingData -> OnboardingStage.NONE
    !languageChosen -> OnboardingStage.LANGUAGE_PICKER
    else -> OnboardingStage.TOUR
}

/** Jumlah langkah tour onboarding. */
const val TOUR_STEP_COUNT = 6

/** Versi tour "Yang baru" Android saat ini (paritas desktop). */
const val WHATS_NEW_VERSION = "0.4.0"

/**
 * Tour "Yang baru" sekali tampil untuk pengguna lama hasil
 * update: bukan onboarding paksa (bisa dilewati, tidak pernah
 * tampil lagi sesudah dilihat/dilewati). Pengguna baru tidak
 * melihatnya — mereka dapat tour pertama yang sudah memuat
 * fitur yang sama. Versi tersimpan yang lebih baru/sama =
 * sudah dilihat.
 */
fun shouldShowWhatsNew(
    hasExistingData: Boolean,
    onboardingPending: Boolean,
    seenVersion: String?,
    currentVersion: String = WHATS_NEW_VERSION
): Boolean {
    if (!hasExistingData || onboardingPending) return false
    if (seenVersion.isNullOrBlank()) return true
    return compareVersions(seenVersion, currentVersion) < 0
}

/** Pindah langkah tour dengan jepit di ujung (tidak pernah keluar rentang). */
fun tourStepAfter(current: Int, delta: Int, total: Int = TOUR_STEP_COUNT): Int =
    (current + delta).coerceIn(0, (total - 1).coerceAtLeast(0))

/**
 * Terjemahkan pesan error teknis berbahasa Indonesia dari parser
 * config / crypto / tunnel ke English untuk ditampilkan.
 *
 * Parser ([WgConfParser]) adalah pintu keamanan config dan pesannya
 * tetap Bahasa Indonesia di sumbernya; terjemahan hanya di lapis
 * tampilan. Pola tidak dikenal dikembalikan apa adanya (lebih baik
 * detail jujur daripada pesan generik yang menyembunyikan sebab).
 */
fun localizeErrorMessage(message: String?, language: UiLanguage): String {
    val msg = message?.trim().orEmpty()
    if (msg.isEmpty()) {
        return if (language == UiLanguage.INDONESIAN) {
            "Alasan tidak dikenal."
        } else {
            "Unknown reason."
        }
    }
    if (language == UiLanguage.INDONESIAN) return msg
    for ((pattern, replacement) in ERROR_TRANSLATIONS) {
        if (pattern.containsMatchIn(msg)) {
            return pattern.replace(msg, replacement)
        }
    }
    return msg
}

private val ERROR_TRANSLATIONS: List<Pair<Regex, String>> = listOf(
    Regex("""^File config kosong\.$""") to "The config file is empty.",
    Regex("""^File config terlalu besar \(maks 64 KB\)\.$""") to
        "The config file is too large (max 64 KB).",
    Regex("""^File tidak bisa dibuka\.$""") to "The file could not be opened.",
    Regex("""^File config profil ini hilang\. Import ulang file \.conf\.$""") to
        "This profile's config file is missing. Import the .conf file again.",
    Regex("""^Config tersimpan rusak \(bukan base64\)\. Import ulang file \.conf\.$""") to
        "The saved config is damaged (not base64). Import the .conf file again.",
    Regex("""^Config tersimpan rusak \(terlalu pendek\)\. Import ulang file \.conf\.$""") to
        "The saved config is damaged (too short). Import the .conf file again.",
    Regex("""^Config tersimpan tidak bisa dibuka \(kunci perangkat berubah\?\)\. Hapus profil ini lalu import ulang file \.conf\.$""") to
        "The saved config cannot be opened (device key changed?). " +
        "Delete this profile, then import the .conf file again.",
    Regex("""^Config ditolak mesin WireGuard: (.*)\. Import ulang file \.conf dari Config Generator\.$""") to
        "The WireGuard engine rejected the config: $1. " +
        "Import a fresh .conf file from the Config Generator.",
    Regex("""^Tunnel gagal dinyalakan: (.*)\. Coba lagi, atau periksa apakah VPN aplikasi lain sedang aktif\.$""") to
        "The tunnel failed to start: $1. Try again, or check whether " +
        "another VPN app is currently active.",
    Regex("""^Bagian \[(.+)\] tidak dikenal\. Config WireGuard hanya \[Interface\] dan \[Peer\]\.$""") to
        "Unknown section [$1]. A WireGuard config only has [Interface] and [Peer].",
    Regex("""^Baris (\d+) tidak terbaca sebagai "Kunci = nilai" di dalam \[Interface\]/\[Peer\]\.$""") to
        "Line $1 is not readable as \"Key = value\" inside [Interface]/[Peer].",
    Regex("""^Baris "(.+)" ditolak demi keamanan \(perintah script/routing tidak boleh ditanam dari file\)\.$""") to
        "Line \"$1\" was rejected for safety " +
        "(script/routing commands must not be planted from a file).",
    Regex("""^Kunci "(.+)" muncul dua kali dalam satu bagian\.$""") to
        "Key \"$1\" appears twice in one section.",
    Regex("""^Kunci "(.+)" di \[(Interface|Peer)\] tidak dikenal/ditolak\.$""") to
        "Key \"$1\" in [$2] is unknown/rejected.",
    Regex("""^Config harus punya tepat satu bagian \[Interface\]\.$""") to
        "The config must have exactly one [Interface] section.",
    Regex("""^Config harus punya tepat satu bagian \[Peer\] \(profil satu lokasi\)\.$""") to
        "The config must have exactly one [Peer] section (one location per profile).",
    Regex("""^\[Interface\] tidak punya (PrivateKey|Address)\.$""") to
        "[Interface] has no $1.",
    Regex("""^\[Peer\] tidak punya (PublicKey|AllowedIPs)\.$""") to
        "[Peer] has no $1.",
    Regex("""^\[Peer\] tidak punya Endpoint \(alamat server VPN\)\.$""") to
        "[Peer] has no Endpoint (VPN server address).",
    Regex("""^PrivateKey tidak valid \(harus base64 44 karakter, 32 byte\)\. Pastikan file \.conf utuh dari Config Generator\.$""") to
        "PrivateKey is invalid (must be 44-character base64, 32 bytes). " +
        "Make sure the .conf file from the Config Generator is complete.",
    Regex("""^(PublicKey|PresharedKey) tidak valid \(harus base64 44 karakter, 32 byte\)\.$""") to
        "$1 is invalid (must be 44-character base64, 32 bytes).",
    Regex("""^DNS "(.+)" tidak valid\.$""") to "DNS \"$1\" is invalid.",
    Regex("""^MTU harus angka 576–9000\.$""") to "MTU must be a number from 576 to 9000.",
    Regex("""^ListenPort harus angka 0–65535\.$""") to
        "ListenPort must be a number from 0 to 65535.",
    Regex("""^PersistentKeepalive harus angka 0–65535\.$""") to
        "PersistentKeepalive must be a number from 0 to 65535.",
    Regex("""^Endpoint IPv6 harus bentuk \[alamat\]:port\.$""") to
        "An IPv6 Endpoint must look like [address]:port.",
    Regex("""^Alamat IPv6 di Endpoint tidak valid\.$""") to
        "The IPv6 address in Endpoint is invalid.",
    Regex("""^Endpoint harus bentuk host:port \(contoh: (.+)\)\.$""") to
        "Endpoint must look like host:port (example: $1).",
    Regex("""^Host Endpoint "(.+)" tidak valid\.$""") to
        "Endpoint host \"$1\" is invalid.",
    Regex("""^Port Endpoint bukan angka\.$""") to "The Endpoint port is not a number.",
    Regex("""^Port Endpoint di luar 1–65535\.$""") to
        "The Endpoint port is outside 1-65535.",
    Regex("""^(.+) kosong\.$""") to "$1 is empty.",
    Regex("""^(.+) "(.+)" tidak punya /prefix \(contoh: 10\.0\.0\.2/32\)\.$""") to
        "$1 \"$2\" has no /prefix (example: 10.0.0.2/32).",
    Regex("""^(.+) "(.+)" prefix-nya bukan angka\.$""") to
        "$1 \"$2\" has a non-numeric prefix.",
    Regex("""^(.+) "(.+)" bukan alamat IP/CIDR yang valid\.$""") to
        "$1 \"$2\" is not a valid IP/CIDR address.",
    Regex("""^Domain cookie "(.+)" ditolak: hanya muse\.ai dan subdomainnya yang diterima\.$""") to
        "Cookie domain \"$1\" was rejected: only muse.ai and its subdomains are accepted.",
    Regex("""^Nama cookie tidak valid: "(.+)"\.$""") to
        "Invalid cookie name: \"$1\".",
    Regex("""^Nilai cookie "(.+)" tidak valid\.$""") to
        "Invalid value for cookie \"$1\".",
    Regex("""^Path cookie "(.+)" tidak valid\.$""") to
        "Invalid path for cookie \"$1\".",
    Regex("""^Teks cookie kosong\.$""") to "The cookie text is empty.",
    Regex("""^Teks cookie terlalu besar \(maks 64 KB\)\.$""") to
        "The cookie text is too large (max 64 KB).",
    Regex("""^Tidak ada cookie yang terbaca\.$""") to
        "No cookies could be read.",
    Regex("""^Terlalu banyak cookie \(maks (\d+)\)\.$""") to
        "Too many cookies (max $1).",
    Regex("""^JSON cookie tidak terbaca\.$""") to
        "The cookie JSON could not be read.",
    Regex("""^Entri cookie JSON ke-(\d+) rusak\.$""") to
        "Cookie JSON entry $1 is damaged.",
    Regex("""^Gagal menyambung\.$""") to "Failed to connect.",
    Regex("""^format tidak dikenal$""") to "unknown format",
    Regex("""^alasan tidak dikenal$""") to "unknown reason"
)
