package com.musedeck.app

/**
 * Privacy isolation Android: timezone/bahasa yang dilihat halaman akun
 * mengikuti profil VPN (Auto), pilihan sendiri (Custom), atau sistem.
 * Modul murni (tanpa Android) supaya bisa di-unit-test.
 *
 * Batas jujur: ini spoof sinyal browser (Intl/Date/navigator) lewat
 * document-start script. Timezone yang tersimpan server-side di akun
 * Muse tidak bisa diubah aplikasi — ubah di settings akun masing-masing.
 * Geolocation + WebRTC diblokir di script yang sama. Kamera/mikrofon
 * diputuskan native di WebChromeClient.onPermissionRequest (dialog
 * izin per akun, hanya muse.ai); script ini melaporkan status
 * permissions.query mic/kamera sebagai "prompt" supaya situs mencoba
 * getUserMedia dan dialog native yang memutuskan — bukan "denied"
 * palsu yang membuat situs menyerah sebelum bertanya. RTCPeerConnection
 * tetap diblokir walau mikrofon diizinkan, jadi tidak ada IP leak.
 */
enum class IsolationMode { AUTO, CUSTOM, SYSTEM }

data class IsolationSettings(
    val tzMode: IsolationMode = IsolationMode.AUTO,
    val tzCustom: String = "Asia/Singapore",
    val langMode: IsolationMode = IsolationMode.AUTO,
    val langCustom: String = "en-SG"
)

data class EffectiveIsolation(
    val timeZone: String?,
    val language: String?
)

/** Token negara/kota umum di nama profil / endpoint -> zona IANA + bahasa. */
private val LOCATION_HINTS: List<Triple<List<String>, String, String>> = listOf(
    Triple(listOf("singapore", "sg-", "-sg", "sin-", "laksa"), "Asia/Singapore", "en-SG"),
    Triple(listOf("jakarta", "indonesia", "id-", "-id", "cgk"), "Asia/Jakarta", "id-ID"),
    Triple(listOf("kuala", "malaysia", "my-", "-my", "kul"), "Asia/Kuala_Lumpur", "en-MY"),
    Triple(listOf("tokyo", "japan", "jp-", "-jp", "nrt", "hnd"), "Asia/Tokyo", "ja-JP"),
    Triple(listOf("sydney", "australia", "au-", "-au", "syd"), "Australia/Sydney", "en-AU"),
    Triple(listOf("melbourne", "mel"), "Australia/Melbourne", "en-AU"),
    Triple(listOf("perth", "per"), "Australia/Perth", "en-AU"),
    Triple(listOf("london", "united kingdom", "uk-", "-uk", "gb-", "lhr"), "Europe/London", "en-GB"),
    Triple(listOf("amsterdam", "netherlands", "nl-", "-nl", "ams"), "Europe/Amsterdam", "nl-NL"),
    Triple(listOf("frankfurt", "germany", "de-", "-de", "fra"), "Europe/Berlin", "de-DE"),
    Triple(listOf("zurich", "switzerland", "ch-", "-ch", "zrh"), "Europe/Zurich", "de-CH"),
    Triple(listOf("paris", "france", "fr-", "-fr", "cdg"), "Europe/Paris", "fr-FR"),
    Triple(listOf("toronto", "canada", "ca-", "-ca", "yyz"), "America/Toronto", "en-CA"),
    Triple(listOf("vancouver", "yvr"), "America/Vancouver", "en-CA"),
    Triple(listOf("new york", "us-", "-us", "nyc", "jfk", "ewr"), "America/New_York", "en-US"),
    Triple(listOf("chicago", "ord"), "America/Chicago", "en-US"),
    Triple(listOf("denver", "den"), "America/Denver", "en-US"),
    Triple(listOf("los angeles", "lax"), "America/Los_Angeles", "en-US"),
    Triple(listOf("seattle", "sea"), "America/Los_Angeles", "en-US"),
    Triple(listOf("hong kong", "hk-", "-hk", "hkg"), "Asia/Hong_Kong", "en-HK"),
    Triple(listOf("taipei", "taiwan", "tw-", "-tw", "tpe"), "Asia/Taipei", "zh-TW"),
    Triple(listOf("seoul", "korea", "kr-", "-kr", "icn"), "Asia/Seoul", "ko-KR"),
    Triple(listOf("mumbai", "india", "in-", "-in", "bom"), "Asia/Kolkata", "en-IN"),
    Triple(listOf("bucharest", "romania", "ro-", "-ro", "otp"), "Europe/Bucharest", "ro-RO"),
    Triple(listOf("warsaw", "poland", "pl-", "-pl", "waw"), "Europe/Warsaw", "pl-PL")
)

