package com.musedeck.app

/**
 * Auto-approve per akun untuk kartu persetujuan muse.ai.
 *
 * Mati secara bawaan untuk setiap akun. Saat pengguna menyalakannya
 * untuk satu akun (sesudah peringatan eksplisit), kartu persetujuan
 * — pasangan tombol Allow + Deny yang terlihat dalam satu kontainer
 * kartu — hanya diklik bila situs yang disebut kartu, kategori aksi
 * dari teks kartu, atau chat saat ini ada di daftar percaya akun
 * itu. Kartu tak dikenal tidak pernah diklik; kartu itu muncul di
 * panel keputusan dengan tombol percaya sekali ketuk. Kartu
 * checkout/pembelian/pembayaran/order/harga tidak pernah
 * di-auto-klik, walau dipercaya (lihat [isCheckoutText]).
 *
 * Keputusan percaya hidup di Kotlin, tidak pernah di halaman:
 * script halaman hanya mendeteksi kartu dan melaporkannya lewat
 * bridge per-akun (akun terikat objek WebView-nya). Satu-satunya
 * config yang didorong ke halaman adalah bendera nyala/mati;
 * halaman yang memalsukan bendera/laporan tidak mendapat apa-apa,
 * karena Kotlin memeriksa ulang enabled/route/tidur, menurunkan
 * ulang kategori + vonis checkout dari teks kartu, dan script klik
 * yang dievaluasi balik mencari kartu persisnya lewat fingerprint,
 * memverifikasi ulang pasangan tombol, teks laporan, dan guard
 * checkout sebelum mengklik Allow tepat sekali.
 *
 * Deteksi bersifat heuristik — muse.ai tidak menyediakan API
 * persetujuan dan DOM kartu aslinya belum terverifikasi terhadap
 * script ini. Kartu yang tidak cocok aturan pasangan/kontainer/
 * konteks dibiarkan untuk pengguna: mode gagal yang aman.
 *
 * Cermin desktop `src-tauri/src/autoapprove.rs`: kategori, kata
 * kunci, dan inti script halaman harus tetap sama (tes kontrak
 * membandingkannya).
 */

const val AUTO_APPROVE_TRUST_CAP = 100
const val AUTO_APPROVE_LOG_CAP = 200
const val AUTO_APPROVE_PENDING_CAP = 20
const val AUTO_APPROVE_SUMMARY_CAP = 240

/** Kategori aksi tetap; urutan aturan = prioritas. */
val AUTO_APPROVE_CATEGORIES = listOf(
    "open-site", "send-email", "send-message", "post",
    "download", "upload", "connector", "device"
)

private val CATEGORY_RULES: List<Pair<String, List<String>>> = listOf(
    "send-email" to listOf("email", "e-mail", "surel", "gmail", "outlook"),
    "send-message" to listOf(
        "send a message", "send message", "kirim pesan",
        "mengirim pesan", "whatsapp", "telegram", "sms",
        "direct message", "pesan langsung"
    ),
    "post" to listOf(
        "post", "publish", "posting", "publikasikan",
        "unggah postingan", "memposting"
    ),
    "download" to listOf(
        "download", "unduh", "mengunduh", "save the file",
        "simpan file", "simpan berkas"
    ),
    "upload" to listOf(
        "upload", "unggah", "mengunggah", "attach", "lampirkan",
        "lampiran"
    ),
    "connector" to listOf(
        "connector", "konektor", "integration", "integrasi", "mcp",
        "plugin"
    ),
    "device" to listOf(
        "device", "perangkat", "phone", "ponsel", "telepon genggam"
    ),
    "open-site" to listOf(
        "open", "visit", "browse", "buka", "membuka", "kunjungi",
        "website", "situs", "web page", "halaman web"
    )
)

