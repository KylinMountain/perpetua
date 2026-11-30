#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::{webview::PageLoadEvent, WebviewUrl, WebviewWindowBuilder};

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let url = "http://127.0.0.1:4317/".parse()?;
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("Perpetual")
                .visible(true)
                .inner_size(1024.0, 720.0)
                .min_inner_size(420.0, 400.0)
                .on_navigation(|url| {
                    url.scheme() == "http"
                        && url.host_str() == Some("127.0.0.1")
                        && url.port() == Some(4317)
                })
                .on_page_load(|_, payload| {
                    if matches!(payload.event(), PageLoadEvent::Finished)
                        && payload.url().host_str() == Some("127.0.0.1")
                        && payload.url().port() == Some(4317)
                    {
                        eprintln!("Perpetual dashboard loaded");
                    }
                })
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("could not open the Perpetual dashboard");
}
