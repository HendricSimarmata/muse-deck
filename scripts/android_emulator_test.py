#!/usr/bin/env python3
"""Emulator smoke test Muse Deck Android (CI).

Alur yang dibuktikan di emulator sungguhan (bukan unit test):
install baru -> layar pilih bahasa -> tour 6 langkah di atas UI
nyata (☰+lonceng -> hub akun full-screen -> + Tambah akun ->
radar/kotak keputusan -> switch VPN drawer -> Pengaturan;
Lanjut/Kembali/Selesai, screenshot tiap langkah) -> layar utama
bersih + drawer ☰ ramping (pintu hub, Jalur internet,
Pengaturan; ketuk luar/Back/geser tepi) + hub akun full-screen
(baris/menu akun di hub, BUKAN di drawer; chip filter, bawaan
Ringkas, toggle Nyaman/Ringkas persisten, lonceng kotak
keputusan) ->
tambah akun -> import .conf dummy via SAF picker -> nyalakan VPN
-> consent VpnService -> endpoint dummy gagal -> status fail-closed jujur
(tidak crash, tidak bocor) -> matikan VPN -> Direct -> force-stop ->
launch lagi -> akun + profil persisten -> halaman uji getUserMedia
(origin muse.ai, debug saja) -> dialog izin mikrofon -> selalu izinkan
-> dialog izin Android -> hasil tes + RTCPeerConnection tetap diblokir
-> restart -> izin tersimpan tampil di Privasi -> cabut -> dialog muncul
lagi -> blokir -> restart -> keputusan blokir persisten. Di tengah:
ganti bahasa tampilan ke English dan kembali langsung, putar ulang
tour dari drawer lalu Lewati, tour "Yang baru" 3 langkah untuk
pengguna lama hasil update (disimulasikan dengan mengembalikan
penanda whatsNewSeenVersion ke versi lama pada build debug;
tampil sekali, tidak tampil lagi sesudah Selesai+restart), dan
onboarding tidak tampil lagi setelah restart.

Screenshot + UI dump + logcat disimpan ke emulator-artifacts/ untuk
di-upload sebagai artifact workflow. Config dummy memakai endpoint
TEST-NET-3 (203.0.113.0/24, RFC 5737) yang tidak akan pernah menjawab,
dan key hasil generate deterministik yang bukan milik siapa pun.
"""
import base64
import os
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

PKG = os.environ.get("MUSEDECK_PKG", "com.musedeck.app.debug")
APK = sys.argv[1] if len(sys.argv) > 1 else ""
OUT = os.path.join(os.getcwd(), "emulator-artifacts")
os.makedirs(OUT, exist_ok=True)

step_no = 0


def adb(*args, timeout=120, binary=False):
    cmd = ["adb", *args]
    result = subprocess.run(cmd, capture_output=True, timeout=timeout)
    if binary:
        return result.stdout
    return result.stdout.decode("utf-8", "replace")


def screenshot(name):
    global step_no
    step_no += 1
    path = os.path.join(OUT, f"{step_no:02d}-{name}.png")
    data = adb("exec-out", "screencap", "-p", binary=True)
    with open(path, "wb") as f:
        f.write(data)
    print(f"[shot] {path} ({len(data)} bytes)", flush=True)
    return path


def dump_ui():
    adb("shell", "uiautomator", "dump", "/sdcard/window_dump.xml", timeout=60)
    xml = adb("exec-out", "cat", "/sdcard/window_dump.xml")
    return xml


def nodes(xml):
    try:
        root = ET.fromstring(xml)
    except ET.ParseError:
        return []
    return list(root.iter("node"))


def _offscreen_left(node):
    # Drawer tertutup: node-nya tetap di hierarki tapi bounds-nya
    # sepenuhnya di kiri layar. Itu BUKAN terlihat/terketuk.
    m = re.match(r"\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]",
                 node.get("bounds", ""))
    return bool(m) and int(m.group(3)) <= 0


def find(xml, text=None, contains=None, desc=None, cls=None):
    for n in nodes(xml):
        if _offscreen_left(n):
            continue
        t = n.get("text", "")
        d = n.get("content-desc", "")
        c = n.get("class", "")
        if text is not None and t.lower() != text.lower():
            continue
        if contains is not None and contains not in t:
            continue
        if desc is not None and desc not in d:
            continue
        if cls is not None and cls not in c:
            continue
        return n
    return None


def bounds_center(node, x_frac=0.5):
    m = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.get("bounds", ""))
    if not m:
        raise AssertionError(f"node tanpa bounds: {node.attrib}")
    x1, y1, x2, y2 = map(int, m.groups())
    return int(x1 + (x2 - x1) * x_frac), (y1 + y2) // 2


def tap_node(node, x_frac=0.5):
    x, y = bounds_center(node, x_frac)
    print(f"[tap] ({x},{y}) text={node.get('text')!r} class={node.get('class')}", flush=True)
    adb("shell", "input", "tap", str(x), str(y))
    time.sleep(1.2)


def find_all(xml, desc=None, text=None):
    out = []
    for n in nodes(xml):
        if _offscreen_left(n):
            continue
        if desc is not None and desc not in n.get("content-desc", ""):
            continue
        if text is not None and n.get("text", "").lower() != text.lower():
            continue
        out.append(n)
    return out


def tap_desc(desc, index=0):
    # Menu akun ("…") tinggal di baris hub full-screen, bukan
    # drawer: buka hub dulu.
    open_hub()
    node, _ = wait_for(f"desc {desc}", desc=desc)
    matches = find_all(dump_ui(), desc=desc)
    assert len(matches) > index, f"desc {desc} index {index} tidak ada"
    tap_node(matches[index])


def screen_width():
    out = adb("shell", "wm", "size")
    m = re.search(r"(\d+)x(\d+)", out)
    return int(m.group(1)) if m else 1080


def screen_height():
    out = adb("shell", "wm", "size")
    m = re.search(r"(\d+)x(\d+)", out)
    return int(m.group(2)) if m else 1920


def px_per_dp():
    out = adb("shell", "wm", "density")
    found = re.findall(r"density: (\d+)", out)
    dpi = int(found[-1]) if found else 420
    return dpi / 160.0


def assert_within_screen(xml, label):
    # Jangan pakai untuk hub: chip filter memang di baris scroll
    # horizontal, chip kanan sah berada di luar lebar layar.
    width = screen_width()
    bad = []
    for n in nodes(xml):
        m = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", n.get("bounds", ""))
        if not m:
            continue
        x1, _y1, x2, _y2 = map(int, m.groups())
        if x2 <= 0:
            continue  # drawer tertutup, memang di luar layar
        if x1 < 0 or x2 > width + 2:
            bad.append((n.get("text", ""), n.get("bounds", "")))
    assert not bad, f"{label}: node keluar layar {width}px: {bad[:5]}"
    print(f"[ok] {label}: semua node di dalam lebar layar {width}px", flush=True)


def hub_open(xml=None):
    xml = xml or dump_ui()
    # Hub full-screen: pasangan toggle kepadatan hanya ada di hub
    # (teks persis; badan kartu tour menyebut "Nyaman/Ringkas"
    # sebagai substring, bukan node berteks itu).
    return ((find(xml, text="Nyaman") is not None
             and find(xml, text="Ringkas") is not None)
            or (find(xml, text="Comfortable") is not None
                and find(xml, text="Compact") is not None))


def drawer_open(xml=None):
    xml = xml or dump_ui()
    if hub_open(xml):
        return False  # hub menutupi drawer; drawer dianggap tutup
    # Drawer ramping: hanya pintu hub + Jalur internet +
    # Pengaturan. Baris akun TIDAK ada di drawer lagi, jadi
    # "+ Tambah akun"/"Akun (n)" bukan penanda drawer (keduanya
    # juga ada di hub). Node drawer tertutup bounds-nya di kiri
    # layar dan sudah disaring find().
    return any(find(xml, text=row) is not None for row in (
        "Jalur internet", "Internet route", "Ulangi tour",
        "Replay the tour", "Impor file .conf", "Import .conf file",
        "Pengaturan", "Settings"))


def open_drawer():
    if hub_open():
        close_hub()  # hub full-screen menutupi drawer
    if drawer_open():
        return
    node, _ = wait_for("tombol menu hamburger", text="\u2630")
    assert node.get("clickable") == "true", "tombol \u2630 tidak clickable"
    for attempt in range(3):
        tap_node(node)
        deadline = time.time() + 12
        while time.time() < deadline:
            if drawer_open():
                time.sleep(1.2)  # tunggu animasi geser drawer selesai
                print("[ok] drawer terbuka", flush=True)
                return
            time.sleep(1.0)
        print("[info] drawer belum terbuka, ketuk hamburger lagi",
              flush=True)
        node, _ = wait_for("tombol menu hamburger (ulang)", text="\u2630")
    save_debug("drawer-tidak-terbuka")
    raise AssertionError("drawer tidak terbuka sesudah ketuk hamburger")


def close_drawer():
    if hub_open():
        close_hub()
    if drawer_open():
        adb("shell", "input", "keyevent", "4")  # BACK menutup drawer
        time.sleep(1.2)
    assert not drawer_open(), "drawer tidak menutup dengan Back"


def open_hub():
    """Buka hub akun full-screen lewat pintu "Akun (n) ›" di drawer."""
    if hub_open():
        return
    open_drawer()
    for attempt in range(3):
        door = None
        for n in nodes(dump_ui()):
            if _offscreen_left(n):
                continue
            if re.match(r"^(Akun|Accounts) \(\d+\) ›$",
                        n.get("text", "")):
                door = n
                break
        assert door is not None, "pintu hub Akun (n) › tidak ada di drawer"
        tap_node(door)
        deadline = time.time() + 12
        while time.time() < deadline:
            if hub_open():
                time.sleep(0.8)
                print("[ok] hub akun full-screen terbuka", flush=True)
                return
            time.sleep(1.0)
        print("[info] hub belum terbuka, ketuk pintu hub lagi",
              flush=True)
        open_drawer()
    save_debug("hub-tidak-terbuka")
    raise AssertionError("hub akun tidak terbuka sesudah ketuk pintu drawer")