/** Kata uang EN/ID: kartu yang memuatnya tidak pernah di-auto-klik. */
val AUTO_APPROVE_CHECKOUT_KEYWORDS = listOf(
    "checkout", "buy", "buying", "purchase", "purchasing", "pay",
    "paying", "payment", "paid", "order", "ordering", "price",
    "pricing", "cart", "billing", "invoice", "refund", "subscribe",
    "subscription", "credit card", "debit card", "bank transfer",
    "total due", "amount due",
    "beli", "membeli", "pembelian", "bayar", "membayar",
    "pembayaran", "harga", "keranjang", "tagihan", "langganan",
    "pesan sekarang", "kasir", "transaksi", "transfer uang",
    "transfer dana", "kartu kredit", "kartu debit"
)

data class AutoApproveConfig(
    val enabled: Boolean = false,
    /** Smart opt-in: low-risk auto, destructive/money gate. DWYOR. */
    val smart: Boolean = false,
    val warned: Boolean = false,
    val trustedSites: List<String> = emptyList(),
    val trustedCategories: List<String> = emptyList(),
    val trustedChats: List<String> = emptyList()
) {
    /** Perbaiki config termuat: entri valid saja, dedupe, cap. */
    fun sanitized(forceOff: Boolean = false): AutoApproveConfig = copy(
        enabled = if (forceOff) false else enabled,
        smart = if (forceOff) false else smart,
        warned = if (forceOff) false else warned,
        trustedSites = sanitizeTrustList(trustedSites) {
            sanitizeTrustSite(it)
        },
        trustedCategories = sanitizeTrustList(trustedCategories) {
            sanitizeTrustValue("category", it)
        },
        trustedChats = sanitizeTrustList(trustedChats) {
            sanitizeTrustChat(it)
        }
    )

    fun trustList(kind: String): List<String> = when (kind) {
        "site" -> trustedSites
        "category" -> trustedCategories
        "chat" -> trustedChats
        else -> emptyList()
    }

    fun withTrustList(kind: String, values: List<String>): AutoApproveConfig =
        when (kind) {
            "site" -> copy(trustedSites = values)
            "category" -> copy(trustedCategories = values)
            "chat" -> copy(trustedChats = values)
            else -> this
        }
}

private fun sanitizeTrustList(
    raw: List<String>,
    clean: (String) -> String?
): List<String> {
    val out = mutableListOf<String>()
    for (entry in raw) {
        val value = clean(entry) ?: continue
        if (value !in out) out.add(value)
        if (out.size >= AUTO_APPROVE_TRUST_CAP) break
    }
    return out
}

/**
 * Situs yang bisa dipercaya: host telanjang huruf kecil bertitik,
 * tanpa skema/port/path, tidak pernah muse.ai sendiri.
 */
fun sanitizeTrustSite(raw: String): String? {
    val host = raw.trim().trimEnd('.').lowercase()
    if (host.isEmpty() || host.length > 253 || '.' !in host) return null
    if (host == "muse.ai" || host.endsWith(".muse.ai")) return null
    val labels = host.split('.')
    if (labels.size < 2) return null
    for (label in labels) {
        if (label.isEmpty() || label.length > 63 ||
            label.startsWith('-') || label.endsWith('-') ||
            !label.all { it.isLetterOrDigit() && it.code < 128 || it == '-' }
        ) {
            return null
        }
    }
    val tld = labels.last()
    if (tld.length < 2 || !tld.all { it.isLetter() && it.code < 128 } ||
        tld in setOf(
            "png", "jpg", "jpeg", "gif", "webp", "svg", "pdf", "txt",
            "md", "zip", "mp4", "mp3", "json", "html"
        )
    ) {
        return null
    }
    return host
}

/** Chat yang bisa dipercaya: path muse.ai satu chat, bukan "/". */
fun sanitizeTrustChat(raw: String): String? {
    val path = raw.trim()
    if (path.length < 2 || path.length > 200 ||
        !path.startsWith('/')
    ) {
        return null
    }
    if (path.any { it.isISOControl() || it.isWhitespace() || it == '?' || it == '#' }) {
        return null
    }
    return path
}