fun detectLocation(profileName: String?, endpoint: String?): Pair<String, String>? {
    val hay = "${profileName ?: ""} ${endpoint ?: ""}".lowercase()
    if (hay.isBlank()) return null
    // Nama kota/negara utuh dulu, token pendek terakhir supaya "sin-"
    // tidak menang atas nama eksplisit. Token pendek (kode bandara /
    // negara) wajib berdiri sendiri: "Super"/"Personal" bukan Perth
    // ("per"), "Ocean" bukan Los Angeles ("sea"), "garden" bukan
    // Denver ("den"). Batas = bukan huruf di kedua sisi, jadi
    // "au-syd.windscribe.com" dan "SG - Laksa" tetap terbaca.
    fun bounded(token: String): Boolean {
        // Tanda hubung di tepi token ("sg-", "-sg") adalah batas itu
        // sendiri; yang dijaga hanya sisi hurufnya.
        val left = if (token.first().isLetter()) "(?<![a-z])" else ""
        val right = if (token.last().isLetter()) "(?![a-z])" else ""
        return Regex(left + Regex.escape(token) + right)
            .containsMatchIn(hay)
    }
    for ((tokens, zone, lang) in LOCATION_HINTS) {
        if (tokens.any { it.length > 4 && hay.contains(it) }) return zone to lang
    }
    for ((tokens, zone, lang) in LOCATION_HINTS) {
        if (tokens.any { bounded(it) }) return zone to lang
    }
    return null
}

private val ZONE_RE = Regex("^[A-Za-z_]+(/[A-Za-z_+-]+){0,2}$")
private val LANG_RE = Regex("^[a-z]{2,3}(-[A-Za-z]{2,4})?$")

fun sanitizeZone(value: String, fallback: String = "UTC"): String =
    value.trim().takeIf { it == "UTC" || ZONE_RE.matches(it) } ?: fallback

fun sanitizeLanguage(value: String, fallback: String = "en-US"): String =
    value.trim().takeIf { LANG_RE.matches(it) } ?: fallback

/**
 * Nilai efektif. Auto selalu ikut lokasi profil VPN terpilih — termasuk
 * saat VPN mati/Direct — supaya timezone+bahasa selalu sepasang dari
 * profil yang sama (bug v0.3.0: timezone sistem bocor di samping bahasa
 * profil). Auto TIDAK PERNAH menampilkan timezone/bahasa sistem asli:
 * tanpa profil sama sekali, atau lokasi tak terdeteksi, pakai pasangan
 * netral UTC/en-US sampai user memilih profil. Nilai sistem hanya
 * muncul bila user sengaja memilih mode System.
 */
fun effectiveIsolation(
    settings: IsolationSettings,
    @Suppress("UNUSED_PARAMETER") vpnDesired: Boolean,
    profileName: String?,
    endpoint: String?
): EffectiveIsolation {
    val detected = detectLocation(profileName, endpoint)
    val autoZone = detected?.first ?: "UTC"
    val autoLang = detected?.second ?: "en-US"
    val zone = when (settings.tzMode) {
        IsolationMode.SYSTEM -> null
        IsolationMode.CUSTOM -> sanitizeZone(settings.tzCustom)
        IsolationMode.AUTO -> autoZone
    }
    val lang = when (settings.langMode) {
        IsolationMode.SYSTEM -> null
        IsolationMode.CUSTOM -> sanitizeLanguage(settings.langCustom)
        IsolationMode.AUTO -> autoLang
    }
    return EffectiveIsolation(zone, lang)
}

