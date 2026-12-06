#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(target_os = "macos")]
mod daemon;
mod endpoint;

use endpoint::{control_port, owns_origin, CONTROL_PORT_ENV};
use std::{env, io};
#[cfg(target_os = "macos")]
use tauri::Manager;
use tauri::{webview::NewWindowResponse, WebviewUrl, WebviewWindowBuilder};

fn configured_port() -> io::Result<u16> {
    match env::var(CONTROL_PORT_ENV) {
        Ok(value) => control_port(Some(&value)),
        Err(env::VarError::NotPresent) => control_port(None),
        Err(error) => Err(io::Error::new(io::ErrorKind::InvalidInput, error)),
    }
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let port = configured_port()?;
            #[cfg(target_os = "macos")]
            let daemon = if env::var_os(CONTROL_PORT_ENV).is_none() {
                Some(daemon::BundledDaemon::start(&app.path().resource_dir()?, port)?)
            } else {
                None
            };
            #[cfg(target_os = "macos")]
            let port = daemon.as_ref().map_or(port, |daemon| daemon.port);
            let url = format!("http://127.0.0.1:{port}/").parse()?;
            let builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url));
            #[cfg(target_os = "macos")]
            let builder = if let Some(daemon) = daemon {
                let token = serde_json::to_string(&daemon.token)?;
                let bootstrap = format!(r#"
                    if (window.location.origin === 'http://127.0.0.1:{port}' && window.location.pathname === '/') {{
                        window.__PERPETUA_DESKTOP_TOKEN__ = {token};
                    }}
                "#);
                app.manage(daemon);
                builder.initialization_script(bootstrap)
            } else {
                builder
            };
            builder
                .title("Perpetua")
                .visible(true)
                .inner_size(1024.0, 720.0)
                .min_inner_size(420.0, 400.0)
                .on_navigation(move |url| {
                    owns_origin(
                        port,
                        url.scheme(),
                        url.host_str(),
                        url.port_or_known_default(),
                        url.username(),
                        url.password(),
                    )
                })
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .on_document_title_changed(|_, title| match title.as_str() {
                    "Perpetua" => eprintln!("Perpetua Employee workbench loaded"),
                    "Perpetua · 工作台已连接" => eprintln!("Perpetua Employee workbench connected"),
                    _ => {}
                })
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("could not open the Perpetua dashboard");
}
