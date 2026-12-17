//! Public-IP probing, direct or through a proxy.
//!
//! Probing never touches muse.ai; it asks small public echo services.
//! A probe through the tunnel SOCKS5 is how the app proves the IP really
//! changed before it lets account traffic flow.

use std::net::IpAddr;
use std::time::Duration;

const ENDPOINTS: &[&str] = &[
    "https://api.ipify.org",
    "https://api64.ipify.org",
    "https://icanhazip.com",
];

/// `proxy_url`: `socks5://127.0.0.1:port`, `http://host:port`, or None for direct.
pub fn probe_public_ip(proxy_url: Option<&str>) -> Result<String, String> {
    let mut builder = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(6))
        .timeout_read(Duration::from_secs(8))
        .user_agent("MuseDeck/0.1 (+https://github.com/moccalatte/muse-deck)");
    if let Some(url) = proxy_url {
        let proxy = ureq::Proxy::new(url).map_err(|e| format!("Proxy address is not valid: {e}"))?;
        builder = builder.proxy(proxy);
    }
    let agent = builder.build();
    let mut last_error = String::new();
    for endpoint in ENDPOINTS {
        match agent.get(endpoint).call() {
            Ok(response) => match response.into_string() {
                Ok(body) => {
                    let ip = body.trim().to_string();
                    if ip.parse::<IpAddr>().is_ok() {
                        return Ok(ip);
                    }
                    last_error = format!("{endpoint} returned something that is not an IP address.");
                }
                Err(e) => last_error = e.to_string(),
            },
            Err(e) => last_error = e.to_string(),
        }
    }
    Err(format!("Could not check the public IP ({last_error})."))
}

#[cfg(test)]
mod tests {
    #[test]
    fn endpoints_are_https() {
        assert!(super::ENDPOINTS.iter().all(|e| e.starts_with("https://")));
    }
}
