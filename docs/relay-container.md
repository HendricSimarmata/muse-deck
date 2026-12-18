# Relay inside an agent container / Relay di container agent

Some hosting gives you not a full VPS but a **container with an AI
agent** inside: you chat with the agent, it runs commands, but you
may have no root, no kernel access, no TUN device, and possibly no
public port. Can Muse Deck still exit through that container's IP?

Short answer: **sometimes**. It depends on two things only:

1. **Can something outside reach the container?** (a public port
   you can open), or
2. **Can the container dial out to a machine you control?** (a
   reverse tunnel to your own VPS/home server).

If neither is true, no software can fix it — you need a real VPS
(see [relay-vps.md](relay-vps.md)) or a normal VPN subscription.

> Check the hosting terms first. Some providers forbid
> proxy/relay use of their containers, and abuse can get the
> account closed. This guide is for your own traffic only.

## English

### Step 1 — Check what the container can do

Paste this prompt to the agent inside your container:

```text
Run these checks and report the exact output of each:
1. id; uname -a; cat /etc/os-release | head -3
2. curl -s https://api.ipify.org; echo
3. ls -l /dev/net/tun 2>&1; capsh --print 2>/dev/null | head -5
4. ss -tlnp 2>/dev/null || netstat -tlnp 2>/dev/null
5. Can I open a public TCP/UDP port from the hosting panel?
   Answer from the panel/docs if you know, else say "unknown".
6. Is outbound SSH allowed? Test: timeout 5 ssh -o BatchMode=yes -o StrictHostKeyChecking=no -p 22 example.com true; echo exit=$?
Do not install anything yet.
```

How to read the result:

| Finding | Meaning |
| --- | --- |
| Public port can be opened | **Path A works** (Xray in userspace). Easiest. |
| No public port, outbound SSH works, and you have any VPS/home machine with a public IP | **Path B works** (reverse SSH tunnel). |
| No `/dev/net/tun`, not root | WireGuard kernel mode is out; userspace Xray (Path A) does not need TUN or root. |
| No public port **and** no outbound SSH / no machine of your own to tunnel to | **Not possible.** Nothing can reach the container, so Muse Deck cannot use its IP. Use a VPS or VPN subscription instead. |

### Path A — Public port: Xray VLESS in userspace (no root, no TUN)

Xray is a single static binary; it runs as a normal user and needs
no kernel features. Paste this prompt to the container agent,
filling in the port you opened:

```text
Install a VLESS+REALITY relay with the official Xray core:
1. Download Xray-linux-64.zip (or arm64) from
   https://github.com/XTLS/Xray-core/releases and verify the
   SHA-256 against the .dgst file next to it. Refuse to continue
   if the checksum differs.
2. Generate a UUID, run `./xray x25519` for REALITY keys, and a
   random 8-hex-digit short ID.
3. Write server.json: one vless inbound on port <PORT> with
   flow xtls-rprx-vision, security reality, dest
   www.microsoft.com:443, serverNames ["www.microsoft.com"],
   and one freedom outbound.
4. Start it in the background (nohup ./xray run -c server.json &)
   and show me the log tail proving it started.
5. Print exactly one vless:// link containing the UUID, this
   container's public IP/hostname, port <PORT>, pbk, sid,
   sni=www.microsoft.com, flow=xtls-rprx-vision, fp=chrome.
Keep server.json and the keys private; do not post them anywhere.
```

Then in Muse Deck: **Internet route → Other route options**,
paste the `vless://…` link, **Add link**, **Use**. The status
must show your old IP → the container's IP.

Notes:

- The relay dies when the container restarts unless the host
  restarts your command; ask the agent to add it to whatever
  startup mechanism the host offers, and expect to re-check.
- Prefer a port like 443 if the panel lets you choose; some
  networks block odd ports.
- WireGuard in a container needs a TUN device or a userspace
  implementation plus NAT you probably cannot set up without
  root — that is why this guide uses Xray for containers.

### Path B — No public port: reverse SSH tunnel via your own machine

If the container can SSH out and you own any machine with a public
IP (a cheap VPS, a home server with port forwarding), the
container can dial out and leave a SOCKS door open on your
machine:

