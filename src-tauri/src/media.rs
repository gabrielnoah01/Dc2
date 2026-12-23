use tauri::{
    AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent, Wry,
    webview::{NewWindowFeatures, NewWindowResponse, Url},
};

const FLOATING_LABEL: &str = "only-screen-view";

/// Connect the child webview to its opener so it can display the existing
/// MediaStream without another WebRTC connection or video decoder.
pub fn floating_window_handler(
    app: AppHandle,
) -> impl Fn(Url, NewWindowFeatures) -> NewWindowResponse<Wry> + Send + 'static {
    move |url, features| {
        if url.as_str() != "about:blank" || app.get_webview_window(FLOATING_LABEL).is_some() {
            return NewWindowResponse::Deny;
        }

        let popup = WebviewWindowBuilder::new(&app, FLOATING_LABEL, WebviewUrl::External(url))
            .inner_size(720.0, 440.0)
            .window_features(features)
            .min_inner_size(360.0, 240.0)
            .always_on_top(true)
            .title("Tela compartilhada")
            .on_navigation(|url| url.as_str() == "about:blank")
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .on_document_title_changed(|window, title| {
                let _ = window.set_title(&title);
            })
            .build();

        match popup {
            Ok(window) => {
                let app = app.clone();
                window.on_window_event(move |event| {
                    if let WindowEvent::Destroyed = event {
                        if let Some(main) = app.get_webview_window("main") {
                            let _ =
                                main.eval("window.dispatchEvent(new Event('only-float-closed'))");
                        }
                    }
                });
                NewWindowResponse::Create { window }
            }
            Err(error) => {
                eprintln!("Could not open floating screen: {error}");
                NewWindowResponse::Deny
            }
        }
    }
}

pub fn float_on_top(app: &AppHandle, value: bool) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(FLOATING_LABEL) {
        window.set_always_on_top(value)?;
    }
    Ok(())
}

pub fn close_floating(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(FLOATING_LABEL) {
        window.close()?;
    }
    Ok(())
}

pub fn toggle_floating_fullscreen(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(FLOATING_LABEL) {
        window.set_fullscreen(!window.is_fullscreen()?)?;
    }
    Ok(())
}
