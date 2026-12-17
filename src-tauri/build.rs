fn main() {
    let target = std::env::var("TARGET").unwrap_or_default();
    println!("cargo:rustc-env=MUSE_DECK_TARGET_TRIPLE={target}");
    tauri_build::build()
}
