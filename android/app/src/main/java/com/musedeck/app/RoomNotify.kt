package com.musedeck.app

import java.util.Locale
import org.json.JSONObject

/**
 * Pure room-message notification logic (no Android views): modes,
 * mention detection, the new-message decision, burst text, and
 * per-room state shape. Kept separate from the engine/activity so
 * it is unit-testable on the JVM.
 *
 * Invariants (Discord-like, but honest about a polling client):
 * - History is never notified: an uninitialized room only sets its
 *   cursor (baseline), and messages at or below the cursor are
 *   always ignored, so re-checks and restarts cannot re-notify.
 * - Your own messages never notify and never count as unread
 *   (imports re-post as you, so they stay silent too).
 * - Muted / mention-only rooms still advance the cursor and count
 *   unread; only the alert is filtered.
 */

/** Effective alert mode for a room. */
enum class RoomNotifyMode { ALL, MENTIONS, MUTED }

/** Per-room choice; INHERIT follows the global mode. */
enum class RoomNotifyOverride { INHERIT, ALL, MENTIONS, MUTED }

/** Room alert tone; the global sound toggle still wins over all. */
enum class RoomNotifyTone { PREMIUM, DEFAULT, SILENT }

/** Burst cooldown: updates inside this window stay silent. */
const val ROOM_NOTIFY_COOLDOWN_MS = 60_000L

/** Stored unread is capped; the badge shows 99+ long before this. */
const val ROOM_NOTIFY_UNREAD_CAP = 999

fun parseRoomNotifyMode(raw: String?): RoomNotifyMode =
    RoomNotifyMode.entries.firstOrNull { it.name == raw }
        ?: RoomNotifyMode.ALL

fun parseRoomNotifyOverride(raw: String?): RoomNotifyOverride =
    RoomNotifyOverride.entries.firstOrNull { it.name == raw }
        ?: RoomNotifyOverride.INHERIT

fun parseRoomNotifyTone(raw: String?): RoomNotifyTone =
    RoomNotifyTone.entries.firstOrNull { it.name == raw }
        ?: RoomNotifyTone.PREMIUM

fun effectiveRoomNotifyMode(
    global: RoomNotifyMode,
    override: RoomNotifyOverride
): RoomNotifyMode = when (override) {
    RoomNotifyOverride.INHERIT -> global
    RoomNotifyOverride.ALL -> RoomNotifyMode.ALL
    RoomNotifyOverride.MENTIONS -> RoomNotifyMode.MENTIONS
    RoomNotifyOverride.MUTED -> RoomNotifyMode.MUTED
}

/**
 * Per-room notification state, persisted as JSON in the roomchat
 * prefs (no secrets: slug, cursor, counts, mode only).
 */
data class RoomNotifyState(
    var initialized: Boolean = false,
    var cursor: Long = 0L,
    var unread: Int = 0,
    var override: RoomNotifyOverride = RoomNotifyOverride.INHERIT,
    var lastNotifyMs: Long = 0L,
    var lastNotifiedId: Long = 0L
)

fun roomNotifyStatesToJson(
    states: Map<String, RoomNotifyState>
): String {
    val root = JSONObject()
    for ((slug, state) in states) {
        if (slug.isBlank()) continue
        root.put(
            slug,
            JSONObject()
                .put("initialized", state.initialized)
                .put("cursor", state.cursor)
                .put("unread", state.unread)
                .put("override", state.override.name)
                .put("lastNotifyMs", state.lastNotifyMs)
                .put("lastNotifiedId", state.lastNotifiedId)
        )
    }
    return root.toString()
}

/** Tolerant decode: broken entries are skipped, never fatal. */
fun roomNotifyStatesFromJson(
    raw: String?
): MutableMap<String, RoomNotifyState> {
    val out = mutableMapOf<String, RoomNotifyState>()
    if (raw.isNullOrBlank()) return out
    val root = try {
        JSONObject(raw)
    } catch (_: Exception) {
        return out
    }
    val keys = root.keys()
    while (keys.hasNext()) {
        val slug = keys.next()
        if (slug.isBlank()) continue
        val obj = root.optJSONObject(slug) ?: continue
        out[slug] = RoomNotifyState(
            initialized = obj.optBoolean("initialized", false),
            cursor = obj.optLong("cursor", 0L).coerceAtLeast(0L),
            unread = obj.optInt("unread", 0)
                .coerceIn(0, ROOM_NOTIFY_UNREAD_CAP),
            override = parseRoomNotifyOverride(
                obj.optString("override")
            ),
            lastNotifyMs = obj.optLong("lastNotifyMs", 0L)
                .coerceAtLeast(0L),
            lastNotifiedId = obj.optLong("lastNotifiedId", 0L)
                .coerceAtLeast(0L)
        )
    }
    return out
}