/** Zona IANA yang dikenal -> kode negara 2 huruf untuk chip rute. */
private val ZONE_COUNTRY_CODES: Map<String, String> = mapOf(
    "Asia/Singapore" to "SG",
    "Asia/Jakarta" to "ID",
    "Asia/Kuala_Lumpur" to "MY",
    "Asia/Tokyo" to "JP",
    "Australia/Sydney" to "AU",
    "Australia/Melbourne" to "AU",
    "Australia/Perth" to "AU",
    "Europe/London" to "GB",
    "Europe/Amsterdam" to "NL",
    "Europe/Berlin" to "DE",
    "Europe/Zurich" to "CH",
    "Europe/Paris" to "FR",
    "America/Toronto" to "CA",
    "America/Vancouver" to "CA",
    "America/New_York" to "US",
    "America/Chicago" to "US",
    "America/Denver" to "US",
    "America/Los_Angeles" to "US",
    "Asia/Hong_Kong" to "HK",
    "Asia/Taipei" to "TW",
    "Asia/Seoul" to "KR",
    "Asia/Kolkata" to "IN",
    "Europe/Bucharest" to "RO",
    "Europe/Warsaw" to "PL"
)

/**
 * Kode negara rute global (bukan per akun: rute VPN satu untuk
 * seluruh aplikasi). Dari timezone efektif; bila zonanya tidak
 * dikenal, dari region bahasa efektif (en-SG -> SG). Mode
 * System (keduanya null) = null: UI menampilkan "—", tidak
 * mengarang negara dari nilai asli HP.
 */
fun countryCodeForRoute(
    timeZone: String?,
    language: String?
): String? {
    ZONE_COUNTRY_CODES[timeZone]?.let { return it }
    val region = language?.substringAfter('-', "")
        ?.trim()?.uppercase()
    return region?.takeIf { it.length == 2 && it.all { c -> c.isLetter() } }
}

val COMMON_TIMEZONES = listOf(
    "UTC", "Asia/Singapore", "Asia/Jakarta", "Asia/Kuala_Lumpur", "Asia/Tokyo",
    "Asia/Hong_Kong", "Asia/Taipei", "Asia/Seoul", "Asia/Kolkata",
    "Australia/Sydney", "Australia/Melbourne", "Australia/Perth",
    "Europe/London", "Europe/Amsterdam", "Europe/Berlin", "Europe/Zurich",
    "Europe/Paris", "Europe/Bucharest", "Europe/Warsaw",
    "America/New_York", "America/Chicago", "America/Denver",
    "America/Los_Angeles", "America/Toronto", "America/Vancouver"
)

val COMMON_LANGUAGES = listOf(
    "en-US", "en-SG", "en-GB", "en-AU", "id-ID", "ms-MY", "ja-JP",
    "zh-TW", "ko-KR", "de-DE", "fr-FR", "nl-NL"
)

/**
 * Document-start script. Dijalankan sebelum script halaman.
 * - Intl.DateTimeFormat default + resolvedOptions().timeZone -> zona target
 * - Date.getTimezoneOffset -> offset zona target (dihitung dari Intl asli)
 * - navigator.language(s) -> bahasa target
 * - geolocation selalu error permission-denied; permissions.query untuk
 *   geolocation/notifications -> denied, camera/microphone -> prompt
 *   (keputusan asli di dialog native onPermissionRequest)
 * - RTCPeerConnection diblokir (tidak ada IP lokal/asli lewat WebRTC),
 *   termasuk saat mikrofon diizinkan untuk voice input
 */
