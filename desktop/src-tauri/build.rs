fn main() {
    let target = std::env::var("TARGET").expect("Cargo target");
    println!("cargo:rustc-env=FDUNAV_BUILD_TARGET={target}");
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&["service_call", "drag_main_window"]),
    ))
    .expect("failed to prepare the Tauri application");
}
