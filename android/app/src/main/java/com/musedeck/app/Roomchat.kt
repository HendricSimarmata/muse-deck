package com.musedeck.app

import java.net.URLDecoder
import java.net.URLEncoder
import java.util.Base64
import java.util.Locale
import org.json.JSONArray
import org.json.JSONObject

/**
 * Pure roomchat logic (no Android views): saved-room storage shape,
 * invite-link parsing/building, name/slug rules, Supabase URL and
 * secret-key checks, and RPC error classification. Kept separate
 * from MainActivity so it is unit-testable on the JVM.
 *
 * Security invariants carried over from the desktop client:
 * - Only the anon/publishable key may live in the app; secret /
 *   service_role keys are rejected before they are ever saved.
 * - Member tokens are stored only Keystore-encrypted in the app's
 *   private prefs (never plaintext), and only for members this
 *   phone created/rotated (so their invite link can be copied
 *   again). The server stores only token hashes.
 */

/** One room this phone can open, as saved in prefs JSON. */
data class SavedRoom(
    val slug: String,
    var title: String = "",
    var myName: String = "",
    var myToken: String = "",
    var myRole: String = "",
    var mode: String = "parallel",
    var closed: Boolean = false,
    // Per-room Supabase override from its invite link; empty means
    // "use the shared settings saved on this phone".
    var url: String = "",
    var anon: String = "",
    var draft: String = "",
    var lastOpenedMs: Long = 0L,
    // member name -> token, only for members created/rotated here.
    val memberTokens: MutableMap<String, String> = mutableMapOf()
) {
    fun displayTitle(): String = title.ifBlank { slug }
}

fun savedRoomsToJson(rooms: List<SavedRoom>): String {
    val arr = JSONArray()
    for (room in rooms) {
        val tokens = JSONObject()
        for ((name, token) in room.memberTokens) tokens.put(name, token)
        arr.put(
            JSONObject()
                .put("slug", room.slug)
                .put("title", room.title)
                .put("myName", room.myName)
                .put("myToken", room.myToken)
                .put("myRole", room.myRole)
                .put("mode", room.mode)
                .put("closed", room.closed)
                .put("url", room.url)
                .put("anon", room.anon)
                .put("draft", room.draft)
                .put("lastOpenedMs", room.lastOpenedMs)
                .put("memberTokens", tokens)
        )
    }
    return arr.toString()
}

/** Tolerant decode: broken entries are skipped, never fatal. */
fun savedRoomsFromJson(raw: String?): MutableList<SavedRoom> {
    val out = mutableListOf<SavedRoom>()
    if (raw.isNullOrBlank()) return out
    val arr = try {
        JSONArray(raw)
    } catch (_: Exception) {
        return out
    }
    for (i in 0 until arr.length()) {
        val obj = arr.optJSONObject(i) ?: continue
        val slug = obj.optString("slug").trim()
        if (slug.isEmpty()) continue
        val tokens = mutableMapOf<String, String>()
        val tokenObj = obj.optJSONObject("memberTokens")
        if (tokenObj != null) {
            val keys = tokenObj.keys()
            while (keys.hasNext()) {
                val key = keys.next()
                val value = tokenObj.optString(key)
                if (key.isNotEmpty() && value.isNotEmpty()) {
                    tokens[key] = value
                }
            }
        }
        out.add(
            SavedRoom(
                slug = slug,
                title = obj.optString("title"),
                myName = obj.optString("myName"),
                myToken = obj.optString("myToken"),
                myRole = obj.optString("myRole"),
                mode = obj.optString("mode").ifBlank { "parallel" },
                closed = obj.optBoolean("closed", false),
                url = obj.optString("url"),
                anon = obj.optString("anon"),
                draft = obj.optString("draft"),
                lastOpenedMs = obj.optLong("lastOpenedMs", 0L),
                memberTokens = tokens
            )
        )
    }
    return out
}

/** Fields carried by a musedeck://room invite link. */
data class ParsedInvite(
    val room: String,
    val token: String,
    val name: String,
    val url: String,
    val anon: String,
    val title: String
)

/**
 * Parse an invite link people actually paste: the full
 * musedeck://room?... link, possibly wrapped in surrounding text
 * or whitespace from a chat app. Returns null when room/token are
 * missing. Pure string work (no android.net.Uri) so it is testable.
 */