/** One room message as the notification decision needs it. */
data class RoomNotifyMessage(
    val id: Long,
    val from: String,
    val body: String,
    val replyToFrom: String = "",
    val mediaName: String = ""
)

/** Parse one roomchat_check row; null when it cannot be trusted. */
fun roomNotifyMessageFromJson(obj: JSONObject?): RoomNotifyMessage? {
    if (obj == null) return null
    val id = obj.optLong("id", 0L)
    if (id <= 0L) return null
    val from = optStringAny(obj, "from", "name", "sender")
    if (from.isEmpty()) return null
    val media = parseMediaMeta(obj.optJSONObject("media"))
    return RoomNotifyMessage(
        id = id,
        from = from,
        body = obj.optString("body"),
        replyToFrom = obj.optString("reply_to_from").trim(),
        mediaName = media?.name.orEmpty()
    )
}

fun isOwnRoomMessage(from: String, myName: String): Boolean =
    // Exact match: member names are case-sensitive on the
    // server (unique (room_id, name)), so "dre" posting is a
    // different member from me "Dre", never my own message.
    myName.isNotBlank() && from.trim() == myName.trim()

/**
 * True when [body] @mentions me (@myName, @all, or @everyone with
 * real word boundaries, so "mail@all.example" and "@alpha-beta"
 * do not count for alpha), or the message quote-replies to me.
 */
fun roomMessageMentionsMe(
    body: String,
    replyToFrom: String,
    myName: String
): Boolean {
    if (myName.isNotBlank() &&
        replyToFrom.trim() == myName.trim()
    ) {
        return true
    }
    val names = mutableListOf("all", "everyone", "here")
    if (myName.isNotBlank()) names.add(myName.trim())
    for (name in names) {
        val pattern = Regex(
            "(?<![A-Za-z0-9_.-])@" + Regex.escape(name) +
                "(?![A-Za-z0-9_.-])",
            RegexOption.IGNORE_CASE
        )
        if (pattern.containsMatchIn(body)) return true
    }
    return false
}

/** Result of one check for one room. */
data class RoomNotifyDecision(
    val newCursor: Long,
    val unreadDelta: Int,
    /** Messages that should alert under the effective mode. */
    val notifyMessages: List<RoomNotifyMessage>,
    /** New messages from other people (own messages excluded). */
    val othersCount: Int
)

/**
 * Decide what a batch of fetched messages means. Messages at or
 * below the cursor and duplicate ids are dropped (dedupe), own
 * messages advance the cursor silently, and an uninitialized room
 * only baselines — history, join, and first start never notify.
 */
fun decideRoomNotifications(
    state: RoomNotifyState,
    messages: List<RoomNotifyMessage>,
    myName: String,
    mode: RoomNotifyMode
): RoomNotifyDecision {
    val fresh = messages
        .filter { it.id > state.cursor }
        .distinctBy { it.id }
        .sortedBy { it.id }
    val newCursor = maxOf(
        state.cursor,
        fresh.maxOfOrNull { it.id } ?: state.cursor
    )
    if (!state.initialized) {
        return RoomNotifyDecision(newCursor, 0, emptyList(), 0)
    }
    val others = fresh.filter { !isOwnRoomMessage(it.from, myName) }
    val notify = when (mode) {
        RoomNotifyMode.ALL -> others
        RoomNotifyMode.MENTIONS -> others.filter {
            roomMessageMentionsMe(it.body, it.replyToFrom, myName)
        }
        RoomNotifyMode.MUTED -> emptyList()
    }
    return RoomNotifyDecision(
        newCursor = newCursor,
        unreadDelta = others.size,
        notifyMessages = notify,
        othersCount = others.size
    )
}

/**
 * Sender-controlled text made safe for the OS shade: invite
 * links, URLs, token-shaped blobs, control and bidi-override
 * characters never reach it (same rules as the desktop
 * safeNotificationSnippet).
 */
