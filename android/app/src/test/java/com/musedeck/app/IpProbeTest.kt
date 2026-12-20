package com.musedeck.app

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class IpProbeTest {
    @Test
    fun `literal ip sah dan rusak dibedakan`() {
        assertTrue(IpProbe.isValidIpLiteral("203.0.113.1"))
        assertTrue(IpProbe.isValidIpLiteral("2001:db8::1"))
        assertTrue(IpProbe.isValidIpLiteral("::ffff:203.0.113.1"))
        assertFalse(IpProbe.isValidIpLiteral("999.1.1.1"))
        assertFalse(IpProbe.isValidIpLiteral("01.2.3.4"))
        assertFalse(IpProbe.isValidIpLiteral("...."))
        assertFalse(IpProbe.isValidIpLiteral(":::"))
        assertFalse(IpProbe.isValidIpLiteral("1:2:3:4:5:6:7:8:9"))
        assertFalse(IpProbe.isValidIpLiteral("bukan-ip"))
    }
}
