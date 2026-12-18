package com.musedeck.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class VpnStateTest {
    @Test
    fun `alur normal direct connecting connected direct`() {
        var s = VpnState()
        assertEquals(VpnStatus.DIRECT, s.status)
        assertFalse(s.blocked)

        s = transition(s, VpnEvent.ConnectStart("p1", "Australia", "1.2.3.4"))
        assertEquals(VpnStatus.CONNECTING, s.status)
        assertTrue("menyambung harus fail-closed", s.blocked)

        s = transition(s, VpnEvent.ConnectOk("5.6.7.8"))
        assertEquals(VpnStatus.CONNECTED, s.status)
        assertFalse(s.blocked)
        assertEquals("5.6.7.8", s.ipNow)

        s = transition(s, VpnEvent.GoDirect("1.2.3.4"))
        assertEquals(VpnStatus.DIRECT, s.status)
        assertFalse(s.blocked)
        assertFalse(s.vpnDesired)
    }

    @Test
    fun `gagal saat menyambung tetap terblokir`() {
        var s = transition(VpnState(), VpnEvent.ConnectStart("p1", "Australia", "1.2.3.4"))
        s = transition(s, VpnEvent.ConnectFail("UDP diblokir"))
        assertEquals(VpnStatus.FAILED, s.status)
        assertTrue("gagal harus fail-closed, bukan bocor direct", s.blocked)
        assertTrue(s.vpnDesired)
        assertEquals("UDP diblokir", s.message)
    }

    @Test
    fun `tunnel putus saat terhubung jadi gagal terblokir`() {
        var s = transition(VpnState(), VpnEvent.ConnectStart("p1", "Australia", "1.2.3.4"))
        s = transition(s, VpnEvent.ConnectOk("5.6.7.8"))
        s = transition(s, VpnEvent.ConnectFail("Tunnel putus"))
        assertEquals(VpnStatus.FAILED, s.status)
        assertTrue(s.blocked)
    }

    @Test
    fun `ConnectOk basi di luar connecting diabaikan`() {
        val s = transition(VpnState(), VpnEvent.ConnectOk("5.6.7.8"))
        assertEquals(VpnStatus.DIRECT, s.status)
    }

    @Test
    fun `generation naik supaya hasil async lama bisa diabaikan`() {
        var s = VpnState()
        s = transition(s, VpnEvent.ConnectStart("p1", "A", null))
        val gen1 = s.generation
        s = transition(s, VpnEvent.GoDirect(null))
        assertFalse(isCurrent(s, gen1))
        s = transition(s, VpnEvent.ConnectStart("p2", "B", null))
        assertTrue(isCurrent(s, s.generation))
        assertFalse(isCurrent(s, gen1))
    }

    @Test
    fun `coba lagi dari failed masuk connecting terblokir`() {
        var s = transition(VpnState(), VpnEvent.ConnectStart("p1", "A", "1.1.1.1"))
        s = transition(s, VpnEvent.ConnectFail("gagal"))
        s = transition(s, VpnEvent.ConnectStart("p1", "A", "1.1.1.1"))
        assertEquals(VpnStatus.CONNECTING, s.status)
        assertTrue(s.blocked)
    }
}