fun parseInviteLink(raw: String): ParsedInvite? {
    val text = raw.trim()
    if (text.isEmpty()) return null
    // If the link was pasted inside a sentence, take the link part.
    val start = text.indexOf("musedeck://")
    val link = if (start >= 0) {
        text.substring(start).takeWhile { !it.isWhitespace() }
            .trimEnd(')', ']', '}', '>', '.', ',', ';', '"', '\'')
    } else {
        text
    }
    val queryStart = link.indexOf('?')
    if (queryStart < 0) return null
    val params = mutableMapOf<String, String>()
    for (pair in link.substring(queryStart + 1).split('&')) {
        if (pair.isEmpty()) continue
        val eq = pair.indexOf('=')
        if (eq < 0) continue
        val key = urlDecode(pair.substring(0, eq)).trim().lowercase(Locale.US)
        val value = urlDecode(pair.substring(eq + 1)).trim()
        if (key.isNotEmpty()) params[key] = value
    }
    val room = params["room"].orEmpty()
    val token = params["token"].orEmpty()
    if (room.isEmpty() || token.isEmpty()) return null
    return ParsedInvite(
        room = room,
        token = token,
        name = params["name"].orEmpty(),
        url = params["url"].orEmpty(),
        anon = params["anon"].orEmpty(),
        title = params["title"].orEmpty()
    )
}

fun buildInviteLink(
    room: String,
    name: String,
    token: String,
    url: String,
    anon: String,
    title: String = ""
): String {
    val sb = StringBuilder("musedeck://room?")
    sb.append("room=").append(urlEncode(room))
    sb.append("&name=").append(urlEncode(name))
    sb.append("&token=").append(urlEncode(token))
    if (url.isNotEmpty()) sb.append("&url=").append(urlEncode(url))
    if (anon.isNotEmpty()) sb.append("&anon=").append(urlEncode(anon))
    if (title.isNotEmpty()) sb.append("&title=").append(urlEncode(title))
    return sb.toString()
}

private fun urlEncode(value: String): String =
    URLEncoder.encode(value, "UTF-8").replace("+", "%20")

private fun urlDecode(value: String): String = try {
    URLDecoder.decode(value, "UTF-8")
} catch (_: Exception) {
    value
}

/**
 * Member names are free for the user to choose, but the server
 * only accepts ^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$. Instead of
 * rejecting "Budi Santoso" with a regex lecture, clean it to
 * "Budi-Santoso" and let the UI report the final name honestly.
 * Returns "" when nothing usable remains.
 */
fun normalizeMemberName(raw: String): String {
    // A name the server already accepts must pass through exact:
    // trimming "Budi." to "Budi" breaks invite auth.
    if (isValidMemberName(raw.trim())) return raw.trim()
    val cleaned = raw.trim()
        .replace(Regex("\\s+"), "-")
        .replace(Regex("[^A-Za-z0-9_.-]"), "")
        .trim('-', '_', '.')
    if (cleaned.isEmpty()) return ""
    val capped = cleaned.take(64).trim('-', '_', '.')
    return if (capped.isEmpty() || !capped.first().isLetterOrDigit()) {
        ""
    } else {
        capped
    }
}

fun isValidMemberName(name: String): Boolean =
    name.matches(Regex("^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$"))

/**
 * Room slug from a free-form title plus a random suffix, so two
 * rooms with the same title do not collide and the user never has
 * to invent a slug. Server rule: ^[a-z0-9][a-z0-9-]{1,62}$.
 */
fun slugFromTitle(title: String, randomSuffix: String): String {
    val base = title.lowercase(Locale.US)
        .replace(Regex("[^a-z0-9]+"), "-")
        .trim('-')
        .take(40)
        .trim('-')
        .ifEmpty { "room" }
    val suffix = randomSuffix.lowercase(Locale.US)
        .replace(Regex("[^a-z0-9]"), "")
        .take(8)
        .ifEmpty { "x1" }
    return "$base-$suffix".take(63).trim('-')
}

/**
 * Normalize what people actually paste as a Supabase URL: missing
 * scheme, trailing slash, a copied /rest/v1 suffix, or a dashboard
 * URL. Returns "" for empty input, null for unusable input.
 */
