#!/bin/sh
# Muse Deck relay installer for a Linux VPS you own.
#
# One command installs a small relay server and prints a client
# config you can import into Muse Deck:
#
#   sudo sh install-relay.sh                 # WireGuard (default)
#   sudo sh install-relay.sh --vless         # Xray VLESS + REALITY
#   sudo sh install-relay.sh --both          # both
#   sudo sh install-relay.sh --uninstall     # remove everything
#   sh install-relay.sh --dry-run --both     # preview, changes nothing
#
# Options:
#   --endpoint HOST   public IP/hostname clients connect to
#                     (default: detected public IPv4)
#   --wg-port PORT    WireGuard UDP port (default 51820)
#   --vless-port PORT VLESS TCP port (default 443)
#   --dest HOST:443   REALITY camouflage target (default www.microsoft.com:443)
#   --force           reinstall over an existing Muse Deck relay
#
# Security defaults: fresh random keys, config files mode 600,
# only the relay ports are opened, no password or account is
# created, and --uninstall removes the services, configs, firewall
# rules, and the Xray binary this script installed.
#
# This script is for a server you own or rent. Running a relay for
# other people may violate your provider's terms; check them first.
set -eu

XRAY_VERSION="v26.11.9"
STATE_DIR="/etc/muse-deck-relay"
WG_IFACE="mdrelay"
WG_SUBNET="10.77.0.0/24"
WG_SERVER_IP="10.77.0.1/24"
WG_CLIENT_IP="10.77.0.2/32"
MODE="wireguard"
DRY_RUN=0
FORCE=0
UNINSTALL=0
ENDPOINT=""
WG_PORT=51820
VLESS_PORT=443
REALITY_DEST="www.microsoft.com:443"

say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --wireguard) MODE="wireguard" ;;
    --vless) MODE="vless" ;;
    --both) MODE="both" ;;
    --uninstall) UNINSTALL=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --force) FORCE=1 ;;
    --endpoint) shift; [ $# -gt 0 ] || die "--endpoint needs a value"; ENDPOINT="$1" ;;
    --wg-port) shift; [ $# -gt 0 ] || die "--wg-port needs a value"; WG_PORT="$1" ;;
    --vless-port) shift; [ $# -gt 0 ] || die "--vless-port needs a value"; VLESS_PORT="$1" ;;
    --dest) shift; [ $# -gt 0 ] || die "--dest needs a value"; REALITY_DEST="$1" ;;
    -h|--help) sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option: $1 (try --help)" ;;
  esac
  shift
done

case "$WG_PORT" in *[!0-9]*|'') die "--wg-port must be a number" ;; esac
case "$VLESS_PORT" in *[!0-9]*|'') die "--vless-port must be a number" ;; esac

run() {
  if [ "$DRY_RUN" = 1 ]; then
    printf '[dry-run] %s\n' "$*"
  else
    "$@"
  fi
}

write_file() {
  # write_file PATH MODE  (content on stdin)
  path="$1"; mode="$2"
  if [ "$DRY_RUN" = 1 ]; then
    printf '[dry-run] write %s (mode %s):\n' "$path" "$mode"
    sed 's/^/    /'
  else
    mkdir -p "$(dirname "$path")"
    umask 077
    cat > "$path"
    chmod "$mode" "$path"
  fi
}

detect_endpoint() {
  if [ -n "$ENDPOINT" ]; then
    printf '%s' "$ENDPOINT"
    return
  fi
  if [ "$DRY_RUN" = 1 ]; then
    printf '203.0.113.10'
    return
  fi
  ip=""
  if command -v curl >/dev/null 2>&1; then
    ip="$(curl -fsS --max-time 10 https://api.ipify.org 2>/dev/null || true)"
  fi
  if [ -z "$ip" ]; then
    ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
  fi
  [ -n "$ip" ] || die "could not detect the public IP; pass --endpoint YOUR.IP.OR.HOST"
  printf '%s' "$ip"
}

rand_hex() {
  # rand_hex BYTES -> lowercase hex
  if [ "$DRY_RUN" = 1 ]; then
    printf '0123456789abcdef' | cut -c "1-$(( $1 * 2 ))"
    return
  fi
  od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'
}

new_uuid() {
  if [ "$DRY_RUN" = 1 ]; then
    printf '00000000-0000-4000-8000-000000000001'
    return
  fi
  if [ -r /proc/sys/kernel/random/uuid ]; then
    cat /proc/sys/kernel/random/uuid
  else
    die "cannot generate a UUID on this system"
  fi
}

install_packages() {
  # install_packages PKG...
  if command -v apt-get >/dev/null 2>&1; then
    run apt-get update -qq
    run env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$@"
  elif command -v dnf >/dev/null 2>&1; then
    run dnf install -y -q "$@"
  elif command -v yum >/dev/null 2>&1; then
    run yum install -y -q "$@"
  else
    die "no supported package manager (apt/dnf/yum). Install manually: $*"
  fi
}

