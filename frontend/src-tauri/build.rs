#[path = "src/desktop_url.rs"]
mod desktop_url;

fn main() {
    println!("cargo:rerun-if-env-changed=VALA_DESKTOP_URL");
    if std::env::var_os("CARGO_FEATURE_CUSTOM_PROTOCOL").is_some() {
        let url = std::env::var("VALA_DESKTOP_URL")
            .expect("Define VALA_DESKTOP_URL antes de compilar el instalador de VALA");
        desktop_url::parse(&url).expect("VALA_DESKTOP_URL debe ser un origen HTTPS de VALA o una URL HTTP de loopback para pruebas");
    }
    tauri_build::build();
}