fun normalizeSupabaseUrl(raw: String): String? {
    var url = raw.trim().trimEnd('/')
    if (url.isEmpty()) return ""
    val dash = Regex(
        "supabase\\.com/dashboard/project/([a-z0-9]+)",
        RegexOption.IGNORE_CASE
    ).find(url)
    if (dash != null) return "https://${dash.groupValues[1]}.supabase.co"
    if (url.endsWith("/rest/v1")) {
        url = url.removeSuffix("/rest/v1").trimEnd('/')
    }
    if (!url.contains("://")) url = "https://$url"
    val scheme = url.substringBefore("://").lowercase(Locale.US)
    val host = url.substringAfter("://")
        .substringBefore('/').substringBefore(':')
        .lowercase(Locale.US)
    if (host.isEmpty() || !host.contains('.') &&
        host != "localhost"
    ) {
        return null
    }
    val local = host == "localhost" || host == "127.0.0.1"
    if (scheme != "https" && !(scheme == "http" && local)) return null
    // Keep only scheme://host[:port] — paths are never part of the
    // project URL and a stray path breaks every RPC call.
    val authority = url.substringAfter("://").substringBefore('/')
    // Userinfo (https://good.supabase.co@evil.example) makes the
    // real host evil.example — refuse, never send tokens there.
    if (authority.contains('@')) return null
    return "$scheme://$authority"
}

/** The secret/service_role key must never enter this app. */
fun isSecretSupabaseKey(key: String): Boolean {
    val lower = key.lowercase(Locale.US)
    if (lower.contains("sb_secret_") || lower.contains("service_role")) {
        return true
    }
    val parts = key.split(".")
    if (parts.size == 3) {
        try {
            var payload = parts[1].replace('-', '+').replace('_', '/')
            while (payload.length % 4 != 0) payload += "="
            val decoded = String(
                Base64.getDecoder().decode(payload),
                Charsets.UTF_8
            )
            if (decoded.contains("service_role")) return true
        } catch (_: Exception) {
            // Not a decodable JWT: not proof of a secret key.
        }
    }
    return false
}

/** Why an RPC call failed, in terms the UI can explain plainly. */
enum class RpcFailure {
    /** HTTP 404: function missing -> schema.sql is old/not run. */
    OLD_SCHEMA,

    /** HTTP 401 without a roomchat message: the anon key is wrong. */
    KEY_REJECTED,

    /** Server raised a roomchat: domain error (see detail). */
    ROOM_REJECTED,

    /** Anything else; show the HTTP code honestly. */
    HTTP_OTHER
}

data class RpcErrorInfo(
    val failure: RpcFailure,
    val httpCode: Int,
    /** Server detail with the "roomchat:" prefix stripped. */
    val detail: String
)

/** Extract the human detail from a PostgREST error body. */
fun rpcErrorDetail(body: String): String {
    val trimmed = body.trim()
    if (trimmed.isEmpty()) return ""
    try {
        val obj = JSONObject(trimmed)
        val message = obj.optString("message")
        if (message.isNotEmpty()) {
            return message.removePrefix("roomchat:").trim()
        }
        val hint = obj.optString("hint")
        if (hint.isNotEmpty()) return hint.trim()
    } catch (_: Exception) {
        // Not JSON: fall through to the raw text.
    }
    return trimmed.removePrefix("roomchat:").trim().take(300)
}

fun classifyRpcError(httpCode: Int, body: String): RpcErrorInfo {
    val detail = rpcErrorDetail(body)
    val failure = when {
        httpCode == 404 -> RpcFailure.OLD_SCHEMA
        body.contains("roomchat:") -> RpcFailure.ROOM_REJECTED
        httpCode == 401 -> RpcFailure.KEY_REJECTED
        httpCode == 400 || httpCode == 403 -> RpcFailure.ROOM_REJECTED
        else -> RpcFailure.HTTP_OTHER
    }
    return RpcErrorInfo(failure, httpCode, detail)
}

/** First non-blank string among several possible field names. */
fun optStringAny(obj: JSONObject?, vararg keys: String): String {
    if (obj == null) return ""
    for (key in keys) {
        if (!obj.has(key) || obj.isNull(key)) continue
        val value = obj.optString(key).trim()
        if (value.isNotEmpty()) return value
    }
    return ""
}

/** Closed state from whichever shape the server returns. */
fun roomClosedFromInfo(obj: JSONObject?): Boolean {
    if (obj == null) return false
    if (obj.optBoolean("closed", false)) return true
    if (obj.optBoolean("is_closed", false)) return true
    val status = optStringAny(obj, "status", "state")
        .lowercase(Locale.US)
    if (status == "closed") return true
    if (obj.has("closed_at") && !obj.isNull("closed_at") &&
        obj.optString("closed_at").isNotBlank()
    ) {
        return true
    }
    return false
}

/**
 * Room actions whose RPCs only exist in the newest schema.sql:
 * close/reopen/delete/leave, rename room, member rotate/rename/
 * remove, task edit/delete. On an old schema these buttons must
 * explain the re-Run at click time; letting them confirm-then-404
 * into a status banner at the top of a long page reads as a dead
 * button. Create/join/add-member/set-mode/post/check/task-create/
 * task-update exist in the old schema and stay ungated.
 */