open_firewall_port() {
  # open_firewall_port PROTO PORT COMMENT
  proto="$1"; port="$2"; comment="$3"
  if [ "$DRY_RUN" = 1 ]; then
    printf '[dry-run] open firewall %s/%s (%s)\n' "$proto" "$port" "$comment"
    return
  fi
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
    ufw allow "$port/$proto" comment "$comment" >/dev/null
    say "firewall: ufw allowed $port/$proto"
  elif command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
    firewall-cmd --permanent --add-port="$port/$proto" >/dev/null
    firewall-cmd --reload >/dev/null
    say "firewall: firewalld allowed $port/$proto"
  elif command -v iptables >/dev/null 2>&1; then
    iptables -C INPUT -p "$proto" --dport "$port" -m comment --comment "$comment" -j ACCEPT 2>/dev/null ||
      iptables -I INPUT -p "$proto" --dport "$port" -m comment --comment "$comment" -j ACCEPT
    say "firewall: iptables allowed $port/$proto (not persisted across reboot unless your distro saves rules)"
  else
    say "firewall: no ufw/firewalld/iptables found; open $port/$proto in your cloud panel if needed"
  fi
}

close_firewall_port() {
  proto="$1"; port="$2"; comment="$3"
  if command -v ufw >/dev/null 2>&1; then
    ufw delete allow "$port/$proto" >/dev/null 2>&1 || true
  fi
  if command -v firewall-cmd >/dev/null 2>&1; then
    firewall-cmd --permanent --remove-port="$port/$proto" >/dev/null 2>&1 || true
    firewall-cmd --reload >/dev/null 2>&1 || true
  fi
  if command -v iptables >/dev/null 2>&1; then
    iptables -D INPUT -p "$proto" --dport "$port" -m comment --comment "$comment" -j ACCEPT 2>/dev/null || true
  fi
}

# ---------------------------------------------------------------- uninstall
do_uninstall() {
  if [ "$DRY_RUN" = 0 ] && [ "$(id -u)" != 0 ]; then
    die "run with sudo: sudo sh install-relay.sh --uninstall"
  fi
  say "Removing the Muse Deck relay..."
  if command -v systemctl >/dev/null 2>&1; then
    run systemctl disable --now muse-deck-relay-xray.service 2>/dev/null || true
    run systemctl disable --now "wg-quick@$WG_IFACE.service" 2>/dev/null || true
  fi
  if command -v wg-quick >/dev/null 2>&1; then
    run wg-quick down "$WG_IFACE" 2>/dev/null || true
  fi
  # NAT/forward rules added for WireGuard.
  if [ "$DRY_RUN" = 0 ] && command -v iptables >/dev/null 2>&1; then
    egress="$(ip route show default 2>/dev/null | awk '{print $5; exit}')"
    if [ -n "$egress" ]; then
      iptables -t nat -D POSTROUTING -s "$WG_SUBNET" -o "$egress" -j MASQUERADE 2>/dev/null || true
      iptables -D FORWARD -i "$WG_IFACE" -j ACCEPT 2>/dev/null || true
      iptables -D FORWARD -o "$WG_IFACE" -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT 2>/dev/null || true
    fi
  fi
  close_firewall_port udp "$WG_PORT" "muse-deck-relay-wireguard"
  close_firewall_port tcp "$VLESS_PORT" "muse-deck-relay-vless"
  run rm -f "/etc/wireguard/$WG_IFACE.conf" \
    /etc/systemd/system/muse-deck-relay-xray.service \
    /etc/sysctl.d/99-muse-deck-relay.conf \
    /usr/local/bin/muse-deck-xray
  run rm -rf "$STATE_DIR"
  if command -v systemctl >/dev/null 2>&1; then
    run systemctl daemon-reload 2>/dev/null || true
  fi
  say "Done. WireGuard/Xray packages themselves were left installed;"
  say "remove them with your package manager if you no longer need them."
}

if [ "$UNINSTALL" = 1 ]; then
  do_uninstall
  exit 0
fi

# ---------------------------------------------------------------- install
if [ "$DRY_RUN" = 0 ] && [ "$(id -u)" != 0 ]; then
  die "run with sudo: sudo sh install-relay.sh"
fi
if [ "$DRY_RUN" = 0 ] && [ -e "$STATE_DIR" ] && [ "$FORCE" = 0 ]; then
  say "A Muse Deck relay already exists in $STATE_DIR."
  say "Your existing client config:"
  cat "$STATE_DIR/client-wireguard.conf" 2>/dev/null || true
  cat "$STATE_DIR/client-vless-link.txt" 2>/dev/null || true
  say "Re-run with --force to replace it (old clients stop working),"
  say "or --uninstall to remove it."
  exit 0
