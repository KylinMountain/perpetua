#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod endpoint;

use endpoint::{control_port, owns_origin, CONTROL_PORT_ENV};
use std::{env, io};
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
            let url = format!("http://127.0.0.1:{port}/").parse()?;
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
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
                .on_document_title_changed(|_, title| {
                    if title == "Perpetua · Owner 工作台" {
                        eprintln!("Perpetua Employee workbench loaded");
                    }
                })
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("could not open the Perpetual dashboard");
}