val NEW_SCHEMA_ROOM_ACTIONS = setOf(
    "close", "reopen", "delete", "leave", "rename_room",
    "rotate_token", "rename_member", "remove_member",
    "task_edit", "task_delete", "set_role"
)

/** True when [action] cannot work until schema.sql is re-Run. */
fun oldSchemaBlocks(action: String, oldSchema: Boolean): Boolean =
    oldSchema && action in NEW_SCHEMA_ROOM_ACTIONS

/**
 * Our own role as presence reports it, or null when presence
 * does not name us. Presence knows the real role even on the
 * old schema; without deriving it, a stale stored role (e.g.
 * "agent" from before a re-join as owner) hides the owner
 * buttons forever, because room_info is the only other source
 * and it is exactly what 404s there. Same fix as desktop.
 */
fun roleFromPresence(
    members: List<Pair<String, String>>,
    myName: String
): String? {
    if (myName.isBlank()) return null
    return members.firstOrNull { it.first == myName }
        ?.second?.takeIf { it.isNotBlank() }
}

/**
 * Honest member presence, mirroring desktop memberPresence:
 * LISTENING only while online AND the presence note says so
 * (an agent's running listen loop). Joining once heartbeats
 * online with an empty note, so online alone must never read
 * as "can reply"; a stale "listening" note offline is offline.
 */
enum class MemberPresence { READY, POLLING, LISTENING, ONLINE, OFFLINE }

/** Scheduled pollers check every ~15 min; server online lasts
 * 90 s, so a polling note seen within 20 min is still polling.
 * Mirrors desktop memberPresence (this window was desktop-only:
 * Android showed pollers offline 13 of every 15 minutes). */
const val POLLING_WINDOW_MS = 20 * 60 * 1000L

fun memberPresence(
    online: Boolean,
    note: String?,
    revoked: Boolean = false,
    lastSeenAt: String? = null,
    nowMs: Long = System.currentTimeMillis()
): MemberPresence {
    if (revoked) return MemberPresence.OFFLINE
    if (note?.trim() == "polling" && !lastSeenAt.isNullOrBlank()) {
        val thenMs = try {
            java.time.OffsetDateTime.parse(lastSeenAt.trim())
                .toInstant().toEpochMilli()
        } catch (_: Exception) {
            try {
                java.time.Instant.parse(lastSeenAt.trim()).toEpochMilli()
            } catch (_: Exception) {
                null
            }
        }
        // Future last_seen (clock skew / stale row) must not read
        // polling forever: allow 2 min of skew, no more.
        if (thenMs != null) {
            val age = nowMs - thenMs
            if (age >= -2 * 60 * 1000L && age < POLLING_WINDOW_MS) {
                return MemberPresence.POLLING
            }
        }
    }
    return when {
        !online -> MemberPresence.OFFLINE
        note?.trim() == "ready" -> MemberPresence.READY
        note?.trim() == "polling" -> MemberPresence.POLLING
        note?.trim() == "listening" -> MemberPresence.LISTENING
        else -> MemberPresence.ONLINE
    }
}

/** One-line excerpt for a quoted reply chip / quote block. */
fun quoteExcerpt(body: String, max: Int = 120): String {
    val flat = body.replace(Regex("\\s+"), " ").trim()
    return if (flat.length <= max) flat
    else flat.take(max).trimEnd() + "…"
}

/** Scenario starter: one tap fills the composer, never sends.
 * Mirrors desktop ROOM_SCENARIOS. */
data class RoomScenario(
    val id: String,
    val labelId: String,
    val labelEn: String,
    val textId: String,
    val textEn: String
)

