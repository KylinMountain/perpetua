#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(target_os = "macos")]
mod daemon;
mod endpoint;

use endpoint::{control_port, owns_origin, CONTROL_PORT_ENV};
use std::{env, io, sync::Mutex};
#[cfg(target_os = "macos")]
use tauri::Manager;
use tauri::{
    webview::{NewWindowResponse, PageLoadEvent},
    WebviewUrl, WebviewWindowBuilder,
};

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
            let (port, mut bootstrap): (_, Option<String>) = (configured_port()?, None);
            #[cfg(target_os = "macos")]
            let port = if env::var_os(CONTROL_PORT_ENV).is_none() {
                let daemon = daemon::BundledDaemon::start(&app.path().resource_dir()?)?;
                let port = daemon.port;
                bootstrap = Some(daemon.token.clone());
                app.manage(daemon);
                port
            } else {
                port
            };
            let bootstrap = Mutex::new(bootstrap);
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
                .on_page_load(move |window, payload| {
                    let url = payload.url();
                    if payload.event() != PageLoadEvent::Finished || url.path() != "/"
                        || !owns_origin(port, url.scheme(), url.host_str(), url.port_or_known_default(), url.username(), url.password())
                    {
                        return;
                    }
                    let Some(token) = bootstrap.lock().expect("desktop bootstrap state").take() else {
                        return;
                    };
                    // Use the workbench's regular form. The token never enters the URL or browser storage.
                    if let Err(error) = window.eval(format!(r#"
                        (() => {{
                            const form = document.getElementById('connect');
                            const workspace = document.getElementById('workspace');
                            if (!form || !workspace) return;
                            new MutationObserver((_, observer) => {{
                                if (!workspace.hidden) {{
                                    observer.disconnect();
                                    document.title = 'Perpetua · 工作台已连接';
                                }}
                            }}).observe(workspace, {{ attributes: true, attributeFilter: ['hidden'] }});
                            document.getElementById('token').value = '{token}';
                            form.requestSubmit();
                        }})();
                    "#)) {
                        eprintln!("Perpetua could not connect its workbench: {error}");
                    }
                })
                .on_document_title_changed(|_, title| match title.as_str() {
                    "Perpetua · Owner 工作台" => eprintln!("Perpetua Employee workbench loaded"),
                    "Perpetua · 工作台已连接" => eprintln!("Perpetua Employee workbench connected"),
                    _ => {}
                })
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("could not open the Perpetua dashboard");
}