fun sanitizeTrustValue(kind: String, raw: String): String? = when (kind) {
    "site" -> sanitizeTrustSite(raw)
    "category" -> raw.trim().lowercase()
        .takeIf { it in AUTO_APPROVE_CATEGORIES }
    "chat" -> sanitizeTrustChat(raw)
    else -> null
}

/** Satu kartu persetujuan seperti dilaporkan script halaman. */
data class ApprovalCard(
    val fingerprint: String,
    val site: String,
    val summary: String
) {
    /**
     * Bersihkan laporan halaman: ringkasan terbatas tanpa kontrol;
     * situs yang tidak valid atau tidak benar-benar disebut teks
     * kartu dibuang (laporan palsu tidak bisa mengklaim situs
     * dipercaya yang tidak disebut kartu).
     */
    fun sanitized(): ApprovalCard? {
        if (fingerprint.isEmpty() || fingerprint.length > 32 ||
            !fingerprint.all { it.isLetterOrDigit() && it.code < 128 || it == '-' }
        ) {
            return null
        }
        val cleanSummary = summary
            .map { if (it.isISOControl()) ' ' else it }
            .joinToString("")
            .split(Regex("\\s+"))
            .filter { it.isNotEmpty() }
            .joinToString(" ")
            .take(AUTO_APPROVE_SUMMARY_CAP)
        if (cleanSummary.isEmpty()) return null
        val cleanSite = sanitizeTrustSite(site)
            ?.takeIf { cleanSummary.lowercase().contains(it) }
            ?: ""
        return copy(site = cleanSite, summary = cleanSummary)
    }

    fun category(): String? =
        autoApproveCategoryFor(summary, site.isNotEmpty())

    fun isCheckout(): Boolean = isCheckoutText(summary)
}

/** Turunkan kategori tetap dari teks kartu; null = tak dikenal. */
fun autoApproveCategoryFor(text: String, namesSite: Boolean): String? {
    val lower = text.lowercase()
    for ((category, keywords) in CATEGORY_RULES) {
        if (keywords.any { containsWord(lower, it) }) return category
    }
    if (namesSite) return "open-site"
    return null
}

/**
 * Guard kartu uang: kata checkout/pembelian/pembayaran/order/harga
 * EN/ID atau nominal mata uang. Diperiksa sebelum kepercayaan.
 */
fun isCheckoutText(text: String): Boolean {
    val lower = text.lowercase()
        .replace("in order to", " ")
        .replace("pay attention", " ")
    if (AUTO_APPROVE_CHECKOUT_KEYWORDS.any { containsWord(lower, it) }) {
        return true
    }
    return hasCurrencyAmount(lower)
}

private fun hasCurrencyAmount(lower: String): Boolean {
    for (marker in listOf("rp", "idr", "usd", "eur", "sgd", "\u0024", "€", "£")) {
        var from = 0
        while (true) {
            val pos = lower.indexOf(marker, from)
            if (pos < 0) break
            val beforeOk = pos == 0 ||
                !lower[pos - 1].isLetterOrDigit()
            val rest = lower.substring(pos + marker.length).trimStart()
            if (beforeOk && rest.firstOrNull()?.isDigit() == true) {
                return true
            }
            from = pos + marker.length
        }
    }
    for (unit in listOf("ribu", "juta", "dollar", "dollars", "dolar")) {
        var from = 0
        while (true) {
            val pos = lower.indexOf(unit, from)
            if (pos < 0) break
            val before = lower.substring(0, pos).trimEnd()
            if (before.lastOrNull()?.isDigit() == true &&
                containsWord(lower, unit)
            ) {
                return true
            }
            from = pos + unit.length
        }
    }
    return false
}