val ROOM_SCENARIOS = listOf(
    RoomScenario(
        "brainstorm", "💡 Brainstorm", "💡 Brainstorm",
        "@all Brainstorm: [topik]. Masing-masing: kasih 3 ide " +
            "berbeda, singkat. Belum ada penilaian — ide liar boleh.",
        "@all Brainstorm: [topic]. Each of you: give 3 different " +
            "ideas, short. No judging yet — wild is fine."
    ),
    RoomScenario(
        "review", "🔍 Review", "🔍 Review",
        "@all Review ini: [tempel teks/link]. Masing-masing: apa " +
            "yang bagus, apa yang berisiko, satu perbaikan konkret. " +
            "Yang spesifik.",
        "@all Review this: [paste text/link]. Each of you: what " +
            "works, what is risky, one concrete fix. Be specific."
    ),
    RoomScenario(
        "plan", "🗂 Rencana", "🗂 Plan",
        "@all Rencana: [tujuan]. Pecah jadi langkah kecil, sebut " +
            "siapa mengerjakan tiap langkah, tandai langkah paling " +
            "berisiko.",
        "@all Plan: [goal]. Break it into small steps, say who " +
            "should do each step, and flag the riskiest step."
    ),
    RoomScenario(
        "decide", "⚖ Putuskan", "⚖ Decide",
        "@all Putuskan: [pilihan A] vs [pilihan B]. " +
            "Masing-masing: pilih satu, alasan terkuatmu, dan apa " +
            "yang bisa mengubah pilihanmu.",
        "@all Decide: [option A] vs [option B]. Each of you: " +
            "pick one, give your strongest reason, name what would " +
            "change your mind."
    ),
    RoomScenario(
        "handoff", "🤝 Serah terima", "🤝 Handoff",
        "@all Serah terima: [tugas]. Yang mengambil balas dulu " +
            "dengan: tujuan, keadaan sekarang, langkah berikut, " +
            "kebutuhan dari saya.",
        "@all Handoff: [task]. Whoever takes it replies first " +
            "with: goal, current state, next step, what you need " +
            "from me."
    )
)

fun scenarioText(scenario: RoomScenario, indonesian: Boolean): String =
    if (indonesian) scenario.textId else scenario.textEn

fun memberPresenceMark(presence: MemberPresence): String =
    when (presence) {
        MemberPresence.READY -> "●"
        MemberPresence.POLLING -> "◔"
        MemberPresence.LISTENING -> "◑"
        MemberPresence.ONLINE -> "◐"
        MemberPresence.OFFLINE -> "○"
    }

/** Relative "last seen" bucket; unit is justNow/minutes/hours/days. */
data class LastSeenAgo(val unit: String, val n: Long)

/**
 * Bucket an ISO-8601 last_seen_at (room_info / presence) against
 * [nowMs], or null when missing/unparseable. Mirrors desktop
 * lastSeenAgo.
 */
fun lastSeenAgo(lastSeenAt: String?, nowMs: Long): LastSeenAgo? {
    val raw = lastSeenAt?.trim().orEmpty()
    if (raw.isEmpty()) return null
    val thenMs = try {
        java.time.OffsetDateTime.parse(raw).toInstant().toEpochMilli()
    } catch (_: Exception) {
        try {
            java.time.Instant.parse(raw).toEpochMilli()
        } catch (_: Exception) {
            return null
        }
    }
    val mins = (nowMs - thenMs) / 60000L
    if (mins < 1) return LastSeenAgo("justNow", 0)
    if (mins < 60) return LastSeenAgo("minutes", mins)
    val hours = mins / 60
    if (hours < 24) return LastSeenAgo("hours", hours)
    return LastSeenAgo("days", hours / 24)
}

/** Relay modes the server enforces in roomchat_post. */
val ROOM_MODES = listOf("parallel", "chain", "single")

/** Task statuses the server accepts. */
val TASK_STATUSES = listOf("open", "doing", "blocked", "done")

/** Chunk size for media upload/download; mirrors schema.sql. */
const val MEDIA_CHUNK_BYTES = 512 * 1024

/** Media metadata as returned by roomchat_check / media RPCs. */
data class RoomMediaMeta(
    val id: String,
    val kind: String,
    val mime: String,
    val name: String,
    val size: Long,
    val sha256: String
)

fun parseMediaMeta(obj: JSONObject?): RoomMediaMeta? {
    if (obj == null) return null
    val id = obj.optString("id").trim()
    // Generic attachments arrive as kind "file" (and older rows
    // may omit kind/mime entirely). Rejecting them here made the
    // attachment vanish from the stream — a PNG uploaded as a
    // generic file showed nothing at all, not even an icon.
    // mediaRenderPlan decides the preview from kind/mime/name.
    val kind = obj.optString("kind").trim()
        .lowercase(Locale.US).ifEmpty { "file" }
    val mime = obj.optString("mime").trim()
        .ifEmpty { "application/octet-stream" }
    val name = obj.optString("name").trim()
    val size = obj.optLong("size", 0L)
    val sha = obj.optString("sha256").trim()
    if (!id.matches(Regex("[A-Za-z0-9_-]{1,128}")) ||
        kind !in listOf("image", "video", "file") ||
        name.isEmpty() || size <= 0 || size > 25L * 1024 * 1024 ||
        sha.length != 64
    ) {
        return null
    }
    return RoomMediaMeta(id, kind, mime, name, size, sha)
}

/** How an attachment previews in the stream. */
enum class MediaRenderPlan { IMAGE, VIDEO, TEXT, FILE }