1. On **your machine**, create a limited SSH user for the tunnel
   and allow gateway ports only for that user
   (`GatewayPorts clientspecified` in `sshd_config`, or bind the
   forwarded port to localhost and use Muse Deck's SSH route to
   your machine instead — simpler and safer).
2. Ask the container agent to run, and keep running:

   ```bash
   ssh -N -R 127.0.0.1:1080:127.0.0.1:1080 tunnel@YOUR.MACHINE
   ```

   combined with a SOCKS server inside the container on port 1080
   (for example Xray with a socks inbound and freedom outbound).
   Traffic then flows: Muse Deck → your machine → reverse tunnel
   → container → internet, exiting with the container's IP.
3. In Muse Deck, use **Other route options → SSH tunnel** to your
   machine, or a manual SOCKS5 proxy pointing at the forwarded
   port if it is reachable.

Honest limits: two hops means more latency and two things that
can die; the tunnel must auto-reconnect (`autossh` or a loop);
and if the container's outbound traffic is filtered to a few
allowed hosts, this will not work at all.

### Security warnings

- The `vless://` link and any SSH key are **passwords**. Anyone
  holding them can send traffic through the container as you.
- The container operator can see connection metadata (and, for
  plain HTTP, content). Only use a container you trust, and keep
  using HTTPS sites as usual.
- Do not run a public/open relay. One client (you), random keys,
  and delete the relay when you stop using the container.
- Respect the host's terms and the law where the container runs;
  you are responsible for traffic leaving it.

---

## Bahasa Indonesia

Sebagian hosting memberi bukan VPS penuh, melainkan **container
berisi agent AI**: kamu chat dengan agent-nya, dia menjalankan
perintah, tapi kamu mungkin tidak punya root, akses kernel, device
TUN, dan mungkin tidak ada port publik. Bisakah Muse Deck tetap
keluar lewat IP container itu?

Jawaban singkat: **kadang bisa**. Tergantung dua hal saja:

1. **Bisakah pihak luar menjangkau container?** (ada port publik
   yang bisa dibuka), atau
2. **Bisakah container menghubungi keluar ke mesin milikmu?**
   (reverse tunnel ke VPS/server rumahmu).

Kalau dua-duanya tidak, tidak ada software yang bisa menolong —
kamu butuh VPS beneran (lihat [relay-vps.md](relay-vps.md)) atau
langganan VPN biasa.

> Cek dulu ketentuan hosting-nya. Sebagian provider melarang
> pemakaian proxy/relay di container mereka, dan pelanggaran bisa
> membuat akun ditutup. Panduan ini hanya untuk trafikmu sendiri.

### Langkah 1 — Cek kemampuan container

Tempel prompt ini ke agent di dalam container kamu:

```text
Jalankan pengecekan ini dan laporkan output persisnya:
1. id; uname -a; cat /etc/os-release | head -3
2. curl -s https://api.ipify.org; echo
3. ls -l /dev/net/tun 2>&1; capsh --print 2>/dev/null | head -5
4. ss -tlnp 2>/dev/null || netstat -tlnp 2>/dev/null
5. Bisakah saya membuka port TCP/UDP publik dari panel hosting?
   Jawab dari panel/dokumentasi kalau tahu, kalau tidak bilang "tidak tahu".
6. Apakah SSH keluar diizinkan? Tes: timeout 5 ssh -o BatchMode=yes -o StrictHostKeyChecking=no -p 22 example.com true; echo exit=$?
Jangan pasang apa-apa dulu.
```

Cara membaca hasilnya:

| Temuan | Artinya |
| --- | --- |
| Port publik bisa dibuka | **Jalur A bisa** (Xray userspace). Paling mudah. |
| Tidak ada port publik, SSH keluar bisa, dan kamu punya VPS/mesin rumah ber-IP publik | **Jalur B bisa** (reverse tunnel SSH). |
| Tidak ada `/dev/net/tun`, bukan root | WireGuard kernel tidak bisa; Xray userspace (Jalur A) tidak butuh TUN/root. |
| Tidak ada port publik **dan** SSH keluar tidak bisa / tidak punya mesin tujuan tunnel | **Tidak bisa.** Tidak ada yang bisa menjangkau container, jadi Muse Deck tidak bisa memakai IP-nya. Pakai VPS atau langganan VPN. |

### Jalur A — Ada port publik: Xray VLESS userspace (tanpa root, tanpa TUN)