/** Cek substring batas-kata pada teks yang sudah huruf kecil. */
private fun containsWord(lower: String, needle: String): Boolean {
    var from = 0
    while (true) {
        val pos = lower.indexOf(needle, from)
        if (pos < 0) return false
        val end = pos + needle.length
        val beforeOk = pos == 0 || !lower[pos - 1].isLetterOrDigit()
        val afterOk = end >= lower.length ||
            !lower[end].isLetterOrDigit()
        if (beforeOk && afterOk) return true
        from = pos + 1
    }
}

private val DESTRUCTIVE_WORDS = listOf(
    "delete", "erase", "remove permanently", "destroy", "format",
    "uninstall", "revoke", "wipe", "drop table", "terminate",
    "password", "credential", "secret key", "api key",
    "hapus permanen", "menghapus", "hapus semua", "cabut akses",
    "kata sandi", "kredensial", "kunci rahasia"
)

fun isDestructiveText(text: String): Boolean {
    val lower = text.lowercase()
    return DESTRUCTIVE_WORDS.any { containsWord(lower, it) }
}

enum class AutoApproveMatchedBy(val wire: String) {
    SITE("site"), CATEGORY("category"), CHAT("chat"), SMART("smart")
}

sealed interface AutoApproveDecision {
    data class Click(val matchedBy: AutoApproveMatchedBy) :
        AutoApproveDecision
    data class Pending(val checkout: Boolean) : AutoApproveDecision
    data object Ignore : AutoApproveDecision
}

/**
 * Seluruh keputusan percaya, murni dan teruji unit. [gatesOpen]
 * dihitung pemanggil dari keadaan aplikasi hidup (akun bangun,
 * route tidak terblokir).
 */
fun autoApproveDecide(
    config: AutoApproveConfig,
    gatesOpen: Boolean,
    card: ApprovalCard,
    chatPath: String
): AutoApproveDecision {
    if (!config.enabled || !gatesOpen) return AutoApproveDecision.Ignore
    if (card.isCheckout() || isDestructiveText(card.summary)) {
        return AutoApproveDecision.Pending(checkout = card.isCheckout())
    }
    if (card.site.isNotEmpty() && card.site in config.trustedSites) {
        return AutoApproveDecision.Click(AutoApproveMatchedBy.SITE)
    }
    val category = card.category()
    if (category != null && category in config.trustedCategories) {
        return AutoApproveDecision.Click(AutoApproveMatchedBy.CATEGORY)
    }
    if (chatPath.isNotEmpty() && chatPath in config.trustedChats) {
        return AutoApproveDecision.Click(AutoApproveMatchedBy.CHAT)
    }
    if (config.smart && category in listOf("open-site", "download")) {
        return AutoApproveDecision.Click(AutoApproveMatchedBy.SMART)
    }
    return AutoApproveDecision.Pending(checkout = false)
}

/** Kartu tak dikenal/uang yang menunggu di panel keputusan. */
data class PendingApprovalCard(
    val accountId: String,
    val fingerprint: String,
    val site: String,
    val category: String?,
    val chat: String,
    val summary: String,
    val checkout: Boolean,
    val firstSeenMs: Long
)

/** Satu auto-klik, dicatat sesudah halaman mengonfirmasi klik. */
data class AutoApproveLogEntry(
    val tsMs: Long,
    val accountId: String,
    val site: String,
    val category: String?,
    val chat: String,
    val summary: String,
    val matchedBy: String
) {
    fun sanitized(): AutoApproveLogEntry? {
        if (accountId.isEmpty() || accountId.length > 128) return null
        return copy(
            site = sanitizeTrustSite(site) ?: "",
            category = category?.takeIf { it in AUTO_APPROVE_CATEGORIES },
            chat = sanitizeTrustChat(chat) ?: "",
            summary = summary
                .map { if (it.isISOControl()) ' ' else it }
                .joinToString("")
                .take(AUTO_APPROVE_SUMMARY_CAP),
            matchedBy = matchedBy.takeIf {
                it in setOf("site", "category", "chat")
            } ?: ""
        )
    }
}