private val IMAGE_EXTS = setOf(
    "png", "jpg", "jpeg", "webp", "gif", "bmp"
)
private val VIDEO_EXTS = setOf("mp4", "webm", "mov")
private val TEXT_EXTS = setOf("txt", "md", "log", "csv", "json")

/**
 * Preview plan from kind, mime, AND file-name extension. The
 * extension fallback is the point: a PNG sent as a generic
 * "file" with mime application/octet-stream (agent uploads do
 * this) must still preview as an image, not a broken/file icon.
 * Mirrors desktop mediaRenderPlan plus the extension fallback.
 */
fun mediaRenderPlan(
    kind: String,
    mime: String,
    name: String
): MediaRenderPlan {
    val k = kind.trim().lowercase(Locale.US)
    val m = mime.trim().lowercase(Locale.US)
    val ext = name.substringAfterLast('.', "")
        .lowercase(Locale.US)
    return when {
        k == "image" || m.startsWith("image/") ||
            ext in IMAGE_EXTS -> MediaRenderPlan.IMAGE
        k == "video" || m.startsWith("video/") ||
            ext in VIDEO_EXTS -> MediaRenderPlan.VIDEO
        m.startsWith("text/") || ext in TEXT_EXTS ->
            MediaRenderPlan.TEXT
        else -> MediaRenderPlan.FILE
    }
}

/** Why a picked file cannot be sent; the UI explains it plainly. */
enum class MediaVerdict {
    OK, BAD_TYPE, TOO_BIG_IMAGE, TOO_BIG_VIDEO
}

data class MediaSelection(
    val verdict: MediaVerdict,
    val kind: String = "",
    val mime: String = ""
)

private data class MediaType(val kind: String, val mime: String, val maxMb: Int)

private val MEDIA_TYPES = mapOf(
    "png" to MediaType("image", "image/png", 8),
    "jpg" to MediaType("image", "image/jpeg", 8),
    "jpeg" to MediaType("image", "image/jpeg", 8),
    "webp" to MediaType("image", "image/webp", 8),
    "gif" to MediaType("image", "image/gif", 8),
    "mp4" to MediaType("video", "video/mp4", 25),
    "webm" to MediaType("video", "video/webm", 25),
    "mov" to MediaType("video", "video/quicktime", 25)
)

/**
 * Client-side pre-check for a picked file. Extension wins (SAF mime
 * types are often generic), mime is the fallback. The server
 * re-validates type, size, sha256, and magic bytes at finish.
 */
fun validateMediaSelection(
    fileName: String,
    mimeType: String?,
    sizeBytes: Long
): MediaSelection {
    val ext = fileName.substringAfterLast('.', "")
        .lowercase(Locale.US)
    if (sizeBytes <= 0) return MediaSelection(MediaVerdict.BAD_TYPE)
    val type = MEDIA_TYPES[ext]
        ?: MEDIA_TYPES.values.firstOrNull { it.mime == mimeType }
        ?: return if (sizeBytes > 25L * 1024 * 1024) {
            MediaSelection(MediaVerdict.TOO_BIG_VIDEO, "file", mimeType ?: "application/octet-stream")
        } else {
            MediaSelection(MediaVerdict.OK, "file", mimeType ?: "application/octet-stream")
        }
    if (sizeBytes > type.maxMb * 1024L * 1024L) {
        return MediaSelection(
            if (type.kind == "image") {
                MediaVerdict.TOO_BIG_IMAGE
            } else {
                MediaVerdict.TOO_BIG_VIDEO
            },
            type.kind, type.mime
        )
    }
    return MediaSelection(MediaVerdict.OK, type.kind, type.mime)
}


/** Human file size for media labels, e.g. "1.2 MB". */
fun formatMediaBytes(sizeBytes: Long): String = when {
    sizeBytes < 1024 -> "$sizeBytes B"
    sizeBytes < 1024 * 1024 ->
        String.format(Locale.US, "%.1f KB", sizeBytes / 1024.0)
    else -> String.format(
        Locale.US, "%.1f MB", sizeBytes / (1024.0 * 1024.0)
    )
}

/**
 * Role an owner may switch a member to via roomchat_set_role
 * (owner-only RPC), or null when the member's role cannot be
 * toggled (owner, unknown). Agent <-> observer only.
 */
fun toggledMemberRole(role: String): String? =
    when (role.trim().lowercase(Locale.US)) {
        "agent" -> "observer"
        "observer" -> "agent"
        else -> null
    }

