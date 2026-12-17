//! Route state machine (pure, unit-tested).
//!
//! The route is global for the whole app, never per account. The core
//! safety rule: while a VPN/manual route is desired but not yet verified
//! (tunnel up + public IP proven changed), account traffic stays blocked.
//! `Connected` is only reachable through `Verified`.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "kind")]
pub enum RoutePref {
    Direct,
    Vpn,
    Manual {
        proxy_type: String, // "socks5" | "http"
        host: String,
        port: u16,
        username: String,
    },
}

impl Default for RoutePref {
    fn default() -> Self {
        RoutePref::Direct
    }
}

impl RoutePref {
    pub fn is_direct(&self) -> bool {
        matches!(self, RoutePref::Direct)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    /// Direct route, account webviews may load.
    Off,
    /// Switching routes; account traffic is blocked.
    Connecting,
    /// VPN/manual route verified; account webviews may load through it.
    Connected,
    /// Route failed; account traffic stays blocked (fail-closed).
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Event {
    /// User asked for a non-direct route (or startup restoring one).
    BeginConnect,
    /// Tunnel/proxy up and public IP proven different from the direct IP.
    Verified,
    /// Connect or probe failed, or the tunnel died mid-session.
    Failed,
    /// User asked to go back to direct.
    BeginDirect,
    /// Direct route is in place.
    DirectReady,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RouteMachine {
    pub phase: Phase,
}

impl Default for RouteMachine {
    fn default() -> Self {
        RouteMachine { phase: Phase::Off }
    }
}

impl RouteMachine {
    /// Account webviews may exist and load only in Off/Connected.
    pub fn traffic_allowed(&self) -> bool {
        matches!(self.phase, Phase::Off | Phase::Connected)
    }

    pub fn apply(&mut self, event: Event) -> Phase {
        self.phase = match (self.phase, event) {
            (_, Event::BeginConnect) => Phase::Connecting,
            (Phase::Connecting, Event::Verified) => Phase::Connected,
            // A verified event outside Connecting is a stale async result;
            // never let it unblock traffic.
            (phase, Event::Verified) => phase,
            (_, Event::Failed) => Phase::Failed,
            (_, Event::BeginDirect) => Phase::Connecting,
            (Phase::Connecting, Event::DirectReady) => Phase::Off,
            (phase, Event::DirectReady) => phase,
        };
        self.phase
    }
}

/// Decide whether a probed IP proves the route changed.
/// `direct_ip` may be unknown (probe failed); then a successful route
/// probe alone is accepted, because the tunnel health check already
/// proved traffic flows through the tunnel.
pub fn ip_proves_route_change(direct_ip: Option<&str>, route_ip: &str) -> bool {
    match direct_ip {
        Some(direct) => direct != route_ip,
        None => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn happy_path_vpn_on_and_off() {
        let mut m = RouteMachine::default();
        assert!(m.traffic_allowed());
        assert_eq!(m.apply(Event::BeginConnect), Phase::Connecting);
        assert!(!m.traffic_allowed());
        assert_eq!(m.apply(Event::Verified), Phase::Connected);
        assert!(m.traffic_allowed());
        assert_eq!(m.apply(Event::BeginDirect), Phase::Connecting);
        assert!(!m.traffic_allowed());
        assert_eq!(m.apply(Event::DirectReady), Phase::Off);
        assert!(m.traffic_allowed());
    }

    #[test]
    fn failure_is_fail_closed() {
        let mut m = RouteMachine::default();
        m.apply(Event::BeginConnect);
        assert_eq!(m.apply(Event::Failed), Phase::Failed);
        assert!(!m.traffic_allowed());
        // Retry from Failed goes through Connecting again.
        assert_eq!(m.apply(Event::BeginConnect), Phase::Connecting);
        assert_eq!(m.apply(Event::Verified), Phase::Connected);
        // Tunnel dies mid-session: blocked again.
        assert_eq!(m.apply(Event::Failed), Phase::Failed);
        assert!(!m.traffic_allowed());
    }

    #[test]
    fn stale_verified_never_unblocks() {
        let mut m = RouteMachine::default();
        m.apply(Event::BeginConnect);
        m.apply(Event::Failed);
        // Late success from the cancelled attempt must not unblock.
        assert_eq!(m.apply(Event::Verified), Phase::Failed);
        assert!(!m.traffic_allowed());
    }

    #[test]
    fn ip_change_proof() {
        assert!(ip_proves_route_change(Some("1.2.3.4"), "5.6.7.8"));
        assert!(!ip_proves_route_change(Some("1.2.3.4"), "1.2.3.4"));
        assert!(ip_proves_route_change(None, "5.6.7.8"));
    }
}