fun pushAutoApproveLog(
    log: MutableList<AutoApproveLogEntry>,
    entry: AutoApproveLogEntry
) {
    log.add(entry)
    while (log.size > AUTO_APPROVE_LOG_CAP) log.removeAt(0)
}

fun sanitizeAutoApproveLog(
    raw: List<AutoApproveLogEntry>
): MutableList<AutoApproveLogEntry> {
    val out = raw.mapNotNull { it.sanitized() }.toMutableList()
    while (out.size > AUTO_APPROVE_LOG_CAP) out.removeAt(0)
    return out
}

// ---------------- script halaman ----------------
// Inti pencari kartu sama persis dengan desktop; hanya transport
// `send` yang berbeda (bridge per-akun di sini, navigasi
// terintersep di desktop).

private val PAGE_CORE = """
  var ALLOW = /^(allow|approve|accept|always allow|allow once|izinkan|setujui|terima|selalu izinkan)\b/;
  var DENY = /^(deny|reject|decline|tolak|batalkan)\b/;
  var CONTEXT = /(allow|approve|permission|izinkan|setujui|persetujuan)/;
  var CHECKOUT = /(^|[^a-z0-9])(checkout|buy|buying|purchase|purchasing|pay|paying|payment|paid|order|ordering|price|pricing|cart|billing|invoice|refund|subscribe|subscription|credit card|debit card|bank transfer|total due|amount due|beli|membeli|pembelian|bayar|membayar|pembayaran|harga|keranjang|tagihan|langganan|pesan sekarang|kasir|transaksi|transfer uang|transfer dana|kartu kredit|kartu debit)([^a-z0-9]|\u0024)/;
  var CURRENCY = /(^|[^a-z0-9])(rp|idr|usd|eur|sgd|\\u0024|€|£)\s?[0-9]|[0-9]\s?(ribu|juta|dollars?|dolar)([^a-z0-9]|\u0024)/;

  function visible(el) {
    if (!el || el.disabled) return false;
    if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return false;
    if (!el.getClientRects || !el.getClientRects().length) return false;
    var rect = el.getBoundingClientRect();
    if (rect.width < 8 || rect.height < 8) return false;
    var style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden' &&
      Number(style.opacity) !== 0;
  }

  function label(el) {
    var raw = (el.getAttribute && (el.getAttribute('aria-label') ||
      el.getAttribute('title'))) || el.innerText || el.textContent || '';
    return raw.trim().toLowerCase().replace(/\s+/g, ' ');
  }

  function normalize(text) {
    return (text || '').replace(/\s+/g, ' ').trim();
  }

  function isCheckout(text) {
    var lower = (' ' + text.toLowerCase() + ' ')
      .replace(/in order to/g, ' ')
      .replace(/pay attention/g, ' ');
    return CHECKOUT.test(lower) || CURRENCY.test(lower);
  }

  function fingerprint(text) {
    var h1 = 0x811c9dc5, h2 = 0x01000193;
    var s = text.toLowerCase() + '|' + location.pathname;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
    }
    function hex(n) {
      var out = (n >>> 0).toString(16);
      while (out.length < 8) out = '0' + out;
      return out;
    }
    return hex(h1) + hex(h2);
  }

  function siteIn(text) {
    var lower = text.toLowerCase();
    var re = /([a-z0-9-]+(?:\.[a-z0-9-]+)+)/g;
    var match;
    while ((match = re.exec(lower)) !== null) {
      var host = match[1].replace(/\.+\u0024/, '');
      var labels = host.split('.');
      var tld = labels[labels.length - 1];
      if (labels.length < 2 || tld.length < 2) continue;
      if (!/^[a-z]+\u0024/.test(tld)) continue;
      if (host === 'muse.ai' || host.endsWith('.muse.ai')) continue;
      if (/^(png|jpg|jpeg|gif|webp|svg|pdf|txt|md|zip|mp4|mp3|json|html)\u0024/.test(tld)) continue;
      var bad = false;
      for (var i = 0; i < labels.length; i++) {
        if (!labels[i] || labels[i].charAt(0) === '-' ||
            labels[i].charAt(labels[i].length - 1) === '-') bad = true;
      }
      if (!bad) return host;
    }
    return '';
  }

  // Find approval cards: a visible Allow button whose smallest
  // ancestor container also holds a visible Deny button, with
  // bounded card text and approval wording. One entry per card.
  function findCards() {
    var buttons = document.querySelectorAll('button, [role="button"]');
    var cards = [];
    var seenContainers = [];
    for (var i = 0; i < buttons.length && i < 600; i++) {
      var allowBtn = buttons[i];
      if (!visible(allowBtn)) continue;
      var text = label(allowBtn);
      if (!text || text.length > 40 || !ALLOW.test(text)) continue;
      if (allowBtn.closest && allowBtn.closest('[role="log"]')) continue;
      var node = allowBtn.parentElement;
      var container = null;
      var denyBtn = null;
      for (var depth = 0; node && depth < 10; depth++) {
        if (node === document.body || node === document.documentElement) break;
        var inner = node.querySelectorAll('button, [role="button"]');
        if (inner.length > 8) break;
        var found = null;
        for (var j = 0; j < inner.length; j++) {
          if (inner[j] === allowBtn || !visible(inner[j])) continue;
          var denyText = label(inner[j]);
          if (denyText && denyText.length <= 40 && DENY.test(denyText)) {
            found = inner[j];
            break;
          }
        }
        if (found) {
          container = node;
          denyBtn = found;
          break;
        }
        node = node.parentElement;
      }
      if (!container || !denyBtn) continue;
      if (seenContainers.indexOf(container) >= 0) continue;
      if (container.closest && container.closest('[role="log"]')) continue;
      var cardText = normalize(container.innerText || container.textContent || '');
      if (cardText.length < 10 || cardText.length > 4000) continue;
      if (!CONTEXT.test(cardText.toLowerCase())) continue;
      seenContainers.push(container);
      cards.push({
        container: container,
        allowBtn: allowBtn,
        text: cardText,
        fingerprint: fingerprint(cardText)
      });
      if (cards.length >= 5) break;
    }
    return cards;
  }
""".trimIndent()