// ---------------- invite files (.txt / .env) ----------------
// The invite link carries the member token, so it is never
// rendered on screen any more: copy, save-to-file, or share the
// file. These builders are the file contents; the token only
// exists inside the file/clipboard, never in a visible field.

/** Safe invite file name, e.g. "invite-Sari.txt". */
fun inviteFileName(memberName: String, extension: String): String {
    val safe = memberName.replace(Regex("[^A-Za-z0-9_.-]"), "-")
        .trim('-', '.').ifEmpty { "member" }
    val ext = extension.trim().trimStart('.')
        .lowercase(Locale.US)
        .takeIf { it == "txt" || it == "env" } ?: "txt"
    return "invite-$safe.$ext"
}

/** Human invite .txt: who it is for, the secret warning, link. */
fun inviteTxtContent(
    memberName: String,
    roomTitle: String,
    link: String,
    indonesian: Boolean
): String = if (indonesian) {
    "Link undangan roomchat untuk $memberName" +
        (if (roomTitle.isNotBlank()) " — room \"$roomTitle\"" else "") +
        "\n\nRAHASIA: siapa pun yang memegang link ini bisa " +
        "masuk dan posting sebagai $memberName. Kirim hanya " +
        "ke $memberName, jangan dibagikan ke orang lain.\n\n" +
        "$link\n"
} else {
    "Roomchat invite link for $memberName" +
        (if (roomTitle.isNotBlank()) " — room \"$roomTitle\"" else "") +
        "\n\nSECRET: anyone holding this link can join and " +
        "post as $memberName. Send it only to $memberName; " +
        "do not share it with anyone else.\n\n$link\n"
}

/** Machine invite .env for agents: ROOM_INVITE='...' only. */
fun inviteEnvContent(link: String): String =
    "# Muse Deck roomchat invite (secret — do not share)\n" +
        "ROOM_INVITE='" + link.replace("'", "'\\''") + "'\n"

// ---------------- room chat export / import ----------------
// Export is a whitelist JSON envelope: messages, member
// names/roles, tasks. Tokens, the anon key, and the Supabase
// URL are NEVER written — an export is safe to share as a
// transcript, and importing it cannot resurrect credentials.
// Attachment bytes are not embedded; only their metadata is
// noted, and import says so on the re-posted message.

const val ROOM_EXPORT_FORMAT = "musedeck-roomchat-export"
const val ROOM_EXPORT_MAX_MESSAGES = 10000

data class RoomExportMessage(
    val id: Long,
    val from: String,
    val body: String,
    val createdAt: String,
    val replyTo: Long,
    val mediaName: String
)

data class RoomExport(
    val slug: String,
    val title: String,
    val messages: List<RoomExportMessage>
)

/**
 * Build the export JSON from raw server rows. Only whitelisted
 * fields are copied, so a stray token/anon field in a server
 * row can never leak into the file.
 */
fun buildRoomExportJson(
    slug: String,
    title: String,
    mode: String,
    exportedAtIso: String,
    members: JSONArray?,
    tasks: JSONArray?,
    messages: List<JSONObject>
): String {
    val memberArr = JSONArray()
    if (members != null) {
        for (i in 0 until members.length()) {
            val member = members.optJSONObject(i) ?: continue
            if (member.optBoolean("revoked", false)) continue
            val name = member.optString("name").trim()
            if (name.isEmpty()) continue
            memberArr.put(
                JSONObject()
                    .put("name", name)
                    .put("role", member.optString("role"))
            )
        }
    }
    val taskArr = JSONArray()
    if (tasks != null) {
        for (i in 0 until tasks.length()) {
            val task = tasks.optJSONObject(i) ?: continue
            taskArr.put(
                JSONObject()
                    .put("id", task.optLong("id", 0L))
                    .put("title", task.optString("title"))
                    .put("status", task.optString("status"))
                    .put(
                        "assignee",
                        optStringAny(task, "assignee", "assignee_name")
                    )
            )
        }
    }
    val messageArr = JSONArray()
    for (message in messages.take(ROOM_EXPORT_MAX_MESSAGES)) {
        val media = parseMediaMeta(message.optJSONObject("media"))
        val row = JSONObject()
            .put("id", message.optLong("id", 0L))
            .put(
                "from",
                optStringAny(message, "from", "name", "sender")
            )
            .put("body", message.optString("body"))
            .put("created_at", message.optString("created_at"))
            .put("reply_to", message.optLong("reply_to", 0L))
        if (media != null) {
            row.put(
                "media",
                JSONObject()
                    .put("name", media.name)
                    .put("kind", media.kind)
                    .put("mime", media.mime)
                    .put("size", media.size)
            )
        }
        messageArr.put(row)
    }
    return JSONObject()
        .put("format", ROOM_EXPORT_FORMAT)
        .put("version", 1)
        .put("exported_at", exportedAtIso)
        .put(
            "room",
            JSONObject()
                .put("slug", slug)
                .put("title", title)
                .put("mode", mode)
        )
        .put("members", memberArr)
        .put("tasks", taskArr)
        .put("messages", messageArr)
        .toString(2)
}