fun isolationScript(effective: EffectiveIsolation): String {
    val zone = effective.timeZone?.let { "'${sanitizeZone(it)}'" } ?: "null"
    val lang = effective.language?.let { "'${sanitizeLanguage(it)}'" } ?: "null"
    return """
(function () {
  try {
    var ZONE = $zone;
    var LANG = $lang;
    if (ZONE) {
      var OrigDTF = Intl.DateTimeFormat;
      // Offset dihitung PER TANGGAL, bukan sekali saat halaman
      // dimuat: zona ber-DST punya offset berbeda di musim lain,
      // dan halaman yang hidup melewati pergantian DST tidak boleh
      // melaporkan offset basi (atau offset sistem).
      var offsetFor = function (date) {
        try {
          var parts = new OrigDTF('en-US', { timeZone: ZONE, timeZoneName: 'longOffset' })
            .formatToParts(date);
          for (var i = 0; i < parts.length; i++) {
            if (parts[i].type === 'timeZoneName') {
              var m = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(parts[i].value);
              if (m) {
                var sign = m[1] === '-' ? 1 : -1;
                return sign * (parseInt(m[2], 10) * 60 + parseInt(m[3] || '0', 10));
              } else if (parts[i].value === 'GMT') { return 0; }
            }
          }
        } catch (e) {}
        return null;
      };
      var PatchedDTF = function (locales, options) {
        options = Object.assign({}, options || {});
        if (!options.timeZone) options.timeZone = ZONE;
        if (locales === undefined && LANG) locales = LANG;
        return new OrigDTF(locales, options);
      };
      PatchedDTF.prototype = OrigDTF.prototype;
      PatchedDTF.supportedLocalesOf = OrigDTF.supportedLocalesOf.bind(OrigDTF);
      Intl.DateTimeFormat = PatchedDTF;
      if (offsetFor(new Date()) !== null) {
        Date.prototype.getTimezoneOffset = function () {
          var v = offsetFor(this);
          return v === null ? 0 : v;
        };
        // Getter lokal bawaan (getHours dkk) membaca zona SISTEM:
        // tanpa ini halaman membandingkan getHours vs getUTCHours
        // dan zona asli bocor walau Intl/getTimezoneOffset sudah
        // dispoof. Samakan dengan desktop (isolation.rs getters).
        var numericFmt = new OrigDTF('en-US', {
          timeZone: ZONE, weekday: 'short', year: 'numeric',
          month: '2-digit', day: '2-digit', hour: '2-digit',
          minute: '2-digit', second: '2-digit', hourCycle: 'h23'
        });
        var numericParts = function (date) {
          var out = {};
          var parts = numericFmt.formatToParts(date);
          for (var i = 0; i < parts.length; i++) {
            out[parts[i].type] = parts[i].value;
          }
          return out;
        };
        var getters = {
          getFullYear: function (p) { return +p.year; },
          getMonth: function (p) { return +p.month - 1; },
          getDate: function (p) { return +p.day; },
          getDay: function (p) {
            return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
              .indexOf(p.weekday);
          },
          getHours: function (p) { return +p.hour % 24; },
          getMinutes: function (p) { return +p.minute; },
          getSeconds: function (p) { return +p.second; }
        };
        Object.keys(getters).forEach(function (name) {
          Date.prototype[name] = function () {
            if (isNaN(this.getTime())) return NaN;
            return getters[name](numericParts(this));
          };
        });
        if (Date.prototype.getYear) {
          Date.prototype.getYear = function () {
            if (isNaN(this.getTime())) return NaN;
            return +numericParts(this).year - 1900;
          };
        }
        // Date.toString()/toTimeString() bawaan memuat offset +
        // nama zona SISTEM ("GMT+07:00 (Waktu Indonesia Barat)"):
        // itu membocorkan zona asli walau Intl sudah dispoof.
        var pad = function (n) { return (n < 10 ? '0' : '') + n; };
        var zonedParts = function (date) {
          var fmt = new OrigDTF('en-US', {
            timeZone: ZONE, weekday: 'short', year: 'numeric',
            month: 'short', day: '2-digit', hour: '2-digit',
            minute: '2-digit', second: '2-digit', hourCycle: 'h23'
          });
          var out = {};
          var parts = fmt.formatToParts(date);
          for (var i = 0; i < parts.length; i++) {
            out[parts[i].type] = parts[i].value;
          }
          return out;
        };
        var gmtLabel = function (date) {
          var off = -offsetFor(date);
          var sign = off < 0 ? '-' : '+';
          var abs = Math.abs(off);
          return 'GMT' + sign + pad(Math.floor(abs / 60)) + pad(abs % 60);
        };
        Date.prototype.toString = function () {
          if (isNaN(this.getTime())) return 'Invalid Date';
          var p = zonedParts(this);
          return p.weekday + ' ' + p.month + ' ' + p.day + ' ' + p.year +
            ' ' + p.hour + ':' + p.minute + ':' + p.second + ' ' +
            gmtLabel(this) + ' (' + ZONE + ')';
        };
        Date.prototype.toTimeString = function () {
          if (isNaN(this.getTime())) return 'Invalid Date';
          var p = zonedParts(this);
          return p.hour + ':' + p.minute + ':' + p.second + ' ' +
            gmtLabel(this) + ' (' + ZONE + ')';
        };
        Date.prototype.toDateString = function () {
          if (isNaN(this.getTime())) return 'Invalid Date';
          var p = zonedParts(this);
          return p.weekday + ' ' + p.month + ' ' + p.day + ' ' + p.year;
        };
        // toLocale* tanpa argumen memakai locale + zona sistem.
        var origToLocaleString = Date.prototype.toLocaleString;
        var origToLocaleDateString = Date.prototype.toLocaleDateString;
        var origToLocaleTimeString = Date.prototype.toLocaleTimeString;
        var withZone = function (options) {
          options = Object.assign({}, options || {});
          if (!options.timeZone) options.timeZone = ZONE;
          return options;
        };
        Date.prototype.toLocaleString = function (locales, options) {
          return origToLocaleString.call(
            this, locales === undefined && LANG ? LANG : locales,
            withZone(options));
        };
        Date.prototype.toLocaleDateString = function (locales, options) {
          return origToLocaleDateString.call(
            this, locales === undefined && LANG ? LANG : locales,
            withZone(options));
        };
        Date.prototype.toLocaleTimeString = function (locales, options) {
          return origToLocaleTimeString.call(
            this, locales === undefined && LANG ? LANG : locales,
            withZone(options));
        };
      }
    }
    if (LANG) {
      try {
        Object.defineProperty(navigator, 'language', { get: function () { return LANG; } });
        Object.defineProperty(navigator, 'languages', {
          get: function () { return [LANG, LANG.split('-')[0]]; }
        });
      } catch (e) {}
    }
    try {
      var denied = function (success, error) {
        if (error) setTimeout(function () {
          error({ code: 1, message: 'User denied Geolocation' });
        }, 0);
        return 0;
      };
      if (navigator.geolocation) {
        navigator.geolocation.getCurrentPosition = denied;
        navigator.geolocation.watchPosition = denied;
      }
    } catch (e) {}
    try {
      if (navigator.permissions && navigator.permissions.query) {
        var origQuery = navigator.permissions.query.bind(navigator.permissions);
        navigator.permissions.query = function (desc) {
          if (desc && ['geolocation', 'notifications'].indexOf(desc.name) >= 0) {
            return Promise.resolve({ state: 'denied', onchange: null });
          }
          if (desc && ['camera', 'microphone'].indexOf(desc.name) >= 0) {
            // Bukan denied: situs harus mencoba getUserMedia, lalu dialog
            // izin native Muse Deck yang memutuskan per akun.
            return Promise.resolve({ state: 'prompt', onchange: null });
          }
          return origQuery(desc);
        };
      }
    } catch (e) {}
    try {
      var BlockedRTC = function () { throw new Error('WebRTC diblokir Muse Deck'); };
      window.RTCPeerConnection = BlockedRTC;
      window.webkitRTCPeerConnection = BlockedRTC;
    } catch (e) {}
  } catch (e) {}
})();
""".trimIndent()
}