private val BRIDGE_SEND = """
  function send(kind, payload) {
    try {
      MuseDeckApprove.report(kind, JSON.stringify(payload));
    } catch (e) {}
  }
""".trimIndent()

/**
 * Script awal WebView akun (tidak pernah popup login). Seed
 * bendera dibakar saat WebView dibuat; nilai hidup di
 * localStorage dan ditulis paksa oleh [autoApproveUpdateScript]
 * tiap toggle. Bendera hanya menggerbangi pemindaian/laporan —
 * Kotlin memeriksa ulang setelan tersimpan sebelum klik apa pun.
 */
fun autoApproveInitScript(enabledSeed: Boolean): String = """
(function () {
  var host = location.hostname.toLowerCase();
  if (!(host === 'muse.ai' || host.endsWith('.muse.ai'))) return;
  var seed = $enabledSeed;
  try {
    if (localStorage.getItem('__museDeckAutoApprove') === null) {
      localStorage.setItem('__museDeckAutoApprove', seed ? '1' : '0');
    }
  } catch (e) {}
  if (window.__museDeckAutoApproveInstalled) return;
  window.__museDeckAutoApproveInstalled = true;
  window.__museDeckAutoApproveClicked =
    window.__museDeckAutoApproveClicked || {};
$PAGE_CORE
  function enabled() {
    try {
      return localStorage.getItem('__museDeckAutoApprove') === '1';
    } catch (e) {
      return false;
    }
  }
$BRIDGE_SEND
  var lastSentAt = {};
  var present = {};
  function scan() {
    if (!enabled()) {
      present = {};
      return;
    }
    if (document.readyState !== 'complete') return;
    var cards;
    try { cards = findCards(); } catch (e) { return; }
    var now = Date.now();
    var stillPresent = {};
    var queue = [];
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      stillPresent[card.fingerprint] = true;
      if (window.__museDeckAutoApproveClicked[card.fingerprint]) continue;
      var last = lastSentAt[card.fingerprint] || 0;
      if (now - last < 20000) continue;
      lastSentAt[card.fingerprint] = now;
      queue.push(['card', {
        fingerprint: card.fingerprint,
        site: siteIn(card.text),
        summary: card.text.slice(0, 240)
      }]);
    }
    for (var fp in present) {
      if (!stillPresent[fp]) queue.push(['gone', { fingerprint: fp }]);
    }
    present = stillPresent;
    queue.forEach(function (item, index) {
      setTimeout(function () { send(item[0], item[1]); }, index * 350);
    });
  }
  window.__museDeckAutoApproveScan = scan;
  setInterval(scan, 1500);
  setTimeout(scan, 800);
})();
""".trimIndent()