fun roomNotifySafeText(raw: String): String = raw
    .replace(Regex("musedeck://\\S+", RegexOption.IGNORE_CASE), "…")
    .replace(Regex("https?://\\S+", RegexOption.IGNORE_CASE), "…")
    .replace(
        Regex("\\b(?:sb_(?:publishable|secret)_|eyJ)[A-Za-z0-9._-]{8,}"),
        "…"
    )
    .replace(
        Regex(
            "\\b(token|key|password|secret)\\s*[:=]\\s*\\S+",
            RegexOption.IGNORE_CASE
        ),
        "$1=…"
    )
    .replace(Regex("\\b[A-Za-z0-9_-]{28,}\\b"), "…")
    .replace(
        Regex("[\\u0000-\\u001F\\u007F-\\u009F\\u202A-\\u202E\\u2066-\\u2069]"),
        " "
    )
    .replace(Regex("\\s+"), " ")
    .trim()

/** One-line excerpt for the notification body. */
fun roomNotifySnippet(
    message: RoomNotifyMessage,
    indonesian: Boolean,
    max: Int = 140
): String {
    val flat = roomNotifySafeText(message.body)
    // A file name is sender-controlled too: same redaction.
    val media = roomNotifySafeText(message.mediaName)
    val text = when {
        flat.isNotEmpty() && media.isNotEmpty() ->
            "$flat 📎 $media"
        flat.isNotEmpty() -> flat
        media.isNotEmpty() -> "📎 $media"
        indonesian -> "(pesan kosong)"
        else -> "(empty message)"
    }
    return if (text.length <= max) {
        text
    } else {
        text.take(max).trimEnd() + "…"
    }
}

/** Notification title: sender + room, or room + burst count. */
fun roomNotifyTitle(
    roomTitle: String,
    messages: List<RoomNotifyMessage>,
    indonesian: Boolean
): String {
    // Blank title stays generic — never fall back to the room
    // slug, which is a secret that must not reach the shade.
    val room = roomNotifySafeText(roomTitle).ifBlank { "Room" }
    return when {
        messages.size == 1 ->
            "${roomNotifySafeText(messages.first().from)} · $room"
        indonesian -> "$room · ${messages.size} pesan baru"
        else -> "$room · ${messages.size} new messages"
    }
}

/**
 * Notification body lines ("Sender: snippet"), latest last. A
 * burst keeps the newest [maxLines] and says how many came
 * before instead of flooding the panel.
 */
fun roomNotifyBodyLines(
    messages: List<RoomNotifyMessage>,
    indonesian: Boolean,
    maxLines: Int = 5
): List<String> {
    if (messages.isEmpty()) return emptyList()
    val shown = messages.takeLast(maxLines.coerceAtLeast(1))
    val lines = mutableListOf<String>()
    val hidden = messages.size - shown.size
    if (hidden > 0) {
        lines.add(
            if (indonesian) {
                "+$hidden pesan sebelumnya"
            } else {
                "+$hidden earlier messages"
            }
        )
    }
    for (message in shown) {
        lines.add(
            "${roomNotifySafeText(message.from)}: " +
                roomNotifySnippet(message, indonesian)
        )
    }
    return lines
}

/**
 * True when a new alert may make sound. Inside the cooldown the
 * existing notification is updated silently (burst merge); a
 * clock that moved backwards never mutes alerts forever.
 */
fun roomNotifyAlertDue(
    lastNotifyMs: Long,
    nowMs: Long,
    cooldownMs: Long = ROOM_NOTIFY_COOLDOWN_MS
): Boolean =
    lastNotifyMs <= 0L || nowMs < lastNotifyMs ||
        nowMs - lastNotifyMs >= cooldownMs

fun addRoomUnread(current: Int, delta: Int): Int =
    (current.coerceAtLeast(0) + delta.coerceAtLeast(0))
        .coerceAtMost(ROOM_NOTIFY_UNREAD_CAP)

/** Badge text for a room card / notification number. */
fun roomNotifyBadgeText(unread: Int): String = when {
    unread <= 0 -> ""
    unread > 99 -> "99+"
    else -> String.format(Locale.US, "%d", unread)
}

/**
 * Stable per-room notification id. Two rooms sharing a bucket
 * would overwrite each other's alert; with a handful of rooms
 * per phone and 1024 buckets that stays a named, bounded risk
 * (the group summary still shows the total unread).
 */
fun roomNotificationId(slug: String): Int =
    5000 + (slug.hashCode() and 0x3FF)
