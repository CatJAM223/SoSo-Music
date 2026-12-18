fn main() {
    let attributes =
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
            "desktop_request",
            "desktop_message",
            "offline_cache_chunk",
        ]));
    tauri_build::try_build(attributes).expect("Unable to configure the Tauri application");
}