/** Dorong perubahan toggle/percaya tanpa membuat ulang WebView. */
fun autoApproveUpdateScript(enabled: Boolean): String {
    val value = if (enabled) "1" else "0"
    return "try { var h = location.hostname.toLowerCase(); " +
        "if (h === 'muse.ai' || h.endsWith('.muse.ai')) { " +
        "localStorage.setItem('__museDeckAutoApprove', '$value'); " +
        "if (window.__museDeckAutoApproveScan) " +
        "window.__museDeckAutoApproveScan(); " +
        "} } catch (e) {}"
}

/**
 * Script klik yang dievaluasi Kotlin sesudah keputusan percaya.
 * Mencari ulang kartu persisnya lewat fingerprint, memverifikasi
 * pasangan Allow+Deny terlihat, teks laporan benar bagian teks
 * kartu, dan guard checkout pada teks kartu utuh, lalu mengklik
 * Allow sekali dan mengonfirmasi balik.
 */
fun autoApproveClickScript(fingerprint: String, summary: String): String {
    val fpJson = jsonQuote(fingerprint)
    val probeJson = jsonQuote(summary.take(120))
    return """
(function () {
  var host = location.hostname.toLowerCase();
  if (!(host === 'muse.ai' || host.endsWith('.muse.ai'))) return;
  window.__museDeckAutoApproveClicked =
    window.__museDeckAutoApproveClicked || {};
$PAGE_CORE
$BRIDGE_SEND
  var target = $fpJson;
  var probe = $probeJson;
  if (window.__museDeckAutoApproveClicked[target]) return;
  var cards;
  try { cards = findCards(); } catch (e) { return; }
  for (var i = 0; i < cards.length; i++) {
    var card = cards[i];
    if (card.fingerprint !== target) continue;
    if (probe && card.text.indexOf(probe) < 0) break;
    if (isCheckout(card.text)) break;
    window.__museDeckAutoApproveClicked[target] = true;
    card.allowBtn.click();
    send('clicked', { fingerprint: target });
    return;
  }
  send('click-missed', { fingerprint: target });
})();
""".trimIndent()
}

/** Kutip string sebagai literal JSON/JS yang aman. */
private fun jsonQuote(raw: String): String {
    val out = StringBuilder("\"")
    for (c in raw) {
        when {
            c == '"' -> out.append("\\\"")
            c == '\\' -> out.append("\\\\")
            c == '\n' -> out.append("\\n")
            c == '\r' -> out.append("\\r")
            c == '\t' -> out.append("\\t")
            c.code < 0x20 -> out.append(
                "\\u" + c.code.toString(16).padStart(4, '0')
            )
            else -> out.append(c)
        }
    }
    return out.append('"').toString()
}
