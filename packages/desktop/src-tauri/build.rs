fn main() {
    // The two things the binary carries besides its own code. Both are built
    // before this crate (`npm run build:app -w @atlas/desktop`).
    println!("cargo:rerun-if-changed=../dist/sidecar.mjs");
    println!("cargo:rerun-if-changed=../../web/dist");
    tauri_build::build();
}