fi

ENDPOINT="$(detect_endpoint)"
say "Muse Deck relay: mode=$MODE endpoint=$ENDPOINT"
[ "$DRY_RUN" = 1 ] && say "(dry run: nothing will be changed; keys below are placeholders)"

install_wireguard() {
  if ! command -v wg >/dev/null 2>&1; then
    install_packages wireguard-tools iptables iproute2
  fi
  if [ "$DRY_RUN" = 1 ]; then
    server_priv="DRYRUNserverPrivateKeyPlaceholder0000000000="
    server_pub="DRYRUNserverPublicKeyPlaceholder00000000000="
    client_priv="DRYRUNclientPrivateKeyPlaceholder0000000000="
    client_pub="DRYRUNclientPublicKeyPlaceholder00000000000="
    psk="DRYRUNpresharedKeyPlaceholder000000000000000="
  else
    server_priv="$(wg genkey)"; server_pub="$(printf '%s' "$server_priv" | wg pubkey)"
    client_priv="$(wg genkey)"; client_pub="$(printf '%s' "$client_priv" | wg pubkey)"
    psk="$(wg genpsk)"
  fi
  egress=""
  if [ "$DRY_RUN" = 0 ]; then
    egress="$(ip route show default | awk '{print $5; exit}')"
    [ -n "$egress" ] || die "could not find the default network interface"
  else
    egress="eth0"
  fi
  write_file "/etc/wireguard/$WG_IFACE.conf" 600 <<EOF
[Interface]
Address = $WG_SERVER_IP
ListenPort = $WG_PORT
PrivateKey = $server_priv
PostUp = iptables -t nat -A POSTROUTING -s $WG_SUBNET -o $egress -j MASQUERADE; iptables -A FORWARD -i $WG_IFACE -j ACCEPT; iptables -A FORWARD -o $WG_IFACE -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
PostDown = iptables -t nat -D POSTROUTING -s $WG_SUBNET -o $egress -j MASQUERADE; iptables -D FORWARD -i $WG_IFACE -j ACCEPT; iptables -D FORWARD -o $WG_IFACE -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT

[Peer]
PublicKey = $client_pub
PresharedKey = $psk
AllowedIPs = $WG_CLIENT_IP
EOF
  write_file /etc/sysctl.d/99-muse-deck-relay.conf 644 <<'EOF'
net.ipv4.ip_forward = 1
EOF
  run sysctl -p /etc/sysctl.d/99-muse-deck-relay.conf >/dev/null
  open_firewall_port udp "$WG_PORT" "muse-deck-relay-wireguard"
  if command -v systemctl >/dev/null 2>&1 || [ "$DRY_RUN" = 1 ]; then
    run systemctl enable --now "wg-quick@$WG_IFACE.service"
  else
    run wg-quick up "$WG_IFACE"
  fi
  client_conf="[Interface]
PrivateKey = $client_priv
Address = $WG_CLIENT_IP
DNS = 1.1.1.1

[Peer]
PublicKey = $server_pub
PresharedKey = $psk
Endpoint = $ENDPOINT:$WG_PORT
AllowedIPs = 0.0.0.0/0
PersistentKeepalive = 25"
  printf '%s\n' "$client_conf" | write_file "$STATE_DIR/client-wireguard.conf" 600
  say ""
  say "=== WireGuard client config (import this file in Muse Deck) ==="
  say "Saved to $STATE_DIR/client-wireguard.conf"
  printf '%s\n' "$client_conf"
  say "=== end ==="
}

xray_asset() {
  arch="$(uname -m)"
  case "$arch" in
    x86_64|amd64) printf 'Xray-linux-64.zip 64' ;;
    aarch64|arm64) printf 'Xray-linux-arm64-v8a.zip arm64' ;;
    *) die "unsupported CPU architecture for Xray: $arch" ;;
  esac
}

install_xray_binary() {
  if [ -x /usr/local/bin/muse-deck-xray ]; then
    return
  fi
  set -- $(xray_asset)
  asset="$1"
  url="https://github.com/XTLS/Xray-core/releases/download/$XRAY_VERSION/$asset"
  if [ "$DRY_RUN" = 1 ]; then
    printf '[dry-run] download %s, verify its official .dgst SHA-256, install /usr/local/bin/muse-deck-xray\n' "$url"
    return
  fi
  command -v curl >/dev/null 2>&1 || install_packages curl ca-certificates
  command -v unzip >/dev/null 2>&1 || install_packages unzip
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT INT TERM
  curl -fsSL -o "$tmp/xray.zip" "$url"
  curl -fsSL -o "$tmp/xray.zip.dgst" "$url.dgst"
  expected="$(grep -i '^SHA2-256=' "$tmp/xray.zip.dgst" | head -1 | cut -d= -f2 | tr -d ' \r')"
  [ -n "$expected" ] || die "could not read the official checksum for $asset"
  actual="$(sha256sum "$tmp/xray.zip" | awk '{print $1}')"
  [ "$actual" = "$expected" ] || die "Xray download checksum mismatch; refusing to install"
  unzip -o -q "$tmp/xray.zip" xray -d "$tmp"
  install -m 0755 "$tmp/xray" /usr/local/bin/muse-deck-xray
  rm -rf "$tmp"
  trap - EXIT INT TERM
  say "Xray $XRAY_VERSION installed (checksum verified)."
}