def close_hub():
    if not hub_open():
        return
    node = find(dump_ui(), desc="Tutup daftar akun")
    if node is None:
        node = find(dump_ui(), desc="Close the account list")
    if node is not None:
        tap_node(node)
    else:
        adb("shell", "input", "keyevent", "4")  # BACK menutup hub
        time.sleep(1.2)
    assert not hub_open(), "hub tidak menutup"


def scroll_hub_until(desc=None, text=None, contains=None, tries=22):
    open_hub()
    height = screen_height()
    for _ in range(tries):
        xml = dump_ui()
        if desc:
            node = find(xml, desc=desc)
        elif contains:
            node = find(xml, contains=contains)
        else:
            node = find(xml, text=text)
        # Baris di bawah lipatan daftar tetap ada di hierarki;
        # hanya yang pusatnya di area daftar yang bisa diketuk.
        if node is not None and bounds_center(node)[1] <= int(height * 0.88):
            return node
        adb("shell", "input", "swipe", str(screen_width() // 2),
            str(int(height * 0.72)), str(screen_width() // 2),
            str(int(height * 0.45)), "350")
        time.sleep(1.0)
    screenshot("FAIL-scroll-hub")
    raise AssertionError(
        f"target hub tidak terjangkau: {desc or text or contains}")


def hub_row_height_dp(desc_contains):
    node = find(dump_ui(), desc=desc_contains)
    assert node is not None, f"baris hub {desc_contains} tidak ketemu"
    m = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]",
                 node.get("bounds", ""))
    assert m, f"baris hub tanpa bounds: {node.attrib}"
    return (int(m.group(4)) - int(m.group(2))) / px_per_dp()


