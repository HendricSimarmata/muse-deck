# VPN providers

WireGuard configs use one standard format — an `[Interface]` section and a `[Peer]` section — so the same importer works for every provider that offers manual WireGuard downloads. Providers differ only in values (DNS, MTU, endpoint, port). **A `.conf` file contains your private key: treat it like a password, never share it or commit it to a repository.**

Verified against each provider's official help pages (December 2026):

| Provider | Manual WireGuard `.conf` | How to get it |
| --- | --- | --- |
| **Windscribe** | ✅ Paid plans | My Account → Config Generator → WireGuard → pick location, port **443** → Download Config. [Guide](https://windscribe.com/knowledge-base/articles/where-do-i-access-my-wireguard-configs) |
| **Surfshark** | ✅ | Account → VPN → Manual setup → WireGuard → generate key pair → Locations → download `.conf`. [Guide](https://support.surfshark.com/hc/en-us/articles/12672238950290-How-to-set-up-WireGuard-on-FRITZ-Box) |
| **NordVPN** | ✅ | Nord Account → NordVPN → Advanced Settings → Set up NordVPN manually → pick a server → WireGuard → Download config. [Guide](https://support.nordvpn.com/hc/en-us/articles/19617516982929-How-to-find-various-server-configuration-files-for-NordVPN) |
| **Mullvad** | ✅ | Log in → WireGuard configuration generator → download. [FAQ](https://mullvad.net/en/help/faq) |
| **Proton VPN** | ✅ Free works too (verified 18 Dec 2026) | account.protonvpn.com → Downloads → WireGuard configuration → Create → Download. Free: servers in 10 countries (NL, JP, RO, PL, NO, CH, SG, MX, CA, US), 1 device at a time, VPN Accelerator only (NetShield/Moderate NAT/Secure Core/port forwarding are paid). [Guide](https://protonvpn.com/support/wireguard-configurations) |
| **IVPN** | ✅ | Client Area → config generator → download zip, extract the `.conf`. [Guide](https://www.ivpn.net/setup/windows-10-wireguard) |
| **AirVPN** | ✅ | Config Generator → Generate → download/extract the `.conf`. [Guide](https://airvpn.org/ios/wireguard/appstore/) |
| **hide.me** | ✅ | Member Area → WireGuard → Generate keys → choose server → Download. [Guide](https://hide.me/en/help/fritzbox-wireguard-vpn-client-hide-me/) |
| **IPVanish** | ✅ | Account → WireGuard tab → choose location → Generate. [Guide](https://support.ipvanish.com/hc/en-us/articles/32069446435099-WireGuard-Linux-command-line-setup) |
| **PrivadoVPN** | ✅ Premium | Admin area → Dashboard → Manual Configuration → WireGuard → Download. [Guide](https://support.prvd.me/kb/article/1130-how-to-generate-a-wireguard-or-openvpn-configuration-file-for-manual-setups/) |
| **PureVPN** | ✅ | Member Area → Manual Configuration → download, then connect within 30 minutes (configs expire). [Guide](https://support.purevpn.com/mac-manual-/how-to-setup-wireguard-on-mac) |
| **VPN Unlimited** | ✅ | User Office → VPN Unlimited → Manage → Manual Configurations → WireGuard → Generate. [Guide](https://home.kpsl.co/help/manuals/wireguard/mac) |
| **Any other** | ✅ if it offers one | Download a standard WireGuard `.conf` from your provider and import it. |
| **ExpressVPN** | ❌ OpenVPN only | ExpressVPN offers no manual WireGuard configs; WireGuard exists only in its own apps. See below. |
| **Private Internet Access** | ❌ | PIA provides no standalone WireGuard config files. See below. |
| **HMA** | ⚠️ Unverified | We could not verify manual WireGuard downloads from HMA's official pages. If your account offers a `.conf`, import it as "Any other". |

## ExpressVPN / PIA / other OpenVPN-only providers

OpenVPN (`.ovpn`) is a different format and a different engine; Muse Deck does not import it yet — an OpenVPN engine is on the [roadmap](#roadmap). Until then, two honest options:

1. Run your provider's app with **split tunneling** set to route only Muse Deck, and leave Muse Deck itself on **Direct**. Your other apps keep their normal IP.
2. Use a provider from the ✅ list above for the built-in one-click VPN.
