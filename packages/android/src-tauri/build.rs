fn main() {
    println!("cargo:rerun-if-changed=../dist");
    // Naming the commands here makes each one refused unless a capability allows it (capabilities/page.json).
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
        "connection_get",
        "connection_set_server",
        "connection_set_token",
        "server_access",
        "server_snapshot",
        "sync_open",
        "sync_send",
        "sync_close",
        "journal_ask",
    ])))
    .expect("failed to run tauri-build");
}