def tap_account_row(name):
    # Baris akun ada di hub full-screen, bukan drawer. Nama akun
    # aktif juga tampil di bar atas (di belakang hub); baris hub
    # adalah node berteks sama jauh di bawah bar atas.
    open_hub()
    for _ in range(22):
        matches = [n for n in find_all(dump_ui(), text=name)
                   if bounds_center(n)[1] > 250]
        visible = [n for n in matches
                   if bounds_center(n)[1] <= int(screen_height() * 0.88)]
        if visible:
            tap_node(max(visible, key=lambda n: bounds_center(n)[1]))
            return
        height = screen_height()
        adb("shell", "input", "swipe", str(screen_width() // 2),
            str(int(height * 0.72)), str(screen_width() // 2),
            str(int(height * 0.45)), "350")
        time.sleep(1.0)
    raise AssertionError(f"baris akun {name} tidak ketemu di hub")


def scroll_drawer_until(desc=None, text=None, contains=None, tries=22):
    open_drawer()
    for _ in range(tries):
        xml = dump_ui()
        if desc:
            node = find(xml, desc=desc)
        elif contains:
            node = find(xml, contains=contains)
        else:
            node = find(xml, text=text)
        if node is not None and bounds_center(node)[1] <= 1800:
            return node
        size = adb("shell", "wm", "size")
        m = re.search(r"(\d+)x(\d+)", size)
        height = int(m.group(2)) if m else 1920
        # Langkah kecil: swipe besar melompati baris target
        # (terlihat di dump lalu hilang ke atas viewport).
        y1 = int(height * 0.66)
        y2 = int(height * 0.42)
        adb("shell", "input", "swipe", "300", str(y1), "300",
            str(y2), "350")
        time.sleep(1.0)
    screenshot("FAIL-scroll-drawer")
    raise AssertionError(f"target drawer tidak terjangkau: {desc or text or contains}")


def open_settings_row(row_text, settings_text=None):
    # Menu Pengaturan/Jalur internet adalah baris di drawer \u2630
    # ramping. Buka drawer (menutup hub bila terbuka), scroll
    # bila baris di bawah lipatan.
    row = scroll_drawer_until(text=row_text)
    xml = dump_ui()
    assert row.get("clickable") == "true", f"baris {row_text} tidak clickable"
    assert_within_screen(xml, f"drawer sebelum {row_text}")
    for _ in range(4):
        _x, y = bounds_center(row)
        if y <= 1500:
            break
        adb("shell", "input", "swipe", "300", "1400", "300", "600", "300")
        time.sleep(1.2)
        row, _ = wait_for(f"baris drawer {row_text} (scroll)", text=row_text)
    tap_node(row)


def dismiss_anr(xml):
    # Emulator CI kadang memunculkan dialog ANR sistem ("System UI isn't
    # responding") yang menutupi aplikasi. Ketuk Wait, jangan Close app.
    if "isn't responding" in xml or "isn\u2019t responding" in xml:
        wait_btn = find(xml, text="Wait")
        if wait_btn is not None:
            print("[info] dialog ANR sistem, ketuk Wait", flush=True)
            tap_node(wait_btn)
            return True
    return False


def wait_for(label, timeout=30, **kwargs):
    deadline = time.time() + timeout
    anr_extensions = 0
    last_xml = ""
    while time.time() < deadline:
        last_xml = dump_ui()
        if dismiss_anr(last_xml):
            # ANR sistem bukan kegagalan aplikasi, tapi jangan loop selamanya.
            if anr_extensions < 5:
                deadline += 20
                anr_extensions += 1
            continue
        node = find(last_xml, **kwargs)
        if node is not None:
            print(f"[ok] ketemu: {label}", flush=True)
            return node, last_xml
        time.sleep(1.5)
    save_debug(label)
    raise AssertionError(f"timeout menunggu: {label} ({kwargs})")


def save_debug(tag):
    safe = re.sub(r"[^A-Za-z0-9_-]+", "-", tag)[:60]
    try:
        screenshot(f"FAIL-{safe}")
        with open(os.path.join(OUT, f"FAIL-{safe}.xml"), "w") as f:
            f.write(dump_ui())
        with open(os.path.join(OUT, "logcat.txt"), "w") as f:
            f.write(adb("logcat", "-d", "-t", "3000"))
    except Exception as e:  # debug tidak boleh menutupi error asli
        print(f"[warn] save_debug gagal: {e}", flush=True)


def assert_no_crash():
    log = adb("logcat", "-d", "-t", "4000")
    with open(os.path.join(OUT, "logcat.txt"), "w") as f:
        f.write(log)
    # FATAL untuk package kita: cek blok prosesnya.
    if "FATAL EXCEPTION" in log and f"Process: {PKG}" in log:
        save_debug("crash")
        raise AssertionError("FATAL EXCEPTION untuk Muse Deck di logcat")
    print("[ok] tidak ada crash Muse Deck di logcat", flush=True)


def dummy_conf():
    priv = base64.b64encode(bytes(range(32))).decode()
    pub = base64.b64encode(bytes(range(32, 64))).decode()
    return (
        "[Interface]\n"
        f"PrivateKey = {priv}\n"
        "Address = 10.7.0.2/32\n"
        "DNS = 1.1.1.1\n"
        "\n"
        "[Peer]\n"
        f"PublicKey = {pub}\n"
        "AllowedIPs = 0.0.0.0/0\n"
        "Endpoint = 203.0.113.10:51820\n"
        "PersistentKeepalive = 25\n"
    )


def launch():
    adb("shell", "am", "start", "-n", f"{PKG}/com.musedeck.app.MainActivity",
        "--ez", "musedeck_test_no_home", "true")
    time.sleep(4)


def type_slow(text):
    # adb input text sekaligus kadang menggandakan/menelan karakter
    # di emulator CI (terbukti "tees@example.com"). Ketik per karakter.
    for ch in text:
        adb("shell", "input", "text", ch)
        time.sleep(0.09)


def launch_autofill_test():
    # Halaman uji autofill email hanya ada di build debug.
    adb("shell", "am", "force-stop", PKG)
    time.sleep(1)
    adb("shell", "am", "start", "-n", f"{PKG}/com.musedeck.app.MainActivity",
        "--ez", "musedeck_test_no_home", "true",
        "--ez", "musedeck_test_autofill", "true")
    time.sleep(4)


def launch_artifact_test():
    # Halaman artifact-like lokal hanya ada di build debug.
    adb("shell", "am", "force-stop", PKG)
    time.sleep(1)
    adb("shell", "am", "start", "-n", f"{PKG}/com.musedeck.app.MainActivity",
        "--ez", "musedeck_test_no_home", "true",
        "--ez", "musedeck_test_artifact", "true")
    time.sleep(4)


def launch_media_test():
    # Halaman uji getUserMedia hanya ada di build debug. Force-stop dulu:
    # activity singleTop tidak membaca extra baru saat masih hidup.
    adb("shell", "am", "force-stop", PKG)
    time.sleep(1)
    adb("shell", "am", "start", "-n", f"{PKG}/com.musedeck.app.MainActivity",
        "--ez", "musedeck_test_no_home", "true",
        "--es", "musedeck_test_media", "audio")
    time.sleep(4)


def wait_test_result(timeout=40, contains=None):
    deadline = time.time() + timeout
    while time.time() < deadline:
        xml = dump_ui()
        if dismiss_anr(xml):
            continue
        for n in nodes(xml):
            t = n.get("text", "")
            if (t.startswith("HASIL TES:") and "menunggu" not in t
                    and (contains is None or contains in t)):
                print(f"[ok] hasil tes media: {t}", flush=True)
                return t
        time.sleep(1.5)
    save_debug("hasil-tes-media")
    raise AssertionError("timeout menunggu HASIL TES media")


def simulate_whats_new_upgrade():
    """Pengguna lama hasil update: data ada, penanda "Yang baru"
    masih versi lama. Build debug debuggable, jadi shared_prefs
    bisa dibaca/ditulis via run-as; ini meniru keadaan sesudah
    update dari v0.3.7 tanpa memasang APK lama."""
    adb("shell", "am", "force-stop", PKG)
    time.sleep(1)
    xml = adb("shell", "run-as", PKG, "cat",
              "shared_prefs/musedeck.xml")
    assert "whatsNewSeenVersion" in xml, \
        "penanda whatsNewSeenVersion tidak ada di prefs (run-as gagal?)"
    new_xml, n = re.subn(
        r'(<string name="whatsNewSeenVersion">)[^<]*(</string>)',
        r"\g<1>0.3.7\g<2>", xml)
    assert n == 1 and "0.3.7" in new_xml, "gagal menurunkan penanda Yang baru"
    result = subprocess.run(
        ["adb", "shell",
         f"run-as {PKG} sh -c 'cat > shared_prefs/musedeck.xml'"],
        input=new_xml.encode(), capture_output=True, timeout=60)
    assert result.returncode == 0, \
        f"tulis prefs gagal: {result.stderr.decode('utf-8', 'replace')}"
    check = adb("shell", "run-as", PKG, "cat",
                "shared_prefs/musedeck.xml")
    assert ">0.3.7<" in check, "penanda Yang baru tidak jadi 0.3.7"
    print("[ok] simulasi update: whatsNewSeenVersion=0.3.7",
          flush=True)


def main():
    if APK:
        print(adb("install", "-r", APK), flush=True)
    adb("shell", "pm", "clear", PKG)
    # Config dummy ke Download + Documents (SAF picker membaca keduanya).
    with open("/tmp/musedeck-dummy.conf", "w") as f:
        f.write(dummy_conf())
    adb("push", "/tmp/musedeck-dummy.conf", "/sdcard/Download/musedeck-dummy.conf")
    adb("shell", "mkdir", "-p", "/sdcard/Documents")
    adb("push", "/tmp/musedeck-dummy.conf", "/sdcard/Documents/musedeck-dummy.conf")

    time.sleep(20)  # biarkan SystemUI emulator CI tenang dulu
    launch()
    screenshot("language-picker")
    # Install baru (data dibersihkan): layar pilih bahasa besar dulu,
    # sebelum UI utama. Emulator berbahasa English, tapi kedua pilihan
    # harus tampil dan bisa dipilih.
    wait_for("layar pilih bahasa", contains="Pilih bahasa")
    wait_for("pilihan English", text="English")
    node, _ = wait_for("pilihan Bahasa Indonesia", text="Bahasa Indonesia")
    tap_node(node)
    # Tour 6 langkah dalam bahasa terpilih, di atas UI NYATA:
    # 1 ☰+lonceng (layar utama), 2-4 hub akun full-screen,
    # 5 switch VPN + 6 Pengaturan (drawer ramping).
    wait_for("tour langkah 1", contains="Langkah 1 dari 6")
    wait_for("tour menunjuk tombol menu", contains="Tombol menu")
    wait_for("tour: tombol hamburger nyata terlihat", text="\u2630")
    wait_for("tour: lonceng keputusan terlihat", text="\U0001f514")
    assert not hub_open(), "langkah 1 tour: hub harus tertutup"
    assert not drawer_open(), "langkah 1 tour: drawer harus tertutup"
    screenshot("tour-step-1-menu-bell")
    node, _ = wait_for("tombol Lanjut tour", text="Lanjut")
    tap_node(node)
    wait_for("tour langkah 2", contains="Langkah 2 dari 6")
    wait_for("tour langkah 2: hub full-screen", text="Akun (1)")
    wait_for("tour langkah 2: baris akun di hub", text="Akun 1")
    wait_for("tour langkah 2: toggle Ringkas", text="Ringkas")
    wait_for("tour langkah 2: chip Semua", text="Semua 1")
    assert hub_open(), "langkah 2 tour: hub harus terbuka"
    assert find(dump_ui(), text="Jalur internet") is None, \
        "langkah 2 tour: drawer harus tertutup di belakang hub"
    screenshot("tour-step-2-hub")
    node, _ = wait_for("tombol Kembali tour", text="Kembali")
    tap_node(node)
    wait_for("tour kembali langkah 1", contains="Langkah 1 dari 6")
    assert not hub_open(), "Kembali ke langkah 1: hub harus menutup"
    node, _ = wait_for("tombol Lanjut tour (lagi)", text="Lanjut")
    tap_node(node)
    wait_for("tour langkah 2 lagi", contains="Langkah 2 dari 6")
    assert hub_open(), "langkah 2 lagi: hub harus terbuka lagi"
    node, _ = wait_for("tombol Lanjut ke 3", text="Lanjut")
    tap_node(node)
    wait_for("tour langkah 3", contains="Langkah 3 dari 6")
    wait_for("tour langkah 3: + Tambah akun di hub",
             text="+ Tambah akun")
    wait_for("tour langkah 3: menu akun di baris hub",
             desc="Menu akun Akun 1")
    assert hub_open(), "langkah 3 tour: hub harus terbuka"
    screenshot("tour-step-3-add-account")
    node, _ = wait_for("tombol Lanjut ke 4", text="Lanjut")
    tap_node(node)
    wait_for("tour langkah 4", contains="Langkah 4 dari 6")
    wait_for("tour langkah 4: chip Perlu keputusan",
             contains="Perlu keputusan")
    wait_for("tour langkah 4: diduga macet itu dugaan",
             contains="diduga macet")
    wait_for("tour langkah 4: persetujuan hanya di halaman akun",
             contains="Persetujuan hanya bisa diklik di halaman")
    assert hub_open(), "langkah 4 tour: hub harus terbuka"
    screenshot("tour-step-4-radar-inbox")
    node, _ = wait_for("tombol Lanjut ke 5", text="Lanjut")
    tap_node(node)
    wait_for("tour langkah 5", contains="Langkah 5 dari 6")
    wait_for("tour langkah 5: switch VPN", text="VPN", cls="Switch")
    wait_for("tour langkah 5: Jalur internet drawer",
             text="Jalur internet")
    assert not hub_open(), "langkah 5 tour: hub harus menutup"
    assert drawer_open(), "langkah 5 tour: drawer harus terbuka"
    screenshot("tour-step-5-vpn-switch")
    node, _ = wait_for("tombol Lanjut ke 6", text="Lanjut")
    tap_node(node)
    wait_for("tour langkah 6", contains="Langkah 6 dari 6")
    wait_for("tour langkah 6: Pengaturan", text="Pengaturan")
    assert not hub_open(), "langkah 6 tour: hub harus tertutup"
    assert drawer_open(), "langkah 6 tour: drawer harus terbuka"
    screenshot("tour-step-6-settings")
    node, _ = wait_for("tombol Selesai tour", text="Selesai")
    tap_node(node)
    print("[ok] pilih bahasa + tour 6 langkah di UI nyata jalan",
          flush=True)
    screenshot("launch")
    # Layar utama bersih: bar atas tipis (\u2630 + akun aktif +
    # status VPN ringkas), TANPA daftar akun/panel menu terlihat.
    xml = dump_ui()
    assert find(xml, text="\u2630") is not None, "tombol \u2630 tidak tampil"
    assert find(xml, text="\U0001f514") is not None, \
        "lonceng kotak keputusan tidak tampil di bar atas"
    assert not hub_open(xml), "hub harus tertutup sesudah tour"
    assert not drawer_open(xml), "drawer harus tertutup sesudah tour"
    assert find(xml, text="+ Tambah akun") is None, \
        "daftar akun harus tersembunyi (hub/drawer tertutup)"
    assert find(xml, text="Ringkas") is None, \
        "toggle kepadatan hub tidak boleh tampil di layar utama"
    assert find(xml, text="Jalur internet") is None, \
        "panel Jalur internet tidak boleh tampil di layar utama"
    for clipped in ("Privasi\u2026", "Bahasa\u2026", "Pembaruan\u2026",
                    "Diagnostik\u2026", "Unduhan\u2026", "Notifikasi\u2026",
                    "\u2699 Pengaturan"):
        assert find(xml, text=clipped) is None, f"tombol lama {clipped} masih ada"
    wait_for("akun aktif di bar atas", text="Akun 1")
    wait_for("status VPN ringkas di bar atas", contains="VPN mati")
    assert_within_screen(xml, "layar utama drawer tertutup")
    screenshot("main-screen-drawer-closed")
    print("[ok] layar utama bersih, drawer tertutup", flush=True)

    # Drawer: buka via \u2630, isi lengkap, tutup via ketuk luar,
    # buka lagi, tutup via Back, buka via geser tepi kiri.
    open_drawer()
    for row in ("Akun (1) ›", "+ Tambah akun", "Jalur internet",
                "Impor file .conf", "Pengaturan", "Privasi"):
        wait_for(f"drawer berisi {row}", contains=row)
    xml = dump_ui()
    # Drawer ramping: baris/menu akun TIDAK di drawer lagi.
    assert find(xml, desc="Menu akun") is None, \
        "menu akun masih ada di drawer (harusnya di hub)"
    assert find(xml, text="Ringkas") is None, \
        "toggle kepadatan masih ada di drawer (harusnya di hub)"
    assert find(xml, text="Semua 1") is None, \
        "chip filter masih ada di drawer (harusnya di hub)"
    assert_within_screen(xml, "drawer terbuka")
    screenshot("drawer-open")
    # Pintu drawer -> hub akun full-screen, lalu Back menutup hub.
    open_hub()
    wait_for("hub: judul Akun (1)", text="Akun (1)")
    wait_for("hub: baris Akun 1", text="Akun 1")
    wait_for("hub: menu akun di baris", desc="Menu akun Akun 1")
    for chip in ("Semua 1", "Bangun 1", "Tidur 0", "Pin 0",
                 "Bekerja 0", "Perlu keputusan 0"):
        wait_for(f"hub: chip {chip}", text=chip)
    wait_for("hub: toggle Nyaman", text="Nyaman")
    wait_for("hub: toggle Ringkas", text="Ringkas")
    wait_for("hub: urutan", contains="Urut:")
    wait_for("hub: tidur massal", contains="Tidurkan tampil")
    wait_for("hub: bangun massal", contains="Bangunkan tampil")
    wait_for("hub: + Tambah akun", text="+ Tambah akun")
    xml = dump_ui()
    assert find(xml, cls="EditText") is not None, \
        "hub: kolom cari akun tidak ada"
    assert find(xml, text="Jalur internet") is None, \
        "hub full-screen: drawer harus tertutup"
    screenshot("hub-open")
    adb("shell", "input", "keyevent", "4")  # BACK menutup hub
    time.sleep(1.2)
    assert not hub_open(), "Back tidak menutup hub"
    wait_for("kembali ke utama sesudah Back dari hub", text="\u2630")
    print("[ok] hub full-screen dari pintu drawer, Back menutup",
          flush=True)
    open_drawer()
    # Baris Pengaturan bawah lipatan: scroll drawer, semua utuh.
    for _ in range(4):
        adb("shell", "input", "swipe", "300", "1400", "300", "600", "300")
        time.sleep(1.0)
        if find(dump_ui(), text="Ulangi tour") is not None:
            break
    for row in ("Tes kebocoran", "Bahasa", "Pembaruan", "Diagnostik",
                "Unduhan", "Notifikasi", "Ulangi tour"):
        wait_for(f"drawer berisi {row}", contains=row)
    assert_within_screen(dump_ui(), "drawer terbuka (scroll)")
    screenshot("drawer-open-scrolled")
    print("[ok] drawer ramping berisi pintu hub+VPN+Pengaturan",
          flush=True)
    adb("shell", "input", "tap", str(screen_width() - 40), "900")
    time.sleep(1.2)
    assert not drawer_open(), "ketuk luar tidak menutup drawer"
    print("[ok] ketuk luar menutup drawer", flush=True)
    open_drawer()
    close_drawer()
    print("[ok] Back menutup drawer", flush=True)
    # Geser dari dekat tepi kiri (bukan 0px: itu gestur Back sistem
    # Android yang melempar aplikasi ke latar).
    adb("shell", "input", "swipe", "40", "900", "700", "900", "500")
    time.sleep(1.5)
    if drawer_open():
        print("[ok] geser tepi kiri membuka drawer", flush=True)
        screenshot("drawer-edge-swipe")
        close_drawer()
    else:
        print("[info] geser tepi tidak membuka drawer di emulator "
              "(gestur sistem); tombol \u2630 tetap jalur utama",
              flush=True)
        if find(dump_ui(), text="\u2630") is None:
            launch()  # gestur sistem melempar ke home; kembali lagi
            wait_for("kembali ke aplikasi sesudah gestur tepi",
                     text="\u2630")

    # --- bar bawah: semua tombol bisa diklik nyata ---
    for desc in ("Kembali ke halaman sebelumnya",
                 "Maju ke halaman berikutnya",
                 "Muat ulang halaman", "Ke beranda Muse"):
        node, _ = wait_for(f"tombol bawah {desc}", desc=desc)
        assert node.get("clickable") == "true", f"{desc} tidak clickable"
        tap_node(node)
        wait_for("tetap di layar utama", text="\u2630")
    print("[ok] bar bawah back/forward/reload/home bisa diklik", flush=True)
    # Beranda memuat muse.ai asli: halaman login harus terbaca
    # "Belum login" di baris akun (bukti bug HP fisik beres),
    # bukan "Sudah login".
    open_hub()
    wait_for("status Belum login di halaman login asli",
             contains="Belum login", timeout=40)
    screenshot("hub-login-page-belum-login")
    close_hub()
    print("[ok] halaman login asli -> status Belum login", flush=True)

    # --- tambah akun ---
    for attempt in range(3):
        open_drawer()
        node, _ = wait_for("tombol + Tambah akun", text="+ Tambah akun")
        tap_node(node)
        try:
            wait_for("dialog Tambah akun", text="Tambah akun", timeout=10)
            break
        except AssertionError:
            if attempt == 2:
                raise
            print("[info] dialog Tambah akun belum tampil, ketuk lagi",
                  flush=True)
    screenshot("add-account-dialog")
    node, _ = wait_for("tombol Tambah", text="Tambah")
    tap_node(node)
    wait_for("akun aktif Akun 2 di bar atas", text="Akun 2")
    screenshot("account-added")
    print("[ok] tambah akun jalan", flush=True)

    # --- import .conf dummy via SAF (Pengaturan -> Impor file .conf) ---
    open_settings_row("Impor file .conf")
    time.sleep(2)
    screenshot("saf-picker")
    # File mungkin langsung di Recent, atau perlu buka root Downloads/Documents.
    found = None
    for attempt in range(10):
        xml = dump_ui()
        found = find(xml, contains="musedeck-dummy")
        if found is not None:
            break
        root_btn = (
            find(xml, desc="Show roots")
            or find(xml, text="Downloads")
            or find(xml, text="Documents")
            or find(xml, desc="Open navigation drawer")
        )
        if root_btn is None:
            # Picker mungkin masih memuat; beri waktu, jangan langsung gagal.
            time.sleep(2)
            continue
        tap_node(root_btn)
        time.sleep(1.5)
        xml = dump_ui()
        target = find(xml, text="Downloads") or find(xml, text="Documents")
        if target is not None and find(xml, contains="musedeck-dummy") is None:
            tap_node(target)
            time.sleep(1.5)
    if found is None:
        xml = dump_ui()
        found = find(xml, contains="musedeck-dummy")
    if found is None:
        save_debug("saf-file-tidak-ketemu")
        raise AssertionError("musedeck-dummy.conf tidak tampil di SAF picker")
    tap_node(found)
    wait_for("dialog Nama profil VPN", text="Nama profil VPN")
    screenshot("import-name-dialog")
    node, _ = wait_for("tombol Simpan", text="Simpan")
    tap_node(node)
    time.sleep(3)
    screenshot("after-save-profile")
    # Profil terpilih tampil di baris Kelola profil VPN di drawer.
    scroll_drawer_until(contains="terpilih: musedeck-dummy")
    print("[ok] profil terpilih tampil di drawer", flush=True)
    screenshot("drawer-profile-selected")
    node, _ = wait_for("baris Kelola profil VPN",
                       contains="Kelola profil VPN")
    tap_node(node)
    wait_for("dialog Profil VPN", text="Profil VPN")
    screenshot("manage-profiles")
    node, _ = wait_for("tombol Tutup profil", text="Tutup")
    tap_node(node)
    screenshot("profile-imported")
    print("[ok] import .conf dummy jalan", flush=True)

    # --- privacy isolation + tes kebocoran ---
    open_settings_row("Privasi")
    wait_for("dialog Privasi", contains="Privasi / isolasi")
    screenshot("privacy-dialog")
    adb("shell", "input", "keyevent", "4")  # BACK dari pengaturan
    time.sleep(1.2)
    wait_for("kembali ke utama sesudah Back dari Privasi", text="\u2630")
    print("[ok] Back dari dialog Privasi kembali ke utama", flush=True)
    open_settings_row("Tes kebocoran")
    wait_for("hasil tes kebocoran", contains="IP publik yang terlihat", timeout=30)
    wait_for("gps diblokir di tes", contains="Lokasi GPS: diblokir")
    screenshot("leak-test")
    node, _ = wait_for("tombol Tutup tes", text="Tutup")
    tap_node(node)
    print("[ok] privacy isolation + tes kebocoran tampil", flush=True)

    # --- nyalakan VPN: consent -> connecting -> failed fail-closed ---
    # Switch VPN di bawah lipatan drawer: scroll sampai baris
    # Impor terlihat, switch tepat di atasnya.
    scroll_drawer_until(text="Impor file .conf")
    xml = dump_ui()
    # BUKAN `or`: Element daun bernilai falsy, fallback akan
    # mengambil switch akun pertama (bug terbukti di CI).
    switch = find(xml, text="VPN", cls="Switch")
    if switch is None:
        switch = find(xml, desc="Saklar VPN")
    if switch is None:
        save_debug("switch-vpn-tidak-ketemu")
        raise AssertionError("switch VPN tidak ketemu")
    for _attempt in range(3):
        tap_node(switch, x_frac=0.85)
        time.sleep(2)
        xml = dump_ui()
        now = find(xml, text="VPN", cls="Switch")
        if (now is not None and now.get("checked") == "true") or \
                find(xml, contains="Menyambung VPN") is not None or \
                find(xml, text="OK") is not None:
            break
        switch = now or switch
        print("[info] switch VPN belum berubah, ketuk lagi", flush=True)
    # Dialog consent sistem bisa lambat tampil di emulator CI: tunggu.
    consent_ok = None
    for _ in range(25):
        xml = dump_ui()
        # Catatan: ElementTree Element tanpa anak bernilai falsy, jadi
        # rantai `find(...) or find(...)` akan melewatkan tombol daun.
        for label in ("OK", "Allow", "Izinkan"):
            consent_ok = find(xml, text=label)
            if consent_ok is not None:
                break
        if consent_ok is not None:
            break
        if find(xml, contains="Menyambung VPN") is not None:
            break
        time.sleep(1.5)
    screenshot("vpn-consent")
    if consent_ok is not None:
        tap_node(consent_ok)
        print("[ok] consent VpnService disetujui", flush=True)
    else:
        print("[info] dialog consent tidak tampil (mungkin sudah pernah disetujui)", flush=True)
    wait_for("status Menyambung VPN", contains="Menyambung VPN", timeout=20)
    screenshot("vpn-connecting")
    # Endpoint dummy tidak akan pernah menjawab: harus berakhir FAILED
    # fail-closed (overlay + status jujur), bukan crash/bocor/connected palsu.
    wait_for("status VPN gagal fail-closed", contains="VPN gagal", timeout=60)
    wait_for("overlay trafik diblokir", contains="diblokir", timeout=10)
    screenshot("vpn-failed-blocked")
    print("[ok] VPN endpoint dummy -> gagal fail-closed, UI jujur", flush=True)
    assert_no_crash()
    # Tombol Coba lagi di overlay benar-benar menyambung ulang
    # (dan gagal lagi dengan jujur, endpoint dummy tetap mati).
    close_drawer()
    node, _ = wait_for("tombol Coba lagi overlay", text="Coba lagi")
    tap_node(node)
    wait_for("retry: menyambung lagi", contains="Menyambung VPN", timeout=20)
    wait_for("retry: gagal lagi fail-closed", contains="VPN gagal",
             timeout=60)
    screenshot("vpn-retry-failed-blocked")
    print("[ok] Coba lagi VPN klik nyata -> sambung ulang -> gagal jujur",
          flush=True)

    # --- matikan VPN -> Direct ---
    close_drawer()
    xml = dump_ui()
    off = find(xml, text="Matikan VPN")
    if off is not None:
        tap_node(off)
    else:
        switch = find(xml, cls="Switch")
        tap_node(switch, x_frac=0.92)
    wait_for("kembali VPN mati", contains="VPN mati", timeout=20)
    screenshot("vpn-off-direct")
    print("[ok] matikan VPN -> Direct", flush=True)

    # --- persistensi: force-stop + launch lagi ---
    adb("shell", "am", "force-stop", PKG)
    time.sleep(1)
    launch()
    screenshot("relaunch")
    wait_for("Akun 2 persisten (bar atas)", text="Akun 2")
    scroll_drawer_until(contains="terpilih: musedeck-dummy")
    print("[ok] profil persisten di drawer", flush=True)
    close_drawer()
    open_hub()
    wait_for("Akun 1 persisten di hub", text="Akun 1")
    wait_for("Akun 2 persisten di hub", text="Akun 2")
    close_hub()
    wait_for("status tetap Direct setelah restart", contains="VPN mati")
    print("[ok] akun + profil persisten setelah force-stop/restart", flush=True)
    assert_no_crash()

    # --- bahasa tampilan: onboarding tidak tampil lagi, ganti langsung ---
    xml = dump_ui()
    assert find(xml, contains="Pilih bahasa") is None, \
        "onboarding tampil lagi setelah restart"
    open_settings_row("Bahasa")
    wait_for("dialog Bahasa tampilan", contains="Bahasa tampilan")
    screenshot("language-dialog")
    node, _ = wait_for("pilihan English di dialog", text="English")
    tap_node(node)
    wait_for("UI English: VPN off", contains="VPN off")
    scroll_drawer_until(text="Internet route")
    scroll_drawer_until(text="Replay the tour")
    print("[ok] UI English: drawer Internet route + Settings rows",
          flush=True)
    open_hub()
    wait_for("hub English: Accounts (2)", text="Accounts (2)")
    wait_for("hub English: Comfortable", text="Comfortable")
    wait_for("hub English: Compact", text="Compact")
    wait_for("hub English: chip All", text="All 2")
    wait_for("hub English: chip Needs decision",
             contains="Needs decision")
    screenshot("hub-english")
    close_hub()
    screenshot("ui-english")
    print("[ok] ganti bahasa ke English langsung tanpa restart", flush=True)
    open_settings_row("Language")
    wait_for("dialog Display language", contains="Display language")
    node, _ = wait_for("pilihan Bahasa Indonesia di dialog",
                       text="Bahasa Indonesia")
    tap_node(node)
    wait_for("UI Indonesia lagi", contains="VPN mati")
    print("[ok] ganti kembali ke Bahasa Indonesia langsung", flush=True)

    # --- putar ulang tour dari drawer, lalu Lewati ---
    open_settings_row("Ulangi tour")
    wait_for("tour ulang langkah 1", contains="Langkah 1 dari 6")
    screenshot("tour-replay-step-1")
    node, _ = wait_for("tombol Lewati tour ulang", text="Lewati")
    tap_node(node)
    wait_for("kembali ke UI utama setelah Lewati", text="\u2630")
    assert not drawer_open(), "drawer harus tertutup sesudah tour"
    assert not hub_open(), "hub harus tertutup sesudah tour"
    print("[ok] tour diputar ulang dari drawer, Lewati jalan", flush=True)
    assert_no_crash()

    # --- "Yang baru" pengguna lama hasil update: sekali saja ---
    simulate_whats_new_upgrade()
    launch()
    wait_for("yang baru langkah 1", contains="Langkah 1 dari 3",
             timeout=40)
    wait_for("yang baru: hub full-screen",
             contains="Yang baru: hub akun full-screen")
    wait_for("yang baru langkah 1: hub terbuka", text="Akun (2)")
    assert hub_open(), "yang baru langkah 1: hub harus terbuka"
    screenshot("whatsnew-step-1-hub")
    node, _ = wait_for("tombol Lanjut yang baru", text="Lanjut")
    tap_node(node)
    wait_for("yang baru langkah 2", contains="Langkah 2 dari 3")
    wait_for("yang baru: radar + lonceng",
             contains="Titik radar + lonceng keputusan")
    wait_for("yang baru: diduga macet itu dugaan",
             contains="diduga macet")
    wait_for("yang baru: persetujuan hanya di halaman akun",
             contains="Persetujuan tetap hanya bisa diklik di")
    wait_for("yang baru: kuota tidak ditampilkan",
             contains="kuota tidak")
    assert hub_open(), "yang baru langkah 2: hub harus terbuka"
    screenshot("whatsnew-step-2-radar")
    node, _ = wait_for("tombol Lanjut yang baru ke 3", text="Lanjut")
    tap_node(node)
    wait_for("yang baru langkah 3", contains="Langkah 3 dari 3")
    wait_for("yang baru: itu saja", text="Itu saja")
    assert not hub_open(), "yang baru langkah 3: hub harus menutup"
    assert not drawer_open(), \
        "yang baru langkah 3: drawer harus tertutup"
    screenshot("whatsnew-step-3-menu")
    node, _ = wait_for("tombol Selesai yang baru", text="Selesai")
    tap_node(node)
    wait_for("kembali ke UI utama sesudah Yang baru", text="\u2630")
    assert not hub_open() and not drawer_open(), \
        "hub/drawer harus tertutup sesudah Yang baru"
    print("[ok] Yang baru 3 langkah jalan untuk pengguna lama",
          flush=True)
    # Sekali saja: restart tidak memunculkannya lagi, akun utuh.
    adb("shell", "am", "force-stop", PKG)
    time.sleep(1)
    launch()
    wait_for("Akun 2 sesudah restart Yang baru", text="Akun 2")
    time.sleep(3)  # beri kesempatan tour terlambat muncul (tidak boleh)
    xml = dump_ui()
    assert find(xml, contains="Langkah 1 dari 3") is None, \
        "Yang baru tampil lagi sesudah Selesai+restart"
    assert find(xml, contains="Yang baru:") is None, \
        "kartu Yang baru tampil lagi sesudah Selesai+restart"
    print("[ok] Yang baru hanya sekali, tidak tampil lagi", flush=True)
    assert_no_crash()

    # --- hub akun ringkas satu mode + email login per akun ---
    open_hub()
    wait_for("hub: header akun", text="Akun (2)")
    wait_for("hub: baris Akun 1", text="Akun 1")
    wait_for("hub: baris Akun 2", text="Akun 2")
    wait_for("hub: switch On", text="On")
    for chip in ("Semua 2", "Bangun 2", "Tidur 0", "Pin 0",
                 "Bekerja 0", "Perlu keputusan 0"):
        wait_for(f"hub: chip {chip}", text=chip)
    xml = dump_ui()
    assert find(xml, text="Grid") is None, "tombol Grid harus sudah hilang"
    screenshot("hub-account-list")
    print("[ok] hub akun ringkas satu mode, tanpa Grid", flush=True)
    # Bawaan ultra-compact: baris Ringkas (~44dp) tanpa disentuh.
    height_dp = hub_row_height_dp("Akun 1,")
    assert height_dp <= 50, \
        f"bawaan harus Ringkas, baris {height_dp:.1f}dp"
    print(f"[ok] bawaan Ringkas: baris {height_dp:.1f}dp", flush=True)
    # Toggle Nyaman: baris lega, dan pilihan awet restart.
    node, _ = wait_for("toggle Nyaman", text="Nyaman")
    tap_node(node)
    time.sleep(1)
    height_dp = hub_row_height_dp("Akun 1,")
    assert height_dp >= 54, \
        f"Nyaman harus lega, baris {height_dp:.1f}dp"
    print(f"[ok] toggle Nyaman: baris {height_dp:.1f}dp", flush=True)
    close_hub()
    time.sleep(2)  # prefs apply() async: beri waktu flush ke disk
    adb("shell", "am", "force-stop", PKG)
    time.sleep(1)
    launch()
    wait_for("Akun 2 sesudah restart kepadatan", text="Akun 2")
    open_hub()
    height_dp = hub_row_height_dp("Akun 1,")
    assert height_dp >= 54, \
        f"pilihan Nyaman tidak awet restart: {height_dp:.1f}dp"
    print("[ok] pilihan Nyaman awet restart (tidak ditimpa bawaan)",
          flush=True)
    node, _ = wait_for("toggle Ringkas", text="Ringkas")
    tap_node(node)
    time.sleep(1)
    height_dp = hub_row_height_dp("Akun 1,")
    assert height_dp <= 50, \
        f"kembali Ringkas gagal: baris {height_dp:.1f}dp"
    print(f"[ok] kembali Ringkas: baris {height_dp:.1f}dp", flush=True)
    # Lonceng = kotak keputusan: catatan persetujuan + kosong jujur.
    close_hub()
    node, _ = wait_for("lonceng kotak keputusan", text="\U0001f514")
    tap_node(node)
    wait_for("kotak keputusan: catatan persetujuan",
             contains="Persetujuan hanya bisa diklik di halaman")
    wait_for("kotak keputusan: kosong jujur",
             contains="Tidak ada akun yang menunggu keputusan")
    assert hub_open(), "lonceng harus membuka hub kotak keputusan"
    screenshot("hub-decision-inbox")
    node, _ = wait_for("chip Semua dari kotak keputusan",
                       text="Semua 2")
    tap_node(node)
    wait_for("kembali semua akun di hub", text="Akun 1")
    print("[ok] lonceng kotak keputusan + catatan persetujuan",
          flush=True)
    tap_desc("Menu akun Akun 2")
    wait_for("menu akun tampil", text="Info akun")
    screenshot("account-menu")
    node, _ = wait_for("tombol Batal menu akun (screenshot)", text="Batal")
    tap_node(node)

    # --- lebar 360dp + font besar: drawer teks utuh, bisa diklik ---
    adb("shell", "wm", "density", "480")  # 1080px / 480dpi = 360dp
    adb("shell", "settings", "put", "system", "font_scale", "1.3")
    adb("shell", "am", "force-stop", PKG)
    time.sleep(1)
    launch()
    wait_for("layar utama 360dp font besar", text="\u2630")
    wait_for("status VPN ringkas 360dp", contains="VPN mati")
    assert_within_screen(dump_ui(), "layar utama 360dp font 1.3")
    screenshot("main-360dp-font-besar")
    open_drawer()
    for row in ("+ Tambah akun", "Jalur internet", "Impor file .conf"):
        wait_for(f"baris utuh 360dp {row}", contains=row)
    screenshot("drawer-360dp-font-besar-top")
    for row in ("Privasi", "Tes kebocoran"):
        scroll_drawer_until(text=row)
        print(f"[ok] baris utuh 360dp {row}", flush=True)
    assert_within_screen(dump_ui(), "drawer 360dp font 1.3")
    screenshot("drawer-360dp-font-besar")
    # Baris bawah lipatan: geser drawer, harus utuh juga.
    for _ in range(4):
        adb("shell", "input", "swipe", "300", "1400", "300", "600", "300")
        time.sleep(1.2)
        if find(dump_ui(), text="Ulangi tour") is not None:
            break
    for row in ("Unduhan", "Notifikasi", "Ulangi tour"):
        wait_for(f"baris utuh 360dp {row}", text=row)
    assert_within_screen(dump_ui(), "drawer 360dp font 1.3 (scroll)")
    screenshot("drawer-360dp-font-besar-scroll")
    # Hub full-screen 360dp font besar: judul/baris/toggle utuh.
    # (Chip memang scroll horizontal, jadi tanpa assert lebar.)
    open_hub()
    wait_for("hub 360dp: judul", text="Akun (2)")
    wait_for("hub 360dp: baris Akun 1", text="Akun 1")
    wait_for("hub 360dp: Nyaman", text="Nyaman")
    wait_for("hub 360dp: Ringkas", text="Ringkas")
    wait_for("hub 360dp: + Tambah akun", text="+ Tambah akun")
    screenshot("hub-360dp-font-besar")
    close_hub()
    # Baris tetap bisa diklik nyata pada font besar.
    open_settings_row("Bahasa")
    wait_for("dialog Bahasa dari 360dp", contains="Bahasa tampilan")
    node, _ = wait_for("tombol Tutup Bahasa 360dp", text="Tutup")
    tap_node(node)
    adb("shell", "wm", "density", "reset")
    adb("shell", "settings", "put", "system", "font_scale", "1.0")
    adb("shell", "am", "force-stop", PKG)
    time.sleep(1)
    launch()
    wait_for("layar utama normal lagi", text="\u2630")
    print("[ok] 360dp + font besar: teks utuh, drawer+hub bisa diklik",
          flush=True)

    tap_desc("Menu akun Akun 2")
    node, _ = wait_for("menu Email login", text="Email login")
    tap_node(node)
    wait_for("dialog Email login", text="Email login")
    wait_for("dialog email menyebut password tidak disimpan",
             contains="Password tidak pernah")
    screenshot("email-dialog")
    xml = dump_ui()
    edit = find(xml, cls="EditText")
    assert edit is not None, "field email tidak ketemu"
    tap_node(edit)
    type_slow("tes@example.com")
    time.sleep(1)
    # Verifikasi isi field; ulangi sekali bila emulator salah ketik.
    xml = dump_ui()
    edit = find(xml, cls="EditText")
    if edit is None or edit.get("text", "") != "tes@example.com":
        adb("shell", "input", "keycombination", "113", "29")  # Ctrl+A
        time.sleep(0.5)
        type_slow("tes@example.com")
        time.sleep(1)
    adb("shell", "input", "keyevent", "4")  # BACK: sembunyikan keyboard
    time.sleep(1)
    node, _ = wait_for("tombol Simpan email", text="Simpan")
    tap_node(node)
    time.sleep(1.5)
    # Email tersimpan tampil di judul menu akun aktif.
    tap_desc("Menu akun Akun 2")
    wait_for("email tampil di menu akun", contains="tes@example.com")
    screenshot("email-saved")
    node, _ = wait_for("tombol Batal menu akun", text="Batal")
    tap_node(node)
    print("[ok] email login per akun tersimpan", flush=True)

    # --- pembaruan: dialog, cek manual jujur, notifikasi berkala ---
    adb("shell", "pm", "grant", PKG, "android.permission.POST_NOTIFICATIONS")
    open_settings_row("Pembaruan")
    wait_for("dialog Pembaruan versi saat ini", contains="Versi saat ini:")
    wait_for("dialog Pembaruan repo publik", contains="moccalatte/muse-deck")
    screenshot("updates-dialog")
    node, _ = wait_for("notifikasi berkala mati", contains="Notifikasi berkala")
    tap_node(node)
    wait_for("notifikasi berkala nyala", contains="Notifikasi berkala")
    xml = dump_ui()
    assert "✓" in xml, "tanda nyala notifikasi berkala tidak tampil"
    node, _ = wait_for("notifikasi berkala (matikan lagi)",
                       contains="Notifikasi berkala")
    tap_node(node)
    wait_for("dialog pembaruan lagi", contains="Versi saat ini:")
    node, _ = wait_for("tombol Periksa sekarang", text="Periksa sekarang")
    tap_node(node)
    # Repo publik: terbaru/versi baru, atau jujur tidak bisa diakses
    # saat jaringan emulator gagal. Tidak boleh crash dan tidak
    # boleh mengklaim terbaru palsu dari kegagalan akses.
    deadline = time.time() + 40
    outcome = None
    while time.time() < deadline:
        xml = dump_ui()
        if dismiss_anr(xml):
            continue
        for marker in ("tidak bisa diakses", "Sudah versi terbaru",
                       "tersedia", "gagal karena jaringan",
                       "Belum ada rilis"):
            if marker in xml:
                outcome = marker
                break
        if outcome:
            break
        time.sleep(1.5)
    assert outcome, "hasil cek pembaruan tidak tampil"
    print(f"[ok] cek pembaruan manual jujur: {outcome}", flush=True)
    screenshot("update-check-result")
    if outcome == "tersedia":
        node, _ = wait_for("tombol Lewati versi ini",
                           text="Lewati versi ini")
        tap_node(node)
        print("[ok] Lewati versi ini jalan", flush=True)
    else:
        node, _ = wait_for("tombol Tutup hasil pembaruan", text="Tutup")
        tap_node(node)

    # --- diagnostik: laporan tampil tanpa email akun ---
    open_settings_row("Diagnostik")
    wait_for("laporan diagnostik versi", contains="Versi aplikasi:")
    xml = dump_ui()
    assert "tes@example.com" not in xml, \
        "email akun bocor ke laporan diagnostik"
    screenshot("diagnostics-dialog")
    node, _ = wait_for("tombol Tutup diagnostik", text="Tutup")
    tap_node(node)
    print("[ok] diagnostik tampil, tanpa email akun", flush=True)
    assert_no_crash()

    # --- info akun: sesi + kuota jujur tidak dikarang ---
    tap_desc("Menu akun Akun 2")
    node, _ = wait_for("menu Info akun", text="Info akun")
    tap_node(node)
    wait_for("info sesi jujur", contains="diketahui")
    wait_for("info kuota jujur", contains="Kuota/kredit: tidak ditampilkan")
    screenshot("account-info")
    node, _ = wait_for("tombol Tutup info", text="Tutup")
    tap_node(node)
    print("[ok] info akun jujur soal kuota", flush=True)

    # --- cookie sesi: impor terenkripsi, status, hapus ---
    tap_desc("Menu akun Akun 2")
    node, _ = wait_for("menu Cookie sesi", text="Cookie sesi")
    tap_node(node)
    wait_for("peringatan cookie kunci masuk", contains="setara kunci masuk")
    wait_for("cookie awal 0", contains="0 cookie tersimpan")
    screenshot("cookie-dialog")
    node, _ = wait_for("tombol Impor cookie",
                       text="Impor / perbarui cookie")
    tap_node(node)
    wait_for("dialog Impor cookie", text="Impor cookie sesi")
    xml = dump_ui()
    edit = find(xml, cls="EditText")
    assert edit is not None, "field cookie tidak ketemu"
    tap_node(edit)
    type_slow("sesi=abc123")
    time.sleep(1)
    adb("shell", "input", "keyevent", "4")  # BACK: sembunyikan keyboard
    time.sleep(1)
    node, _ = wait_for("tombol Simpan terenkripsi",
                       text="Simpan terenkripsi")
    tap_node(node)
    time.sleep(2)
    tap_desc("Menu akun Akun 2")
    node, _ = wait_for("menu Cookie sesi (tersimpan)", text="Cookie sesi")
    tap_node(node)
    wait_for("cookie tersimpan 1", contains="1 cookie tersimpan")
    xml = dump_ui()
    assert "abc123" not in xml, "nilai cookie tampil di UI"
    screenshot("cookie-stored")
    node, _ = wait_for("tombol Hapus cookie",
                       text="Hapus cookie tersimpan")
    tap_node(node)
    time.sleep(1.5)
    tap_desc("Menu akun Akun 2")
    node, _ = wait_for("menu Cookie sesi (dihapus)", text="Cookie sesi")
    tap_node(node)
    wait_for("cookie kembali 0", contains="0 cookie tersimpan")
    node, _ = wait_for("tombol Tutup cookie", text="Tutup")
    tap_node(node)
    print("[ok] cookie impor/status/hapus, nilai tidak tampil", flush=True)

    # --- unduhan: folder bawaan tampil ---
    open_settings_row("Unduhan")
    wait_for("folder bawaan Downloads", contains="Folder bawaan: Downloads")
    screenshot("downloads-dialog")
    node, _ = wait_for("tombol Tutup unduhan", text="Tutup")
    tap_node(node)
    print("[ok] dialog unduhan tampil", flush=True)

    # --- notifikasi peristiwa: toggle suara ---
    open_settings_row("Notifikasi")
    wait_for("dialog Notifikasi", contains="Notifikasi sistem")
    node, _ = wait_for("toggle suara", contains="Suara notifikasi")
    tap_node(node)
    wait_for("dialog notifikasi lagi", contains="Notifikasi sistem")
    xml = dump_ui()
    # VPN + download bawaan nyala, suara baru dinyalakan: 3 tanda.
    assert xml.count("✓") >= 3, "tanda toggle notifikasi tidak lengkap"
    screenshot("notifications-dialog")
    node, _ = wait_for("toggle suara (matikan)", contains="Suara notifikasi")
    tap_node(node)
    wait_for("dialog notifikasi akhir", contains="Notifikasi sistem")
    node, _ = wait_for("tombol Tutup notifikasi", text="Tutup")
    tap_node(node)
    print("[ok] toggle notifikasi peristiwa + suara jalan", flush=True)
    assert_no_crash()

    # --- autofill email di halaman uji (origin muse.ai, debug) ---
    launch_autofill_test()
    result = wait_test_result(contains="autofill=")
    screenshot("autofill-result")
    assert "autofill=email-filled" in result, \
        f"email tidak terisi otomatis: {result}"
    assert "password=empty" in result, \
        f"field password ikut terisi: {result}"
    # Halaman form login = status akun "Belum login", bukan
    # "Sudah login" (bug HP fisik).
    open_hub()
    wait_for("status Belum login di form login", text="Belum login · baru saja",
             timeout=15)
    screenshot("hub-login-status-belum-login")
    close_hub()
    print("[ok] autofill email terisi, password kosong", flush=True)
    assert_no_crash()

    # --- artifact-like: render/tombol/storage/download/permission ---
    # Akun aktif Akun 2: storage fresh, lalu Akun 1 juga fresh
    # (isolasi per akun), kembali Akun 2 existing (persisten).
    launch_artifact_test()
    result = wait_test_result(contains="artifact=")
    screenshot("artifact-result")
    for marker in ("artifact=render-ok", "button=clicked",
                   "storage=fresh", "download-link=present",
                   "external-link=present", "rtc=blocked",
                   "route=direct"):
        assert marker in result, f"artifact {marker} gagal: {result}"
    assert "perm=prompt" in result or "perm=granted" in result, \
        f"permission query artifact aneh: {result}"
    print(f"[ok] artifact render/tombol/permission/route: {result}",
          flush=True)
    wait_for("download artifact dimulai",
             contains="download-started:artifact-download.txt", timeout=20)
    print("[ok] artifact download listener jalan", flush=True)
    # Download media fatal: file NYATA di folder Downloads dengan
    # nama+ekstensi benar, magic bytes cocok, duplikat tidak menimpa,
    # nama generik tidak jadi download.bin.
    expected_media = {
        "artifact-download.txt": b"artifact",
        "muse-test-photo.png": b"\x89PNG",
        "muse-test-photo (1).png": b"\x89PNG",
        "muse-test-photo.jpg": b"\xff\xd8\xff",
        "muse-test-video.mp4": b"ftyp",
        "muse-test-doc.pdf": b"%PDF-",
        "muse-test-archive.zip": b"PK\x03\x04",
        "muse-test-audio.wav": b"RIFF",
        "muse-test-notes.txt": b"catatan",
        "muse-test-data.json": b'{"muse"',
        "muse-test-table.csv": b"nama,nilai",
        "muse-test-artifact.html": b"<!doctype html>",
    }
    # Foto -> Pictures/Muse Deck, video -> Movies/Muse Deck
    # (Galeri), file lain -> Downloads.
    def media_dir(name):
        if name.endswith((".png", ".jpg")):
            return "/sdcard/Pictures/Muse Deck"
        if name.endswith(".mp4"):
            return "/sdcard/Movies/Muse Deck"
        return "/sdcard/Download"
    deadline = time.time() + 90
    names = set()
    generic = []
    while time.time() < deadline:
        names = set()
        for folder in ("/sdcard/Download",
                       "/sdcard/Pictures/Muse Deck",
                       "/sdcard/Movies/Muse Deck"):
            listing = adb("shell", f"ls '{folder}' 2>/dev/null")
            names.update(listing.splitlines())
        generic = [n for n in names
                   if n.startswith("muse-image-") and n.endswith(".png")]
        if all(name in names for name in expected_media) and generic:
            break
        time.sleep(3)
    assert "download.bin" not in names, \
        f"download.bin muncul: {sorted(names)}"
    generic = sorted(generic)
    assert generic, f"nama generik tidak jadi muse-image-*.png: {sorted(names)}"
    expected_media[generic[0]] = b"\x89PNG"
    dl_dir = os.path.join(OUT, "downloads")
    os.makedirs(dl_dir, exist_ok=True)
    for name, magic in sorted(expected_media.items()):
        assert name in names, \
            f"file download {name} tidak ada: {sorted(names)}"
        local = os.path.join(dl_dir, name)
        adb("pull", f"{media_dir(name)}/{name}", local)
        with open(local, "rb") as fh:
            head = fh.read(16)
        size = os.path.getsize(local)
        assert size > 0, f"{name} kosong"
        if name.endswith(".mp4"):
            assert head[4:8] == magic, f"{name} magic salah: {head!r}"
        else:
            assert head.startswith(magic), \
                f"{name} magic salah: {head!r}"
        print(f"[ok] download {name} di {media_dir(name)}: "
              f"{size} byte, magic={head[:8].hex()}", flush=True)
    screenshot("download-media-selesai")
    print("[ok] download matriks terbukti: foto/video di Galeri "
          "(Pictures/Movies Muse Deck), file lain di Downloads, "
          "tanpa download.bin, tanpa overwrite", flush=True)

    # Daftar Unduhan: file terakhir tampil, bisa Buka/Bagikan.
    open_settings_row("Unduhan")
    wait_for("unduhan terakhir tampil",
             contains="muse-test-artifact.html", timeout=15)
    screenshot("downloads-recent-list")
    node, _ = wait_for("file unduhan terakhir",
                       contains="muse-test-artifact.html")
    tap_node(node)
    wait_for("pilihan Buka/Bagikan", text="Bagikan…", timeout=15)
    screenshot("downloads-open-share")
    node, _ = wait_for("tombol Batal buka/bagikan", text="Batal")
    tap_node(node)
    print("[ok] daftar Unduhan: file terakhir + Buka/Bagikan tampil",
          flush=True)

    tap_account_row("Akun 1")
    launch_artifact_test()
    result = wait_test_result(contains="artifact=")
    assert "storage=fresh" in result, \
        f"storage artifact tidak terisolasi per akun: {result}"
    print("[ok] artifact storage terisolasi per akun", flush=True)
    tap_account_row("Akun 2")
    launch_artifact_test()
    result = wait_test_result(contains="artifact=")
    assert "storage=existing" in result, \
        f"storage artifact akun tidak persisten: {result}"
    print("[ok] artifact storage persisten di akun yang sama", flush=True)
    assert_no_crash()

    # --- tautan eksternal: ketuk link keluar -> browser sistem ---
    # Halaman akun tidak boleh berpindah; sesudah Back, artifact
    # yang sama harus tampil lagi.
    node, _ = wait_for("link keluar artifact", text="Link keluar",
                       timeout=15)
    tap_node(node)
    deadline = time.time() + 30
    foreground = ""
    while time.time() < deadline:
        foreground = adb("shell", "dumpsys", "window", "windows")
        if "example.com" in foreground or "chrome" in foreground.lower() \
                or "browser" in foreground.lower():
            break
        time.sleep(2)
    screenshot("external-link-browser")
    assert ("example.com" in foreground
            or "chrome" in foreground.lower()
            or "browser" in foreground.lower()), \
        "link eksternal tidak membuka browser sistem"
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    time.sleep(2)
    wait_for("kembali ke halaman akun", text="Link keluar", timeout=15)
    print("[ok] link eksternal membuka browser sistem, "
          "halaman akun utuh", flush=True)

    # --- tidurkan akun: WebView mati, sesi tetap, bangun lagi ---
    # Akun aktif Akun 2 sesudah artifact. Switch On/Off di baris
    # akun + status "Tidur (hemat RAM)" adalah penandanya.
    tap_desc("Menu akun Akun 2")
    node, _ = wait_for("menu Tidurkan akun",
                       text="Tidurkan akun (hemat RAM)")
    tap_node(node)
    open_hub()
    wait_for("status Akun 2 tidur", contains="Tidur (hemat RAM)")
    wait_for("switch Off tampil", text="Off")
    screenshot("hub-account-sleeping")
    print("[ok] tidurkan akun: status tidur + switch Off", flush=True)
    # Ketuk baris akun tidur = bangun + pindah ke akun itu, hub tutup.
    tap_account_row("Akun 2")
    assert not hub_open(), "memilih akun harus menutup hub"
    assert not drawer_open(), "memilih akun harus menutup drawer"
    open_hub()
    wait_for("ketuk baris tidur membangunkan", text="On")
    screenshot("hub-account-woken")
    print("[ok] ketuk baris tidur membangunkan akun", flush=True)
    # Switch On/Off di baris akun diklik langsung (bukan lewat menu).
    switches = find_all(dump_ui(), desc="Akun bangun")
    assert len(switches) >= 2, "switch On akun tidak ketemu"
    tap_node(switches[1], x_frac=0.85)
    wait_for("switch Off menidurkan Akun 2", contains="Tidur (hemat RAM)")
    screenshot("hub-account-switch-off")
    tap_account_row("Akun 2")
    open_hub()
    wait_for("Akun 2 bangun lagi", text="On")
    close_hub()
    print("[ok] switch On/Off baris akun bisa diklik langsung", flush=True)
    assert_no_crash()

    # --- izin mikrofon: dialog aplikasi -> selalu izinkan -> izin Android ---
    launch_media_test()
    wait_for("dialog Izinkan mikrofon", contains="Izinkan mikrofon?")
    wait_for("dialog menyebut akun + host", contains="muse.ai meminta akses mikrofon")
    screenshot("mic-permission-dialog")
    node, _ = wait_for("pilihan selalu izinkan",
                       text="Selalu izinkan untuk akun ini")
    tap_node(node)
    # Dialog runtime Android (RECORD_AUDIO) sesudah persetujuan aplikasi.
    runtime_btn = None
    for _ in range(20):
        xml = dump_ui()
        if dismiss_anr(xml):
            continue
        for label in ("While using the app", "Allow", "Izinkan"):
            runtime_btn = find(xml, text=label)
            if runtime_btn is not None:
                break
        if runtime_btn is not None:
            break
        if find(xml, contains="HASIL TES:") is not None and \
                "menunggu" not in xml:
            break
        time.sleep(1.5)
    screenshot("mic-runtime-permission")
    if runtime_btn is not None:
        tap_node(runtime_btn)
        print("[ok] izin mikrofon Android disetujui", flush=True)
    else:
        print("[info] dialog izin Android tidak tampil "
              "(mungkin sudah pernah disetujui)", flush=True)
    result = wait_test_result()
    screenshot("mic-test-result")
    # Grant tidak boleh berakhir NotAllowedError. Emulator tanpa mic
    # fisik boleh menjawab NotFound/NotReadable (perangkat tidak ada);
    # itu batas emulator, bukan penolakan izin.
    assert "NotAllowedError" not in result, f"mikrofon tetap ditolak: {result}"
    assert "RTC diblokir" in result, f"RTCPeerConnection tidak diblokir: {result}"
    assert "perm=prompt" in result, f"permissions.query bukan prompt: {result}"
    print("[ok] dialog mic -> grant, RTC tetap diblokir, query=prompt",
          flush=True)

    # --- persistensi: restart -> izin tersimpan tampil di Privasi ---
    adb("shell", "am", "force-stop", PKG)
    time.sleep(1)
    launch()
    open_settings_row("Privasi")
    node, _ = wait_for("izin tersimpan (1)",
                       contains="Izin mikrofon/kamera tersimpan (1)")
    tap_node(node)
    wait_for("entri mikrofon selalu izinkan",
             contains="Mikrofon: selalu izinkan")
    screenshot("mic-saved-permission")
    print("[ok] izin selalu persisten setelah restart", flush=True)

    # --- cabut izin -> dialog harus muncul lagi -> blokir ---
    node, _ = wait_for("entri izin untuk dicabut",
                       contains="Mikrofon: selalu izinkan")
    tap_node(node)
    node, _ = wait_for("tombol cabut izin",
                       text="Cabut izin (tanya lagi nanti)")
    tap_node(node)
    wait_for("izin kosong setelah dicabut",
             contains="Belum ada izin tersimpan")
    screenshot("mic-permission-revoked")
    node, _ = wait_for("tombol Tutup daftar izin", text="Tutup")
    tap_node(node)

    launch_media_test()
    wait_for("dialog mic muncul lagi setelah dicabut",
             contains="Izinkan mikrofon?")
    screenshot("mic-dialog-after-revoke")
    node, _ = wait_for("pilihan Blokir", text="Blokir")
    tap_node(node)
    result = wait_test_result()
    screenshot("mic-blocked-result")
    assert "NotAllowedError" in result, f"blokir tidak menolak: {result}"
    assert "RTC diblokir" in result, f"RTC tidak diblokir: {result}"
    print("[ok] cabut -> tanya lagi -> blokir menolak getUserMedia",
          flush=True)

    # --- keputusan blokir persisten setelah restart ---
    adb("shell", "am", "force-stop", PKG)
    time.sleep(1)
    launch()
    open_settings_row("Privasi")
    node, _ = wait_for("izin tersimpan (1) blokir",
                       contains="Izin mikrofon/kamera tersimpan (1)")
    tap_node(node)
    wait_for("entri mikrofon diblokir", contains="Mikrofon: diblokir")
    screenshot("mic-blocked-saved")
    print("[ok] keputusan blokir persisten setelah restart", flush=True)

    # --- tema gelap: layar utama + drawer tetap terbaca ---
    adb("shell", "cmd", "uimode", "night", "yes")
    adb("shell", "am", "force-stop", PKG)
    time.sleep(1)
    launch()
    wait_for("layar utama tema gelap", text="\u2630")
    screenshot("main-dark")
    open_drawer()
    wait_for("drawer tema gelap", text="Jalur internet")
    screenshot("drawer-dark")
    open_hub()
    wait_for("hub tema gelap", text="Akun (2)")
    wait_for("hub tema gelap: Ringkas", text="Ringkas")
    screenshot("hub-dark")
    close_hub()
    adb("shell", "cmd", "uimode", "night", "no")
    print("[ok] tema gelap: utama + drawer + hub tampil", flush=True)

    # --- QA: 11 akun, nama panjang, campuran On/Off ---
    for n in range(3, 12):
        open_hub()
        node, _ = wait_for(f"+ Tambah akun di hub ke-{n}",
                           text="+ Tambah akun")
        tap_node(node)
        wait_for(f"dialog Tambah akun ke-{n}", text="Tambah akun")
        node, _ = wait_for(f"tombol Tambah ke-{n}", text="Tambah")
        tap_node(node)
        wait_for(f"akun aktif Akun {n}", text=f"Akun {n}")
        assert not hub_open(), "tambah akun harus menutup hub"
    open_hub()
    wait_for("11 akun di hub", text="Akun (11)")
    wait_for("chip Semua 11", text="Semua 11")
    screenshot("hub-11-accounts-top")
    node = scroll_hub_until(text="Akun 11")
    screenshot("hub-11-accounts-scrolled")
    wait_for("+ Tambah akun tetap di bawah hub", text="+ Tambah akun")
    print("[ok] 11 akun: hub scroll rapi sampai Akun 11",
          flush=True)
    close_hub()
    # Drawer tetap ramping walau 11 akun: Jalur internet langsung
    # terjangkau tanpa melewati daftar akun.
    open_drawer()
    wait_for("pintu hub 11 akun di drawer", contains="Akun (11) ›")
    assert_within_screen(dump_ui(), "drawer 11 akun")
    wait_for("Jalur internet terjangkau sesudah 11 akun",
             text="Jalur internet")
    screenshot("drawer-11-accounts-slim")
    print("[ok] 11 akun: drawer tetap ramping", flush=True)
    close_drawer()
    screenshot("main-11-accounts-drawer-closed")
    wait_for("webview area tetap ada (bar bawah)", desc="Muat ulang halaman")
    # Ganti nama akun aktif jadi sangat panjang lewat menu ...
    # di baris hub (buka hub dulu, scroll daftar hub).
    node = scroll_hub_until(desc="Menu akun Akun 11")
    tap_node(node)
    node, _ = wait_for("menu Ganti nama akun", text="Ganti nama akun")
    tap_node(node)
    wait_for("dialog Ganti nama akun", text="Ganti nama akun")
    xml = dump_ui()
    edit = find(xml, cls="EditText")
    assert edit is not None, "field nama tidak ketemu"
    tap_node(edit)
    adb("shell", "input", "keycombination", "113", "29")  # Ctrl+A
    time.sleep(0.5)
    type_slow("Akun_Kerja_Utama_Sangat_Panjang_Sekali_2026")
    adb("shell", "input", "keyevent", "4")
    time.sleep(1)
    node, _ = wait_for("tombol Simpan nama", text="Simpan")
    tap_node(node)
    time.sleep(1)
    close_hub()  # menu akun tidak menutup hub; bar atas di belakangnya
    wait_for("nama panjang di bar atas",
             contains="Akun_Kerja_Utama_Sangat_Panjang")
    assert_within_screen(dump_ui(), "bar atas nama panjang")
    screenshot("main-long-account-name")
    print("[ok] nama akun sangat panjang tidak keluar layar", flush=True)
    # Campuran On/Off: tidurkan Akun 2 lalu Akun 1 dari hub.
    open_hub()
    switches = find_all(dump_ui(), desc="Akun bangun")
    assert len(switches) >= 2, "switch akun untuk campuran On/Off"
    tap_node(switches[1], x_frac=0.85)
    time.sleep(1)
    switches = find_all(dump_ui(), desc="Akun bangun")
    tap_node(switches[0], x_frac=0.85)
    wait_for("status tidur campuran", contains="Tidur (hemat RAM)")
    wait_for("switch Off campuran", text="Off")
    wait_for("switch On campuran", text="On")
    screenshot("hub-mixed-on-off")
    print("[ok] campuran On/Off di daftar 11 akun", flush=True)
    close_hub()

    # --- QA: rotasi landscape ---
    adb("shell", "settings", "put", "system", "accelerometer_rotation", "0")
    adb("shell", "settings", "put", "system", "user_rotation", "1")
    time.sleep(3)
    wait_for("layar utama landscape", text="\u2630")
    screenshot("main-landscape")
    open_drawer()
    screenshot("drawer-landscape")
    open_hub()
    wait_for("hub landscape", contains="Akun (11)")
    screenshot("hub-landscape")
    close_hub()
    adb("shell", "settings", "put", "system", "user_rotation", "0")
    # Tetap kunci portrait: sensor emulator bisa memutar balik ke
    # landscape dan mengacaukan koordinat scroll berikutnya.
    time.sleep(3)
    wait_for("kembali portrait", text="\u2630")
    print("[ok] rotasi landscape + drawer + hub, kembali portrait",
          flush=True)

    # --- QA: hapus akun AKTIF saat hub terbuka ---
    node = scroll_hub_until(
        # Nama tersimpan dipotong sanitizeName ke 40 karakter.
        desc="Menu akun Akun_Kerja_Utama_Sangat_Panjang_Sekali_2")
    tap_node(node)
    node, _ = wait_for("menu Hapus akun", text="Hapus akun")
    tap_node(node)
    wait_for("konfirmasi hapus akun aktif", contains="Hapus akun")
    screenshot("delete-active-account-confirm")
    node, _ = wait_for("tombol Hapus", text="Hapus")
    tap_node(node)
    time.sleep(2)
    xml = dump_ui()
    assert find(xml, contains="Akun_Kerja_Utama") is None, \
        "akun aktif terhapus masih tampil"
    close_hub()
    wait_for("akun pengganti tampil di bar atas", text="Akun 1")
    screenshot("after-delete-active-account")
    print("[ok] hapus akun aktif: fallback akun pertama tampil",
          flush=True)

    # --- QA: tidurkan akun AKTIF dari hub ---
    # Akun 1 sedang tidur (campuran tadi): bangunkan lewat barisnya,
    # lalu tidurkan lagi lewat switch-nya selagi aktif.
    tap_account_row("Akun 1")
    wait_for("Akun 1 aktif sesudah bangun", text="Akun 1")
    open_hub()
    switches = find_all(dump_ui(), desc="Akun bangun")
    assert switches, "switch Akun 1 aktif tidak ketemu"
    tap_node(switches[0], x_frac=0.85)
    time.sleep(2)
    xml = dump_ui()
    assert find(xml, text="Akun 1") is not None  # barisnya tetap ada
    screenshot("hub-sleep-active-account")
    close_hub()
    xml = dump_ui()
    top = find(xml, text="Akun 1")
    print("[ok] tidurkan akun aktif dari hub: UI tetap hidup, "
          f"bar atas Akun 1 node={'ada' if top else 'pindah'}",
          flush=True)
    assert_no_crash()
    print("EMULATOR TEST LULUS", flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"EMULATOR TEST GAGAL: {e}", flush=True)
        save_debug("gagal")
        sys.exit(1)