install_vless() {
  install_xray_binary
  uuid="$(new_uuid)"
  short_id="$(rand_hex 4)"
  if [ "$DRY_RUN" = 1 ]; then
    reality_priv="DRYRUNrealityPrivateKeyPlaceholder000000000"
    reality_pub="DRYRUNrealityPublicKeyPlaceholder0000000000"
  else
    keys="$(/usr/local/bin/muse-deck-xray x25519)"
    reality_priv="$(printf '%s\n' "$keys" | awk -F': ' '/^PrivateKey/{print $2}')"
    reality_pub="$(printf '%s\n' "$keys" | awk -F': ' '/PublicKey/{print $2}')"
    [ -n "$reality_priv" ] && [ -n "$reality_pub" ] || die "xray x25519 output not understood"
  fi
  # REALITY borrows the TLS handshake of a real site; no certificate
  # of your own is needed. www.microsoft.com is a common choice.
  dest="$REALITY_DEST"
  sni="${dest%:*}"
  case "$dest" in *:*) ;; *) die "--dest must look like host:443" ;; esac
  write_file "$STATE_DIR/xray-server.json" 600 <<EOF
{
  "log": { "loglevel": "warning" },
  "inbounds": [{
    "listen": "0.0.0.0",
    "port": $VLESS_PORT,
    "protocol": "vless",
    "settings": {
      "clients": [{ "id": "$uuid", "flow": "xtls-rprx-vision" }],
      "decryption": "none"
    },
    "streamSettings": {
      "network": "tcp",
      "security": "reality",
      "realitySettings": {
        "show": false,
        "dest": "$dest",
        "xver": 0,
        "serverNames": ["$sni"],
        "privateKey": "$reality_priv",
        "shortIds": ["$short_id"]
      }
    }
  }],
  "outbounds": [{ "protocol": "freedom" }]
}
EOF
  write_file /etc/systemd/system/muse-deck-relay-xray.service 644 <<EOF
[Unit]
Description=Muse Deck relay (Xray VLESS)
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/local/bin/muse-deck-xray run -c $STATE_DIR/xray-server.json
Restart=on-failure
RestartSec=3
DynamicUser=yes
NoNewPrivileges=yes
ProtectSystem=strict
ReadOnlyPaths=$STATE_DIR
AmbientCapabilities=CAP_NET_BIND_SERVICE

[Install]
WantedBy=multi-user.target
EOF
  open_firewall_port tcp "$VLESS_PORT" "muse-deck-relay-vless"
  if command -v systemctl >/dev/null 2>&1 || [ "$DRY_RUN" = 1 ]; then
    run systemctl daemon-reload
    run systemctl enable --now muse-deck-relay-xray.service
  else
    die "systemd not found; start manually: /usr/local/bin/muse-deck-xray run -c $STATE_DIR/xray-server.json"
  fi
  link="vless://$uuid@$ENDPOINT:$VLESS_PORT?encryption=none&security=reality&type=tcp&flow=xtls-rprx-vision&pbk=$reality_pub&sid=$short_id&sni=$sni&fp=chrome#muse-deck-relay"
  printf '%s\n' "$link" | write_file "$STATE_DIR/client-vless-link.txt" 600
  say ""
  say "=== VLESS link (paste into Muse Deck > Other route options) ==="
  say "Saved to $STATE_DIR/client-vless-link.txt"
  say "$link"
  say "=== end ==="
  say "Treat this link like a password: anyone with it can use your relay."
}

case "$MODE" in
  wireguard) install_wireguard ;;
  vless) install_vless ;;
  both) install_wireguard; install_vless ;;
esac

say ""
say "Next steps:"
say "1. In Muse Deck, import the config/link above."
say "2. Turn the route on and check the public IP changed to $ENDPOINT."
say "3. If it cannot connect, open the relay port in your cloud"
say "   provider's firewall panel too (WireGuard UDP $WG_PORT / VLESS TCP $VLESS_PORT)."
say "Remove everything later with: sudo sh install-relay.sh --uninstall"
