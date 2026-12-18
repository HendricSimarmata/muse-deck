#!/usr/bin/env python3
"""Emulator smoke test Muse Deck Android (CI).

Alur yang dibuktikan di emulator sungguhan (bukan unit test):
install baru -> layar pilih bahasa -> tour (Lanjut/Kembali/Lewati) ->
launch -> tambah akun -> import .conf dummy via SAF picker -> nyalakan VPN
-> consent VpnService -> endpoint dummy gagal -> status fail-closed jujur
(tidak crash, tidak bocor) -> matikan VPN -> Direct -> force-stop ->
launch lagi -> akun + profil persisten -> halaman uji getUserMedia
(origin muse.ai, debug saja) -> dialog izin mikrofon -> selalu izinkan
-> dialog izin Android -> hasil tes + RTCPeerConnection tetap diblokir
-> restart -> izin tersimpan tampil di Privasi -> cabut -> dialog muncul
lagi -> blokir -> restart -> keputusan blokir persisten. Di tengah:
ganti bahasa tampilan ke English dan kembali langsung, putar ulang
tour sampai Selesai, dan onboarding tidak tampil lagi setelah restart.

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


def find(xml, text=None, contains=None, desc=None, cls=None):
    for n in nodes(xml):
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


def wait_for(desc, timeout=30, **kwargs):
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
            print(f"[ok] ketemu: {desc}", flush=True)
            return node, last_xml
        time.sleep(1.5)
    save_debug(desc)
    raise AssertionError(f"timeout menunggu: {desc} ({kwargs})")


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
    # Tour dalam bahasa terpilih: progress + Lanjut/Kembali/Lewati.
    wait_for("tour langkah 1", contains="Langkah 1 dari 5")
    wait_for("tour selamat datang", contains="Selamat datang di Muse Deck")
    screenshot("tour-step-1")
    node, _ = wait_for("tombol Lanjut tour", text="Lanjut")
    tap_node(node)
    wait_for("tour langkah 2", contains="Langkah 2 dari 5")
    node, _ = wait_for("tombol Kembali tour", text="Kembali")
    tap_node(node)
    wait_for("tour kembali langkah 1", contains="Langkah 1 dari 5")
    node, _ = wait_for("tombol Lewati tour", text="Lewati")
    tap_node(node)
    print("[ok] pilih bahasa + tour Lanjut/Kembali/Lewati jalan", flush=True)
    screenshot("launch")
    wait_for("layar awal: Jalur internet", contains="Jalur internet")
    wait_for("status awal VPN mati", text="VPN mati")
    wait_for("akun awal", text="Akun 1")
    print("[ok] layar awal tampil", flush=True)

    # --- tambah akun ---
    node, _ = wait_for("tombol + Akun", text="+ Akun")
    tap_node(node)
    wait_for("dialog Tambah akun", text="Tambah akun")
    screenshot("add-account-dialog")
    node, _ = wait_for("tombol Tambah", text="Tambah")
    tap_node(node)
    wait_for("chip Akun 2", text="Akun 2")
    screenshot("account-added")
    print("[ok] tambah akun jalan", flush=True)

    # --- import .conf dummy via SAF ---
    node, _ = wait_for("tombol Import", contains="Import file .conf")
    tap_node(node)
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
    wait_for("profil tersimpan di spinner", contains="musedeck-dummy")
    screenshot("profile-imported")
    print("[ok] import .conf dummy jalan", flush=True)

    # --- privacy isolation + tes kebocoran ---
    node, _ = wait_for("tombol Privasi", contains="Privasi")
    tap_node(node)
    wait_for("dialog Privasi", contains="Privasi / isolasi")
    screenshot("privacy-dialog")
    node, _ = wait_for("tombol Tutup privasi", text="Tutup")
    tap_node(node)
    node, _ = wait_for("tombol Tes kebocoran", text="Tes kebocoran")
    tap_node(node)
    wait_for("hasil tes kebocoran", contains="IP publik yang terlihat", timeout=30)
    wait_for("gps diblokir di tes", contains="Lokasi GPS: diblokir")
    screenshot("leak-test")
    node, _ = wait_for("tombol Tutup tes", text="Tutup")
    tap_node(node)
    print("[ok] privacy isolation + tes kebocoran tampil", flush=True)

    # --- nyalakan VPN: consent -> connecting -> failed fail-closed ---
    xml = dump_ui()
    switch = find(xml, text="VPN", cls="Switch") or find(xml, cls="Switch")
    if switch is None:
        save_debug("switch-vpn-tidak-ketemu")
        raise AssertionError("switch VPN tidak ketemu")
    tap_node(switch, x_frac=0.92)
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

    # --- matikan VPN -> Direct ---
    xml = dump_ui()
    off = find(xml, text="Matikan VPN")
    if off is not None:
        tap_node(off)
    else:
        switch = find(xml, cls="Switch")
        tap_node(switch, x_frac=0.92)
    wait_for("kembali VPN mati", text="VPN mati", timeout=20)
    screenshot("vpn-off-direct")
    print("[ok] matikan VPN -> Direct", flush=True)

    # --- persistensi: force-stop + launch lagi ---
    adb("shell", "am", "force-stop", PKG)
    time.sleep(1)
    launch()
    screenshot("relaunch")
    wait_for("Akun 2 persisten", text="Akun 2")
    wait_for("profil persisten", contains="musedeck-dummy")
    wait_for("status tetap Direct setelah restart", text="VPN mati")
    print("[ok] akun + profil persisten setelah force-stop/restart", flush=True)
    assert_no_crash()

    # --- bahasa tampilan: onboarding tidak tampil lagi, ganti langsung ---
    xml = dump_ui()
    assert find(xml, contains="Pilih bahasa") is None, \
        "onboarding tampil lagi setelah restart"
    node, _ = wait_for("tombol Bahasa", text="Bahasa…")
    tap_node(node)
    wait_for("dialog Bahasa tampilan", contains="Bahasa tampilan")
    screenshot("language-dialog")
    node, _ = wait_for("pilihan English di dialog", text="English")
    tap_node(node)
    wait_for("UI English: Internet route", contains="Internet route")
    wait_for("UI English: VPN off", text="VPN off")
    wait_for("tombol Language", text="Language…")
    screenshot("ui-english")
    print("[ok] ganti bahasa ke English langsung tanpa restart", flush=True)
    node, _ = wait_for("tombol Language (balik)", text="Language…")
    tap_node(node)
    wait_for("dialog Display language", contains="Display language")
    node, _ = wait_for("pilihan Bahasa Indonesia di dialog",
                       text="Bahasa Indonesia")
    tap_node(node)
    wait_for("UI Indonesia lagi", contains="Jalur internet")
    wait_for("status VPN mati lagi", text="VPN mati")
    print("[ok] ganti kembali ke Bahasa Indonesia langsung", flush=True)

    # --- putar ulang tour dari menu sampai Selesai ---
    node, _ = wait_for("tombol Bahasa (tour)", text="Bahasa…")
    tap_node(node)
    node, _ = wait_for("menu Lihat tour lagi", text="Lihat tour lagi")
    tap_node(node)
    wait_for("tour ulang langkah 1", contains="Langkah 1 dari 5")
    for step in (2, 3, 4, 5):
        node, _ = wait_for(f"tombol Lanjut ke {step}", text="Lanjut")
        tap_node(node)
        wait_for(f"tour ulang langkah {step}",
                 contains=f"Langkah {step} dari 5")
    screenshot("tour-replay-last")
    node, _ = wait_for("tombol Selesai tour", text="Selesai")
    tap_node(node)
    wait_for("kembali ke UI utama setelah tour", contains="Jalur internet")
    print("[ok] tour diputar ulang dari menu sampai Selesai", flush=True)
    assert_no_crash()

    # --- grid/daftar akun + email login per akun ---
    node, _ = wait_for("tombol Grid", text="Grid")
    tap_node(node)
    wait_for("mode grid: header akun", contains="Akun (2)")
    wait_for("mode grid: kartu Akun 1", contains="Akun 1")
    wait_for("mode grid: email belum diatur",
             contains="Email login belum diatur")
    screenshot("account-grid")
    node, _ = wait_for("tombol Daftar", text="Daftar")
    tap_node(node)
    wait_for("kembali mode daftar: chip Akun 2", text="Akun 2")
    print("[ok] grid/daftar akun jalan", flush=True)

    node, _ = wait_for("tombol Akun menu", text="Akun…")
    tap_node(node)
    node, _ = wait_for("menu Email login", text="Email login…")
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
    node, _ = wait_for("tombol Akun menu (email)", text="Akun…")
    tap_node(node)
    wait_for("email tampil di menu akun", contains="tes@example.com")
    screenshot("email-saved")
    node, _ = wait_for("tombol Batal menu akun", text="Batal")
    tap_node(node)
    print("[ok] email login per akun tersimpan", flush=True)

    # --- pembaruan: dialog, cek manual jujur, notifikasi berkala ---
    adb("shell", "pm", "grant", PKG, "android.permission.POST_NOTIFICATIONS")
    node, _ = wait_for("tombol Pembaruan", text="Pembaruan…")
    tap_node(node)
    wait_for("dialog Pembaruan versi saat ini", contains="Versi saat ini:")
    wait_for("dialog Pembaruan jujur repo private", contains="private")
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
    # Repo private tanpa token: harus jujur tidak bisa diakses, atau
    # (bila suatu hari publik) terbaru/versi baru. Tidak boleh crash
    # dan tidak boleh mengklaim terbaru palsu dari kegagalan akses.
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
    node, _ = wait_for("tombol Diagnostik", text="Diagnostik…")
    tap_node(node)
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
    node, _ = wait_for("tombol Akun menu (info)", text="Akun…")
    tap_node(node)
    node, _ = wait_for("menu Info akun", text="Info akun…")
    tap_node(node)
    wait_for("info sesi jujur", contains="diketahui")
    wait_for("info kuota jujur", contains="Kuota/kredit: tidak ditampilkan")
    screenshot("account-info")
    node, _ = wait_for("tombol Tutup info", text="Tutup")
    tap_node(node)
    print("[ok] info akun jujur soal kuota", flush=True)

    # --- cookie sesi: impor terenkripsi, status, hapus ---
    node, _ = wait_for("tombol Akun menu (cookie)", text="Akun…")
    tap_node(node)
    node, _ = wait_for("menu Cookie sesi", text="Cookie sesi…")
    tap_node(node)
    wait_for("peringatan cookie kunci masuk", contains="setara kunci masuk")
    wait_for("cookie awal 0", contains="0 cookie tersimpan")
    screenshot("cookie-dialog")
    node, _ = wait_for("tombol Impor cookie",
                       text="Impor / perbarui cookie…")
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
    node, _ = wait_for("tombol Akun menu (cookie tersimpan)", text="Akun…")
    tap_node(node)
    node, _ = wait_for("menu Cookie sesi (tersimpan)", text="Cookie sesi…")
    tap_node(node)
    wait_for("cookie tersimpan 1", contains="1 cookie tersimpan")
    xml = dump_ui()
    assert "abc123" not in xml, "nilai cookie tampil di UI"
    screenshot("cookie-stored")
    node, _ = wait_for("tombol Hapus cookie",
                       text="Hapus cookie tersimpan")
    tap_node(node)
    time.sleep(1.5)
    node, _ = wait_for("tombol Akun menu (cookie dihapus)", text="Akun…")
    tap_node(node)
    node, _ = wait_for("menu Cookie sesi (dihapus)", text="Cookie sesi…")
    tap_node(node)
    wait_for("cookie kembali 0", contains="0 cookie tersimpan")
    node, _ = wait_for("tombol Tutup cookie", text="Tutup")
    tap_node(node)
    print("[ok] cookie impor/status/hapus, nilai tidak tampil", flush=True)

    # --- unduhan: folder bawaan tampil ---
    node, _ = wait_for("tombol Unduhan", text="Unduhan…")
    tap_node(node)
    wait_for("folder bawaan Downloads", contains="Folder bawaan: Downloads")
    screenshot("downloads-dialog")
    node, _ = wait_for("tombol Tutup unduhan", text="Tutup")
    tap_node(node)
    print("[ok] dialog unduhan tampil", flush=True)

    # --- notifikasi peristiwa: toggle suara ---
    node, _ = wait_for("tombol Notifikasi", text="Notifikasi…")
    tap_node(node)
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
    # Klik download di halaman memicu DownloadListener + enqueue
    # DownloadManager (penanda native debug). File dari server uji
    # bisa 401, jadi yang diasersi jalurnya, bukan isi file.
    wait_for("download artifact dimulai",
             contains="download-started:artifact-download.txt", timeout=20)
    print("[ok] artifact download listener + DownloadManager jalan",
          flush=True)

    node, _ = wait_for("chip Akun 1 (artifact)", text="Akun 1")
    tap_node(node)
    launch_artifact_test()
    result = wait_test_result(contains="artifact=")
    assert "storage=fresh" in result, \
        f"storage artifact tidak terisolasi per akun: {result}"
    print("[ok] artifact storage terisolasi per akun", flush=True)
    node, _ = wait_for("chip Akun 2 (artifact)", text="Akun 2")
    tap_node(node)
    launch_artifact_test()
    result = wait_test_result(contains="artifact=")
    assert "storage=existing" in result, \
        f"storage artifact akun tidak persisten: {result}"
    print("[ok] artifact storage persisten di akun yang sama", flush=True)
    assert_no_crash()

    # --- tidurkan akun: WebView mati, sesi tetap, bangun lagi ---
    # Akun aktif Akun 2 sesudah artifact.
    node, _ = wait_for("tombol Akun menu (tidur)", text="Akun…")
    tap_node(node)
    node, _ = wait_for("menu Tidurkan akun",
                       text="Tidurkan akun (hemat RAM)")
    tap_node(node)
    wait_for("chip Akun 2 tidur", contains="Akun 2 (tidur)")
    wait_for("pindah ke Akun 1 bangun", text="Akun 1")
    screenshot("account-sleeping")
    print("[ok] tidurkan akun: chip tidur, pindah akun bangun", flush=True)
    # Tekan lama chip tidur -> menu -> Bangunkan akun.
    xml = dump_ui()
    chip = find(xml, contains="Akun 2 (tidur)")
    assert chip is not None, "chip tidur tidak ketemu untuk tekan lama"
    x, y = bounds_center(chip)
    adb("shell", "input", "swipe", str(x), str(y), str(x), str(y), "900")
    time.sleep(1.5)
    node, _ = wait_for("menu Bangunkan akun", text="Bangunkan akun")
    tap_node(node)
    wait_for("chip Akun 2 bangun lagi", text="Akun 2")
    print("[ok] bangunkan akun dari menu tekan lama", flush=True)
    # Tidurkan lagi, lalu ketuk chip tidur = bangun + pindah.
    node, _ = wait_for("tombol Akun menu (tidur lagi)", text="Akun…")
    tap_node(node)
    node, _ = wait_for("menu Tidurkan lagi",
                       text="Tidurkan akun (hemat RAM)")
    tap_node(node)
    node, _ = wait_for("chip Akun 2 tidur lagi", contains="Akun 2 (tidur)")
    tap_node(node)
    wait_for("ketuk chip tidur membangunkan", text="Akun 2")
    screenshot("account-woken")
    print("[ok] ketuk chip tidur membangunkan akun", flush=True)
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
    node, _ = wait_for("tombol Privasi (mic)", contains="Privasi")
    tap_node(node)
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
    node, _ = wait_for("tombol Privasi (blokir)", contains="Privasi")
    tap_node(node)
    node, _ = wait_for("izin tersimpan (1) blokir",
                       contains="Izin mikrofon/kamera tersimpan (1)")
    tap_node(node)
    wait_for("entri mikrofon diblokir", contains="Mikrofon: diblokir")
    screenshot("mic-blocked-saved")
    print("[ok] keputusan blokir persisten setelah restart", flush=True)
    assert_no_crash()
    print("EMULATOR TEST LULUS", flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"EMULATOR TEST GAGAL: {e}", flush=True)
        save_debug("gagal")
        sys.exit(1)