Xray adalah satu binary statis; jalan sebagai user biasa dan tidak
butuh fitur kernel. Tempel prompt ini ke agent container, isi port
yang kamu buka:

```text
Pasang relay VLESS+REALITY dengan Xray core resmi:
1. Unduh Xray-linux-64.zip (atau arm64) dari
   https://github.com/XTLS/Xray-core/releases dan verifikasi
   SHA-256 terhadap file .dgst di sebelahnya. Tolak lanjut kalau
   checksum berbeda.
2. Buat UUID, jalankan `./xray x25519` untuk kunci REALITY, dan
   short ID acak 8 digit hex.
3. Tulis server.json: satu inbound vless di port <PORT> dengan
   flow xtls-rprx-vision, security reality, dest
   www.microsoft.com:443, serverNames ["www.microsoft.com"],
   dan satu outbound freedom.
4. Jalankan di background (nohup ./xray run -c server.json &)
   dan tunjukkan potongan log yang membuktikan dia menyala.
5. Cetak tepat satu link vless:// berisi UUID, IP/hostname publik
   container ini, port <PORT>, pbk, sid, sni=www.microsoft.com,
   flow=xtls-rprx-vision, fp=chrome.
Simpan server.json dan kunci-kuncinya secara privat; jangan
posting ke mana pun.
```

Lalu di Muse Deck: **Internet route → Other route options**,
tempel link `vless://…`, **Add link**, **Use**. Status harus
menunjukkan IP lama → IP container.

Catatan:

- Relay mati saat container restart kecuali host menjalankan ulang
  perintahmu; minta agent menambahkannya ke mekanisme startup yang
  disediakan host, dan siap-siap mengecek ulang.
- Utamakan port seperti 443 kalau panel memberi pilihan; sebagian
  jaringan memblokir port aneh.
- WireGuard di container butuh device TUN atau implementasi
  userspace plus NAT yang biasanya tidak bisa diatur tanpa root —
  karena itu panduan ini memakai Xray untuk container.

### Jalur B — Tanpa port publik: reverse tunnel SSH lewat mesinmu

Kalau container bisa SSH keluar dan kamu punya mesin ber-IP publik
(VPS murah, server rumah dengan port forwarding), container bisa
menghubungi keluar dan meninggalkan pintu SOCKS di mesinmu:

1. Di **mesinmu**, buat user SSH terbatas khusus tunnel dan izinkan
   gateway ports hanya untuk user itu (`GatewayPorts
   clientspecified` di `sshd_config`, atau ikat port forwarding ke
   localhost lalu pakai rute SSH Muse Deck ke mesinmu — lebih
   sederhana dan aman).
2. Minta agent container menjalankan, dan menjaga tetap jalan:

   ```bash
   ssh -N -R 127.0.0.1:1080:127.0.0.1:1080 tunnel@MESIN.KAMU
   ```

   digabung server SOCKS di dalam container di port 1080 (misalnya
   Xray dengan inbound socks dan outbound freedom). Trafik lalu
   mengalir: Muse Deck → mesinmu → reverse tunnel → container →
   internet, keluar dengan IP container.
3. Di Muse Deck, pakai **Other route options → SSH tunnel** ke
   mesinmu, atau proxy SOCKS5 manual ke port forwarding bila
   terjangkau.

Batas jujurnya: dua lompatan berarti latensi lebih besar dan dua
hal yang bisa mati; tunnel harus reconnect otomatis (`autossh`
atau loop); dan kalau trafik keluar container difilter hanya ke
beberapa host, cara ini tidak akan jalan sama sekali.

### Peringatan keamanan

- Link `vless://` dan kunci SSH apa pun adalah **password**.
  Siapa pun yang memegangnya bisa mengirim trafik lewat container
  atas namamu.
- Operator container bisa melihat metadata koneksi (dan, untuk
  HTTP polos, isinya). Pakai hanya container yang kamu percaya,
  dan tetap gunakan situs HTTPS seperti biasa.
- Jangan jalankan relay publik/terbuka. Satu client (kamu), kunci
  acak, dan hapus relay saat berhenti memakai container.
- Hormati ketentuan host dan hukum di tempat container berjalan;
  kamu bertanggung jawab atas trafik yang keluar darinya.