/**
 * Parse an export file back. Accepts only our envelope (or a
 * bare object with a messages array); anything else is null so
 * the UI can say "that is not a room export" honestly.
 */
fun parseRoomExport(raw: String?): RoomExport? {
    val text = raw?.trim().orEmpty()
    if (text.isEmpty()) return null
    val root = try {
        JSONObject(text)
    } catch (_: Exception) {
        return null
    }
    val format = root.optString("format")
    if (format.isNotEmpty() && format != ROOM_EXPORT_FORMAT) {
        return null
    }
    val arr = root.optJSONArray("messages") ?: return null
    val room = root.optJSONObject("room")
    val messages = mutableListOf<RoomExportMessage>()
    for (i in 0 until arr.length()) {
        if (messages.size >= ROOM_EXPORT_MAX_MESSAGES) break
        val row = arr.optJSONObject(i) ?: continue
        val body = row.optString("body")
        val mediaName = row.optJSONObject("media")
            ?.optString("name")?.trim().orEmpty()
        if (body.isBlank() && mediaName.isEmpty()) continue
        messages.add(
            RoomExportMessage(
                id = row.optLong("id", 0L),
                from = optStringAny(row, "from", "name", "sender")
                    .ifBlank { "?" },
                body = body.take(8000),
                createdAt = row.optString("created_at"),
                replyTo = row.optLong("reply_to", 0L),
                mediaName = mediaName
            )
        )
    }
    if (messages.isEmpty()) return null
    return RoomExport(
        slug = room?.optString("slug")?.trim().orEmpty(),
        title = room?.optString("title")?.trim().orEmpty(),
        messages = messages
    )
}

/**
 * Body re-posted on import. Import posts as the importing
 * member (the server cannot post as someone else), so the
 * original sender/time stay visible in the text and a missing
 * attachment is named, never silently dropped.
 */
fun importMessageBody(
    message: RoomExportMessage,
    indonesian: Boolean
): String {
    val head = StringBuilder()
    head.append(if (indonesian) "[Impor] " else "[Imported] ")
        .append(message.from)
    if (message.createdAt.isNotBlank()) {
        head.append(" · ")
            .append(message.createdAt.take(16).replace('T', ' '))
    }
    val out = StringBuilder(head)
    if (message.body.isNotBlank()) {
        out.append("\n").append(message.body.trim())
    }
    if (message.mediaName.isNotEmpty()) {
        out.append("\n📎 ").append(message.mediaName).append(
            if (indonesian) {
                " (lampiran tidak ikut terimpor)"
            } else {
                " (attachment not imported)"
            }
        )
    }
    return out.toString()
}

/**
 * Deterministic client_id for an imported message, so
 * importing the same file twice dedupes on the server
 * (roomchat_post client_id) instead of doubling the room.
 */
fun importClientId(slug: String, message: RoomExportMessage): String {
    val seed = slug + "\n" + message.id + "\n" + message.from +
        "\n" + message.createdAt + "\n" + message.body +
        "\n" + message.mediaName + "\n" + message.replyTo
    return "import-" + sha256Hex(seed.toByteArray(Charsets.UTF_8))
        .take(32)
}

/**
 * Mime to hand an external viewer. A generic-file PNG often
 * carries application/octet-stream, which no gallery app
 * claims; the extension names the real type.
 */
fun effectiveMediaMime(mime: String, name: String): String {
    val m = mime.trim().lowercase(Locale.US)
    if (m.isNotEmpty() && m != "application/octet-stream") return m
    return when (
        name.substringAfterLast('.', "").lowercase(Locale.US)
    ) {
        "png" -> "image/png"
        "jpg", "jpeg" -> "image/jpeg"
        "webp" -> "image/webp"
        "gif" -> "image/gif"
        "bmp" -> "image/bmp"
        "mp4" -> "video/mp4"
        "webm" -> "video/webm"
        "mov" -> "video/quicktime"
        "txt", "md", "log" -> "text/plain"
        "csv" -> "text/csv"
        "json" -> "application/json"
        "pdf" -> "application/pdf"
        else -> "application/octet-stream"
    }
}
