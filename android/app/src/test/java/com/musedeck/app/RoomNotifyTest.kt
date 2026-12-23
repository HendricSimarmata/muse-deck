package com.musedeck.app

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RoomNotifyTest {

    private fun msg(
        id: Long,
        from: String = "alpha",
        body: String = "halo",
        replyToFrom: String = "",
        mediaName: String = ""
    ) = RoomNotifyMessage(id, from, body, replyToFrom, mediaName)

    private fun readyState(cursor: Long = 10L) = RoomNotifyState(
        initialized = true, cursor = cursor
    )

    @Test
    fun modeParsingDefaultsAndEffectiveOverride() {
        assertEquals(
            RoomNotifyMode.ALL, parseRoomNotifyMode(null)
        )
        assertEquals(
            RoomNotifyMode.ALL, parseRoomNotifyMode("bogus")
        )
        assertEquals(
            RoomNotifyMode.MENTIONS,
            parseRoomNotifyMode("MENTIONS")
        )
        assertEquals(
            RoomNotifyOverride.INHERIT,
            parseRoomNotifyOverride(null)
        )
        assertEquals(
            RoomNotifyTone.PREMIUM, parseRoomNotifyTone("x")
        )
        assertEquals(
            RoomNotifyMode.MUTED,
            effectiveRoomNotifyMode(
                RoomNotifyMode.MUTED, RoomNotifyOverride.INHERIT
            )
        )
        // Per-room ALL beats a global mute (Discord parity,
        // documented in the Android UI; desktop is stricter).
        assertEquals(
            RoomNotifyMode.ALL,
            effectiveRoomNotifyMode(
                RoomNotifyMode.MUTED, RoomNotifyOverride.ALL
            )
        )
        assertEquals(
            RoomNotifyMode.MUTED,
            effectiveRoomNotifyMode(
                RoomNotifyMode.ALL, RoomNotifyOverride.MUTED
            )
        )
    }

    @Test
    fun historyBaselineNeverNotifies() {
        val state = RoomNotifyState(initialized = false, cursor = 0)
        val decision = decideRoomNotifications(
            state,
            listOf(msg(1), msg(2, body = "@dre penting")),
            myName = "dre",
            mode = RoomNotifyMode.ALL
        )
        assertEquals(2L, decision.newCursor)
        assertEquals(0, decision.unreadDelta)
        assertTrue(decision.notifyMessages.isEmpty())
    }

    @Test
    fun ownMessagesNeverNotifyOrCountUnread() {
        val decision = decideRoomNotifications(
            readyState(),
            listOf(
                msg(11, from = "Dre", body = "@all impor lama"),
                msg(12, from = "alpha", body = "siap")
            ),
            myName = "Dre",
            mode = RoomNotifyMode.ALL
        )
        assertEquals(12L, decision.newCursor)
        assertEquals(1, decision.unreadDelta)
        assertEquals(listOf(12L), decision.notifyMessages.map { it.id })
    }

    @Test
    fun ownNameMatchIsCaseExact() {
        // Member names are case-sensitive on the server: "dre"
        // is a different member from me "Dre", so their message
        // must notify, and a reply to "dre" is not to me.
        val decision = decideRoomNotifications(
            readyState(),
            listOf(
                msg(11, from = "dre", body = "dari member lain"),
                msg(12, from = "Dre", body = "dari saya")
            ),
            myName = "Dre",
            mode = RoomNotifyMode.ALL
        )
        assertEquals(listOf(11L), decision.notifyMessages.map { it.id })
        assertFalse(roomMessageMentionsMe("", "dre", "Dre"))
        assertTrue(roomMessageMentionsMe("", "Dre", "Dre"))
        assertTrue(roomMessageMentionsMe("@here hai", "", "Dre"))
    }

    @Test
    fun dedupeCursorAndOutOfOrder() {
        val decision = decideRoomNotifications(
            readyState(cursor = 10),
            listOf(msg(12), msg(10), msg(11), msg(12), msg(9)),
            myName = "dre",
            mode = RoomNotifyMode.ALL
        )
        assertEquals(12L, decision.newCursor)
        assertEquals(
            listOf(11L, 12L), decision.notifyMessages.map { it.id }
        )
        assertEquals(2, decision.unreadDelta)
    }

    @Test
    fun mentionModeFiltersButStillCountsUnread() {
        val decision = decideRoomNotifications(
            readyState(),
            listOf(
                msg(11, body = "ngobrol biasa"),
                msg(12, body = "@dre lihat ini"),
                msg(13, body = "@all rapat"),
                msg(14, body = "balas", replyToFrom = "dre")
            ),
            myName = "dre",
            mode = RoomNotifyMode.MENTIONS
        )
        assertEquals(4, decision.unreadDelta)
        assertEquals(
            listOf(12L, 13L, 14L),
            decision.notifyMessages.map { it.id }
        )
    }

    @Test
    fun mutedModeCountsUnreadWithoutAlert() {
        val decision = decideRoomNotifications(
            readyState(),
            listOf(msg(11, body = "@dre"), msg(12)),
            myName = "dre",
            mode = RoomNotifyMode.MUTED
        )
        assertEquals(2, decision.unreadDelta)
        assertTrue(decision.notifyMessages.isEmpty())
        assertEquals(12L, decision.newCursor)
    }

    @Test
    fun mentionBoundariesAreHonest() {
        assertTrue(roomMessageMentionsMe("@dre: hai", "", "dre"))
        assertTrue(roomMessageMentionsMe("hai @DRE!", "", "dre"))
        assertTrue(roomMessageMentionsMe("@everyone hai", "", "dre"))
        assertFalse(
            roomMessageMentionsMe("mail@all.example", "", "dre")
        )
        assertFalse(
            roomMessageMentionsMe("@alpha-beta hai", "", "alpha")
        )
        assertTrue(
            roomMessageMentionsMe("@alpha-beta hai", "", "alpha-beta")
        )
        assertFalse(roomMessageMentionsMe("@dread hai", "", "dre"))
        assertFalse(roomMessageMentionsMe("dre hai", "", "dre"))
        assertTrue(roomMessageMentionsMe("", "dre", "dre"))
        assertFalse(roomMessageMentionsMe("", "alpha", "dre"))
    }

    @Test
    fun snippetTitleAndBurstLines() {
        assertEquals(
            "📎 foto.png",
            roomNotifySnippet(
                msg(1, body = "", mediaName = "foto.png"), true
            )
        )
        assertEquals(
            "(pesan kosong)",
            roomNotifySnippet(msg(1, body = "  "), true)
        )
        assertEquals(
            "(empty message)",
            roomNotifySnippet(msg(1, body = ""), false)
        )
        val long = roomNotifySnippet(
            msg(1, body = "a".repeat(300)), false
        )
        assertTrue(long.length <= 141 && long.endsWith("…"))
        assertEquals(
            "alpha · Tim",
            roomNotifyTitle("Tim", listOf(msg(1)), true)
        )
        assertEquals(
            "Tim · 3 pesan baru",
            roomNotifyTitle(
                "Tim", listOf(msg(1), msg(2), msg(3)), true
            )
        )
        // Invite links / tokens / bidi tricks never reach the
        // shade, in the body, the file name, or the title.
        val leaked = roomNotifySnippet(
            msg(
                1,
                body = "cek musedeck://room?room=secret" +
                    "&token=abc123 ya"
            ),
            true
        )
        assertFalse(leaked.contains("secret"))
        assertFalse(leaked.contains("abc123"))
        val evilName = roomNotifySnippet(
            msg(
                1, body = "",
                mediaName = "token=abc123456789.png"
            ),
            true
        )
        assertFalse(evilName.contains("abc123456789"))
        val evilTitle = roomNotifyTitle(
            "Tim\u202EEvil", listOf(msg(1, from = "al\u0007pha")),
            true
        )
        assertFalse(evilTitle.contains("\u202E"))
        assertFalse(evilTitle.contains("\u0007"))
        // Blank room title is generic, never the slug.
        assertEquals(
            "alpha · Room",
            roomNotifyTitle("", listOf(msg(1)), true)
        )
        val many = (1L..8L).map { msg(it, body = "pesan $it") }
        val lines = roomNotifyBodyLines(many, true)
        assertEquals(6, lines.size)
        assertEquals("+3 pesan sebelumnya", lines.first())
        assertEquals("alpha: pesan 8", lines.last())
    }

    @Test
    fun cooldownAndBadgeAndUnreadCap() {
        assertTrue(roomNotifyAlertDue(0, 1000))
        assertFalse(roomNotifyAlertDue(1000, 1000 + 59_999))
        assertTrue(roomNotifyAlertDue(1000, 1000 + 60_000))
        // Clock moved backwards: never muted forever.
        assertTrue(roomNotifyAlertDue(5000, 1000))
        assertEquals("", roomNotifyBadgeText(0))
        assertEquals("7", roomNotifyBadgeText(7))
        assertEquals("99+", roomNotifyBadgeText(100))
        assertEquals(
            ROOM_NOTIFY_UNREAD_CAP, addRoomUnread(990, 50)
        )
        // Negative delta never eats existing unread.
        assertEquals(5, addRoomUnread(5, -2))
    }

    @Test
    fun stateJsonRoundTripAndCorruptTolerance() {
        val states = mapOf(
            "tim-abc" to RoomNotifyState(
                initialized = true, cursor = 42, unread = 3,
                override = RoomNotifyOverride.MUTED,
                lastNotifyMs = 123, lastNotifiedId = 40
            )
        )
        val back = roomNotifyStatesFromJson(
            roomNotifyStatesToJson(states)
        )
        assertEquals(states["tim-abc"], back["tim-abc"])
        assertTrue(roomNotifyStatesFromJson(null).isEmpty())
        assertTrue(roomNotifyStatesFromJson("{rusak").isEmpty())
        val weird = roomNotifyStatesFromJson(
            """{"a":{"cursor":-5,"unread":99999,"override":"X"}}"""
        )
        assertEquals(0L, weird["a"]!!.cursor)
        assertEquals(
            ROOM_NOTIFY_UNREAD_CAP, weird["a"]!!.unread
        )
        assertEquals(
            RoomNotifyOverride.INHERIT, weird["a"]!!.override
        )
    }

    @Test
    fun messageJsonParsing() {
        val parsed = roomNotifyMessageFromJson(
            JSONObject(
                """{"id":7,"from":"alpha","body":"hai",""" +
                    """"reply_to_from":"dre",""" +
                    """"media":{"id":"m1","kind":"image",""" +
                    """"mime":"image/png","name":"a.png",""" +
                    """"size":10}}"""
            )
        )
        assertEquals(7L, parsed!!.id)
        assertEquals("a.png", parsed.mediaName)
        assertNull(
            roomNotifyMessageFromJson(JSONObject("""{"id":0}"""))
        )
        assertNull(roomNotifyMessageFromJson(null))
    }

    @Test
    fun notificationIdStableAndBounded() {
        assertEquals(
            roomNotificationId("tim-abc"),
            roomNotificationId("tim-abc")
        )
        for (slug in listOf("", "a", "room-123", "x".repeat(200))) {
            val id = roomNotificationId(slug)
            assertTrue(id in 5000..6023)
        }
    }
}
