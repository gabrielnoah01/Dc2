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

/// Oculta a barra flutuante nativa do WebView2 ("tauri.localhost está
/// compartilhando sua tela.") criada pelo processo filho `msedgewebview2.exe`,
/// sem interromper a captura.
pub fn hide_sharing_indicator() {
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn(async move {
            for _ in 0..40 {
                let hidden = tokio::task::spawn_blocking(windows_hide::hide_once)
                    .await
                    .unwrap_or(false);
                if hidden {
                    // Continua conferindo brevemente caso o Chromium recrie ou reexiba a barra.
                    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                    let _ = tokio::task::spawn_blocking(windows_hide::hide_once).await;
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(120)).await;
            }
        });
    }
}

#[cfg(windows)]
mod windows_hide {
    use std::collections::HashSet;
    use windows::Win32::{
        Foundation::{CloseHandle, HWND, LPARAM, RECT},
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
                TH32CS_SNAPPROCESS,
            },
            Threading::GetCurrentProcessId,
        },
        UI::WindowsAndMessaging::{
            EnumWindows, GWL_EXSTYLE, GetClassNameW, GetWindowLongW, GetWindowRect,
            GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible, SW_HIDE, ShowWindow,
            WS_EX_TOPMOST,
        },
    };
    use windows_core::BOOL;

    struct Context {
        child_pids: HashSet<u32>,
        hidden_any: bool,
    }

    fn collect_child_pids() -> HashSet<u32> {
        let root = unsafe { GetCurrentProcessId() };
        let mut pairs = Vec::<(u32, u32)>::new();
        let Ok(snapshot) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else {
            return HashSet::new();
        };
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if unsafe { Process32FirstW(snapshot, &mut entry) }.is_ok() {
            loop {
                pairs.push((entry.th32ProcessID, entry.th32ParentProcessID));
                if unsafe { Process32NextW(snapshot, &mut entry) }.is_err() {
                    break;
                }
            }
        }
        unsafe {
            let _ = CloseHandle(snapshot);
        }

        let mut tree = HashSet::new();
        tree.insert(root);
        loop {
            let before = tree.len();
            for &(pid, ppid) in &pairs {
                if tree.contains(&ppid) {
                    tree.insert(pid);
                }
            }
            if tree.len() == before {
                break;
            }
        }
        tree.remove(&root);
        tree
    }

    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let ctx = unsafe { &mut *(lparam.0 as *mut Context) };
        if !unsafe { IsWindowVisible(hwnd) }.as_bool() {
            return BOOL(1);
        }
        let mut pid = 0u32;
        unsafe {
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        if !ctx.child_pids.contains(&pid) {
            return BOOL(1);
        }

        let mut cls_buf = [0u16; 64];
        let cls_len = unsafe { GetClassNameW(hwnd, &mut cls_buf) }.max(0) as usize;
        let cls = String::from_utf16_lossy(&cls_buf[..cls_len]);
        if !cls.starts_with("Chrome_WidgetWin_") {
            return BOOL(1);
        }

        let mut txt_buf = [0u16; 256];
        let txt_len = unsafe { GetWindowTextW(hwnd, &mut txt_buf) }.max(0) as usize;
        let title = String::from_utf16_lossy(&txt_buf[..txt_len]).to_ascii_lowercase();

        let mut rect = RECT::default();
        if unsafe { GetWindowRect(hwnd, &mut rect) }.is_err() {
            return BOOL(1);
        }
        let width = rect.right - rect.left;
        let height = rect.bottom - rect.top;
        let ex_style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
        let topmost = (ex_style & WS_EX_TOPMOST.0) != 0;

        let is_sharing_bar = title.contains("tauri.localhost")
            || (topmost && (20..=96).contains(&height) && (180..=900).contains(&width));
        if is_sharing_bar {
            unsafe {
                let _ = ShowWindow(hwnd, SW_HIDE);
            }
            ctx.hidden_any = true;
        }
        BOOL(1)
    }

    pub fn hide_once() -> bool {
        let child_pids = collect_child_pids();
        if child_pids.is_empty() {
            return false;
        }
        let mut ctx = Context {
            child_pids,
            hidden_any: false,
        };
        let _ = unsafe { EnumWindows(Some(enum_proc), LPARAM(&mut ctx as *mut Context as isize)) };
        ctx.hidden_any
    }
}
