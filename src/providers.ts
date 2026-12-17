/**
 * VPN provider guides. Every "wireguard" entry below was verified against
 * the provider's official help pages (December 2026): the provider lets a
 * user download a manual WireGuard `.conf` for third-party clients.
 * The WireGuard config format itself is a standard — one [Interface] and
 * one [Peer] section — so a single importer serves all of them.
 */

export type ProviderStatus = "wireguard" | "openvpn-only" | "unverified";

export interface Provider {
  id: string;
  name: string;
  status: ProviderStatus;
  /** Official guide URL (verified, never guessed). */
  guideUrl: string | null;
  steps: string[];
  note?: string;
}

export const PROVIDERS: Provider[] = [
  {
    id: "windscribe",
    name: "Windscribe",
    status: "wireguard",
    guideUrl: "https://windscribe.com/knowledge-base/articles/where-do-i-access-my-wireguard-configs",
    steps: [
      "Log in at windscribe.com and open My Account → Config Generator.",
      "Open the WireGuard tab and pick a location.",
      "Choose a port — 443 is the recommended default if you are unsure.",
      "Keep “Generate new keypair”, then press Download Config.",
      "Import the downloaded .conf file here.",
    ],
    note: "Config generation requires a paid Windscribe plan (Pro, or Build-a-Plan with that location).",
  },
  {
    id: "surfshark",
    name: "Surfshark",
    status: "wireguard",
    guideUrl: "https://support.surfshark.com/hc/en-us/articles/12672238950290-How-to-set-up-WireGuard-on-FRITZ-Box",
    steps: [
      "Log in to your Surfshark account and open VPN → Manual setup.",
      "Choose WireGuard, then “I don't have a key pair”.",
      "Name the key pair and generate it; save both keys somewhere safe.",
      "Open the Locations tab and download the .conf for your server.",
      "Import the downloaded .conf file here.",
    ],
    note: "Requires an active Surfshark subscription.",
  },
  {
    id: "nordvpn",
    name: "NordVPN",
    status: "wireguard",
    guideUrl: "https://support.nordvpn.com/hc/en-us/articles/19617516982929-How-to-find-various-server-configuration-files-for-NordVPN",
    steps: [
      "Log in to your Nord Account and open NordVPN.",
      "Scroll to Advanced Settings → Set up NordVPN manually.",
      "Pick a server (NordVPN recommends one with the Verified badge).",
      "Click Get setup configuration, choose WireGuard, then Download config.",
      "Import the downloaded .conf file here.",
    ],
    note: "Requires an active NordVPN subscription. Manual WireGuard is separate from NordLynx in Nord's own apps.",
  },
  {
    id: "mullvad",
    name: "Mullvad",
    status: "wireguard",
    guideUrl: "https://mullvad.net/en/help/faq",
    steps: [
      "Log in at mullvad.net with your account number.",
      "Open the WireGuard configuration generator in your account.",
      "Download the configuration file for your chosen server.",
      "Import the downloaded .conf file here.",
    ],
    note: "One Mullvad account covers up to 5 devices; each imported config counts as a device.",
  },
  {
    id: "proton",
    name: "Proton VPN",
    status: "wireguard",
    guideUrl: "https://protonvpn.com/support/wireguard-configurations",
    steps: [
      "Sign in at account.protonvpn.com and open Downloads → WireGuard configuration.",
      "Name the config, choose a platform and a server, then click Create.",
      "Click Download to save the .conf file.",
      "Import the downloaded .conf file here — keep the country in the profile name (e.g. “NL-FREE”) so Privacy isolation can follow it.",
    ],
    note: "Free works (verified against Proton's support pages, Dec 2026): free accounts can download WireGuard .conf files, with servers in 10 countries (NL, JP, RO, PL, NO, CH, SG, MX, CA, US) and 1 device connected at a time — disconnect the Proton app first. On Free the only VPN option offered is VPN Accelerator; NetShield, Moderate NAT, Secure Core and port forwarding need a paid plan. Proton does not document an expiry for these configs; if one stops working, download a fresh one.",
  },
  {
    id: "ivpn",
    name: "IVPN",
    status: "wireguard",
    guideUrl: "https://www.ivpn.net/setup/windows-10-wireguard",
    steps: [
      "Open the WireGuard config generator in the IVPN Client Area.",
      "Generate a key (or add your own), pick a server, port, and protocol.",
      "Download the zip archive and extract the .conf file.",
      "Import the extracted .conf file here.",
    ],
    note: "The generator is available for accounts created after November 2020; older accounts need to contact IVPN support.",
  },
  {
    id: "airvpn",
    name: "AirVPN",
    status: "wireguard",
    guideUrl: "https://airvpn.org/ios/wireguard/appstore/",
    steps: [
      "Log in at airvpn.org and enter the Config Generator.",
      "Choose WireGuard and your preferred server, then click Generate.",
      "Download and extract the files; keep the .conf file.",
      "Import the .conf file here.",
    ],
    note: "After renewing keys in your AirVPN account, download fresh .conf files.",
  },
  {
    id: "hideme",
    name: "hide.me",
    status: "wireguard",
    guideUrl: "https://hide.me/en/help/fritzbox-wireguard-vpn-client-hide-me/",
    steps: [
      "Log in to the hide.me Member Area and open the WireGuard section.",
      "Click Generate keys and choose a server location.",
      "Click Download WireGuard config file.",
      "Import the downloaded .conf file here.",
    ],
  },
  {
    id: "ipvanish",
    name: "IPVanish",
    status: "wireguard",
    guideUrl: "https://support.ipvanish.com/hc/en-us/articles/32069446435099-WireGuard-Linux-command-line-setup",
    steps: [
      "Log in to your IPVanish account.",
      "Open the WireGuard tab and choose a location.",
      "Click Generate — the configuration file downloads.",
      "Import the downloaded .conf file here.",
    ],
  },
  {
    id: "privado",
    name: "PrivadoVPN",
    status: "wireguard",
    guideUrl: "https://support.prvd.me/kb/article/1130-how-to-generate-a-wireguard-or-openvpn-configuration-file-for-manual-setups/",
    steps: [
      "Log in to the PrivadoVPN admin area and open the Dashboard.",
      "Scroll to Manual Configuration and select WireGuard.",
      "Pick a server and click Download configuration.",
      "Import the downloaded .conf file here.",
    ],
    note: "Premium only. Downloading more than 10 configs deactivates older ones.",
  },
  {
    id: "purevpn",
    name: "PureVPN",
    status: "wireguard",
    guideUrl: "https://support.purevpn.com/mac-manual-/how-to-setup-wireguard-on-mac",
    steps: [
      "Log in to the PureVPN Member Area and open Manual Configuration.",
      "Select a country/city and click Download.",
      "Choose the device you are configuring and save the configuration file.",
      "Import it here and connect within 30 minutes.",
    ],
    note: "PureVPN configs expire if not activated within 30 minutes of download — re-download a fresh one if needed.",
  },
  {
    id: "vpnunlimited",
    name: "VPN Unlimited",
    status: "wireguard",
    guideUrl: "https://home.kpsl.co/help/manuals/wireguard/mac",
    steps: [
      "Log in to the KeepSolid User Office and open VPN Unlimited → Manage.",
      "In Manual Configurations, pick or create a device.",
      "Select a server and choose WireGuard as the protocol.",
      "Click Generate — the config file downloads automatically.",
      "Import the downloaded .conf file here.",
    ],
    note: "Each manual configuration occupies one device slot.",
  },
  {
    id: "generic",
    name: "Any other WireGuard .conf",
    status: "wireguard",
    guideUrl: null,
    steps: [
      "Download a WireGuard .conf from your provider's manual-setup page.",
      "It should contain one [Interface] and one [Peer] section.",
      "Import the file here.",
    ],
    note: "The .conf contains your private key. Never share it or commit it to a repository.",
  },
  {
    id: "expressvpn",
    name: "ExpressVPN",
    status: "openvpn-only",
    guideUrl: "https://www.expressvpn.com/support/vpn-setup/manual-config-for-windows-with-openvpn/",
    steps: [],
    note: "ExpressVPN does not offer manual WireGuard configs — manual setup is OpenVPN (.ovpn) only, and WireGuard exists only inside its own apps. Muse Deck cannot import .ovpn yet (OpenVPN engine is on the roadmap). Workaround: run the ExpressVPN app with split tunneling set to route only Muse Deck, and leave Muse Deck on Direct.",
  },
  {
    id: "pia",
    name: "Private Internet Access",
    status: "openvpn-only",
    guideUrl: "https://www.privateinternetaccess.com/blog/set-up-vpn-android/",
    steps: [],
    note: "PIA does not provide standalone WireGuard configuration files for manual setup. Workaround: run the PIA app with split tunneling for Muse Deck only, and leave Muse Deck on Direct.",
  },
  {
    id: "hma",
    name: "HMA (HideMyAss)",
    status: "unverified",
    guideUrl: null,
    steps: [],
    note: "We could not verify from HMA's official pages whether manual WireGuard .conf downloads exist. If your HMA account offers one, import it via “Any other WireGuard .conf”. Otherwise use the HMA app with split tunneling, or pick a WireGuard provider above.",
  },
];

export function providerById(id: string): Provider {
  return PROVIDERS.find((p) => p.id === id) ?? PROVIDERS[PROVIDERS.length - 1];
}
