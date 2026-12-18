# Your own relay on a VPS / Relay sendiri di VPS

No VPN subscription? Rent a small Linux VPS in the country you
want, run one command, and Muse Deck gets a WireGuard config (or a
VLESS link) that exits from that server. You own the server, the
keys, and the exit IP.

> Only do this on a server you own or rent. Check your provider's
> terms first — some forbid relay/proxy use. You are responsible
> for traffic leaving your server.

## English

### 1. Rent a VPS

1. Pick any provider and a region (country) you want to appear in.
2. Choose the smallest Linux plan (1 vCPU / 512 MB–1 GB RAM is
   plenty) with **Ubuntu 22.04/24.04 or Debian 12**.
3. Note the server's public IP address and how you log in (SSH).

### 2. Install the relay (one command)

Log in over SSH, then:

```bash
curl -fsSL https://raw.githubusercontent.com/moccalatte/muse-deck/main/scripts/relay/install-relay.sh -o install-relay.sh
sudo sh install-relay.sh            # WireGuard (recommended)
```

Variants:

```bash
sudo sh install-relay.sh --vless    # Xray VLESS + REALITY instead
sudo sh install-relay.sh --both     # both WireGuard and VLESS
sh install-relay.sh --dry-run --both  # preview only, changes nothing
```

The script installs WireGuard (or the pinned, checksum-verified
Xray core), generates fresh random keys, opens only the relay
port, starts the service, and prints your client config. It is
also saved on the server in `/etc/muse-deck-relay/` (mode 600).

**Treat the printed config/link like a password.** Anyone who has
it can send traffic through your server.

### 3. Import into Muse Deck

- **WireGuard:** copy the printed config into a file named
  `my-relay.conf` on your computer, then in Muse Deck click
  **Import .conf** and pick it. Flip the VPN switch on.
- **VLESS:** copy the `vless://…` link, open **Internet route →
  Other route options** in Muse Deck, paste it, click **Add
  link**, then **Use**.

Check the status line: it must show your old IP → the VPS IP.

### 4. If it cannot connect

1. **Cloud firewall:** many providers have a second firewall in
   their web panel. Allow **UDP 51820** (WireGuard) or **TCP 443**
   (VLESS) there too.
2. **Wrong endpoint:** if the printed IP is not the public one,
   re-run with `sudo sh install-relay.sh --force --endpoint YOUR.PUBLIC.IP`.
3. **Service status:** `systemctl status wg-quick@mdrelay` or
   `systemctl status muse-deck-relay-xray`.
4. **Port blocked by your network:** WireGuard needs UDP; if your
   network blocks UDP, use the VLESS variant on TCP 443.

### 5. Remove it

```bash
sudo sh install-relay.sh --uninstall
```

This stops and removes the services, configs, firewall rules, and
the Xray binary the script installed. The WireGuard package stays;
remove it with your package manager if you want.

### What the script changes (audit list)

- Packages: `wireguard-tools`, `iptables`, `iproute2` (WireGuard
  mode); `curl`, `unzip` only if missing (VLESS mode).
- Files: `/etc/wireguard/mdrelay.conf`,
  `/etc/sysctl.d/99-muse-deck-relay.conf` (IPv4 forwarding on),
  `/etc/muse-deck-relay/` (client config/link, Xray server config),
  `/etc/systemd/system/muse-deck-relay-xray.service`,
  `/usr/local/bin/muse-deck-xray` (VLESS mode).
- Firewall: one port opened (UDP 51820 and/or TCP 443) via
  ufw/firewalld/iptables, whichever is active; NAT masquerade for
  the relay subnet `10.77.0.0/24` while WireGuard is up.
- No accounts, passwords, or telemetry are created. Nothing phones
  home; the only downloads are OS packages and, for VLESS, the
  official Xray release verified against its published checksum.

---

## Bahasa Indonesia

### 1. Sewa VPS

1. Pilih provider apa saja dan region (negara) yang kamu mau.
2. Ambil paket Linux terkecil (1 vCPU / RAM 512 MB–1 GB cukup)
   dengan **Ubuntu 22.04/24.04 atau Debian 12**.
3. Catat IP publik server dan cara login SSH-nya.

### 2. Pasang relay (satu perintah)

Login lewat SSH, lalu:

```bash
curl -fsSL https://raw.githubusercontent.com/moccalatte/muse-deck/main/scripts/relay/install-relay.sh -o install-relay.sh
sudo sh install-relay.sh            # WireGuard (disarankan)
```

Pilihan lain:

```bash
sudo sh install-relay.sh --vless    # Xray VLESS + REALITY
sudo sh install-relay.sh --both     # WireGuard + VLESS
sh install-relay.sh --dry-run --both  # lihat dulu, tidak mengubah apa-apa
```

Script memasang WireGuard (atau Xray resmi yang checksum-nya
diverifikasi), membuat kunci acak baru, membuka hanya port relay,
menyalakan layanan, lalu mencetak config client kamu. Config juga
tersimpan di server di `/etc/muse-deck-relay/` (mode 600).

**Anggap config/link yang tercetak seperti password.** Siapa pun
yang punya bisa mengirim trafik lewat server kamu.

### 3. Impor ke Muse Deck

- **WireGuard:** salin config yang tercetak ke file bernama
  `relay-saya.conf` di komputermu, lalu di Muse Deck klik
  **Import .conf** dan pilih file itu. Nyalakan switch VPN.
- **VLESS:** salin link `vless://…`, buka **Internet route →
  Other route options** di Muse Deck, tempel, klik **Add link**,
  lalu **Use**.

Cek baris status: harus terlihat IP lama → IP VPS.

### 4. Kalau tidak bisa connect

1. **Firewall cloud:** banyak provider punya firewall kedua di
   panel web. Izinkan juga **UDP 51820** (WireGuard) atau
   **TCP 443** (VLESS) di sana.
2. **Endpoint salah:** kalau IP tercetak bukan IP publik, jalankan
   ulang: `sudo sh install-relay.sh --force --endpoint IP.PUBLIK.KAMU`.
3. **Status layanan:** `systemctl status wg-quick@mdrelay` atau
   `systemctl status muse-deck-relay-xray`.
4. **Port diblokir jaringanmu:** WireGuard butuh UDP; kalau UDP
   diblokir, pakai varian VLESS di TCP 443.

### 5. Menghapus

```bash
sudo sh install-relay.sh --uninstall
```

Perintah ini menghentikan dan menghapus layanan, config, aturan
firewall, dan binary Xray yang dipasang script. Paket WireGuard
tetap terpasang; hapus lewat package manager kalau mau.

### Apa saja yang diubah script (daftar audit)

- Paket: `wireguard-tools`, `iptables`, `iproute2` (mode
  WireGuard); `curl`, `unzip` hanya bila belum ada (mode VLESS).
- File: `/etc/wireguard/mdrelay.conf`,
  `/etc/sysctl.d/99-muse-deck-relay.conf` (forwarding IPv4 nyala),
  `/etc/muse-deck-relay/` (config/link client, config server
  Xray), `/etc/systemd/system/muse-deck-relay-xray.service`,
  `/usr/local/bin/muse-deck-xray` (mode VLESS).
- Firewall: satu port dibuka (UDP 51820 dan/atau TCP 443) lewat
  ufw/firewalld/iptables yang aktif; NAT masquerade untuk subnet
  relay `10.77.0.0/24` selama WireGuard menyala.
- Tidak ada akun, password, atau telemetri yang dibuat. Satu-
  satunya unduhan adalah paket OS dan, untuk VLESS, rilis resmi
  Xray yang diverifikasi checksum-nya.
