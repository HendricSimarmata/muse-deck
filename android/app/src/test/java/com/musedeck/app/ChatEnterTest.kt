package com.musedeck.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatEnterTest {
    @Test
    fun normalizeModeDefaultsToDoubleEnter() {
        assertEquals(CHAT_ENTER_MODE_DOUBLE_ENTER, normalizeChatEnterMode(null))
        assertEquals(CHAT_ENTER_MODE_DOUBLE_ENTER, normalizeChatEnterMode(""))
        assertEquals(CHAT_ENTER_MODE_DOUBLE_ENTER, normalizeChatEnterMode("bogus"))
        assertEquals(CHAT_ENTER_MODE_DOUBLE_ENTER, normalizeChatEnterMode("double_enter"))
        assertEquals(CHAT_ENTER_MODE_CTRL_ENTER, normalizeChatEnterMode("ctrl_enter"))
        assertEquals(CHAT_ENTER_MODE_DEFAULT, normalizeChatEnterMode("default"))
    }

    @Test
    fun hostGuardExcludesLoopbackByDefault() {
        val prod = chatEnterInitScript(modeSeed = CHAT_ENTER_MODE_DOUBLE_ENTER)
        assertTrue(prod.contains("host === 'muse.ai' || host.endsWith('.muse.ai')"))
        assertFalse(prod.contains("127.0.0.1"))
        val prodUpdate = chatEnterUpdateScript(mode = CHAT_ENTER_MODE_DEFAULT)
        assertFalse(prodUpdate.contains("127.0.0.1"))

        val smoke = chatEnterInitScript(
            modeSeed = CHAT_ENTER_MODE_DOUBLE_ENTER,
            allowLoopback = true
        )
        assertTrue(smoke.contains("127.0.0.1"))
        val smokeUpdate = chatEnterUpdateScript(
            mode = CHAT_ENTER_MODE_CTRL_ENTER,
            allowLoopback = true
        )
        assertTrue(smokeUpdate.contains("127.0.0.1"))
    }

    @Test
    fun scriptSupportsAllModesAndImeHandlers() {
        val script = chatEnterInitScript(modeSeed = CHAT_ENTER_MODE_DOUBLE_ENTER)
        assertTrue(script.contains("var seed = 'double_enter';"))
        assertTrue(script.contains("var DOUBLE_MS = $CHAT_ENTER_DOUBLE_WINDOW_MS;"))
        assertTrue(script.contains("mode === 'default'"))
        assertTrue(script.contains("mode === 'double_enter'"))
        assertTrue(script.contains("beforeinput"))
        assertTrue(script.contains("insertLineBreak"))
        assertTrue(script.contains("insertParagraph"))
        assertTrue(script.contains("keyCode === 229"))
        assertTrue(script.contains("enterkeyhint"))
        assertTrue(script.contains("aria-activedescendant"))
        assertTrue(script.contains("removeNewlines"))
        assertTrue(script.contains("triggerSend"))
        // Real JS end-of-string regex anchors, never literal \u0024.
        assertTrue(script.contains("/^(send|kirim)$/i"))
        assertFalse(script.contains("\\u0024"))
    }

    @Test
    fun seedAndUpdateReflectChosenMode() {
        val ctrl = chatEnterInitScript(modeSeed = CHAT_ENTER_MODE_CTRL_ENTER)
        assertTrue(ctrl.contains("var seed = 'ctrl_enter';"))
        val def = chatEnterInitScript(modeSeed = CHAT_ENTER_MODE_DEFAULT)
        assertTrue(def.contains("var seed = 'default';"))

        val updCtrl = chatEnterUpdateScript(mode = CHAT_ENTER_MODE_CTRL_ENTER)
        assertTrue(updCtrl.contains("'__museDeckChatEnterMode', 'ctrl_enter'"))
        assertTrue(updCtrl.contains("__museDeckChatEnterMode = 'ctrl_enter'"))
        assertTrue(updCtrl.contains("__museDeckChatEnterSyncHint"))

        val updDef = chatEnterUpdateScript(mode = CHAT_ENTER_MODE_DEFAULT)
        assertTrue(updDef.contains("'__museDeckChatEnterMode', 'default'"))
        assertTrue(updDef.contains("__museDeckChatEnterMode = 'default'"))
    }
}
