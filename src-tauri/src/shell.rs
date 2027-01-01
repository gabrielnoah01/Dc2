use serde_json::{Value, json};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicU64, Ordering},
};
use std::time::Duration;
use tauri::{
    AppHandle, Emitter, Manager, WebviewWindow, WindowEvent,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
use url::Url;

use crate::memory;
use crate::network::Network;
use crate::storage::{Storage, string};

const TRAY_ID: &str = "only-tray";

pub struct Shell {
    pub pending_invite: Mutex<Option<String>>,
    pub exiting: AtomicBool,
    isolated: bool,
    tray_hint: AtomicBool,
    last_activity: Mutex<Option<&'static str>>,
    ptt_epoch: Arc<AtomicU64>,
    memory_epoch: Arc<AtomicU64>,
}

impl Shell {
    pub fn new(isolated: bool) -> Self {
        Self {
            pending_invite: Mutex::new(None),
            exiting: AtomicBool::new(false),
            isolated,
            tray_hint: AtomicBool::new(false),
            last_activity: Mutex::new(None),
            ptt_epoch: Arc::new(AtomicU64::new(0)),
            memory_epoch: Arc::new(AtomicU64::new(0)),
        }
    }
}

pub fn emit(app: &AppHandle, event: &str, value: &Value) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit_to("main", event, value);
    }
}

pub fn receive_invite(app: &AppHandle, args: impl IntoIterator<Item = String>) {
    let invite = args.into_iter().find(|arg| {
        if !arg.starts_with("only://") || arg.len() > 512 {
            return false;
        }
        let Ok(url) = Url::parse(arg) else {
            return false;
        };
        if url.host_str() != Some("join") {
            return false;
        }
        let valid = |key: &str| {
            url.query_pairs()
                .find(|(name, _)| name == key)
                .is_some_and(|(_, value)| {
                    value.len() == 64
                        && value
                            .bytes()
                            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
                })
        };
        valid("room") && valid("token")
    });
    if invite.is_some()
        && let Some(shell) = app.try_state::<Shell>()
    {
        *shell.pending_invite.lock().unwrap() = invite;
        if let Some(window) = app.get_webview_window("main") {
            shell.memory_epoch.fetch_add(1, Ordering::Relaxed);
            memory::resume_webview(&window);
        }
        emit(app, "event:invite-activated", &Value::Null);
    }
}

pub fn reveal(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if let Some(shell) = app.try_state::<Shell>() {
            shell.memory_epoch.fetch_add(1, Ordering::Relaxed);
        }
        memory::resume_webview(&window);
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        report_activity(&window);
    }
}

pub fn activity(window: &WebviewWindow) -> &'static str {
    if window.is_minimized().unwrap_or(false) || !window.is_visible().unwrap_or(false) {
        "hidden"
    } else if window.is_focused().unwrap_or(false) {
        "active"
    } else {
        "background"
    }
}

pub fn report_activity(window: &WebviewWindow) {
    let current = activity(window);
    let state = window.state::<Shell>();
    let previous = state.last_activity.lock().unwrap().replace(current);
    if previous != Some(current) {
        emit(
            window.app_handle(),
            "event:window-activity",
            &json!(current),
        );
        let epoch = state.memory_epoch.fetch_add(1, Ordering::Relaxed) + 1;
        if current == "hidden" {
            memory::set_low_memory_mode(window, true);
            let app = window.app_handle().clone();
            let memory_epoch = Arc::clone(&state.memory_epoch);
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(1800)).await;
                if memory_epoch.load(Ordering::Relaxed) != epoch {
                    return;
                }
                let Some(main) = app.get_webview_window("main") else {
                    return;
                };
                if activity(&main) != "hidden" {
                    return;
                }
                let busy = app
                    .try_state::<Arc<Network>>()
                    .is_some_and(|net| net.has_session_work());
                if !busy && !main.is_visible().unwrap_or(true) {
                    memory::suspend_idle_webview(&main);
                    tokio::time::sleep(Duration::from_millis(400)).await;
                    if memory_epoch.load(Ordering::Relaxed) != epoch {
                        return;
                    }
                }
                let _ = tokio::task::spawn_blocking(memory::trim_process_tree).await;
            });
        } else if previous == Some("hidden") {
            memory::resume_webview(window);
        }
    }
}

pub fn attach_window(window: &WebviewWindow) {
    let main = window.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::Focused(true) => {
            report_activity(&main);
            let app = main.app_handle();
            if app.state::<Arc<Storage>>().settings()["app"]["checkUpdates"] == true {
                app.state::<crate::updater::Updater>()
                    .check_in_background(app);
            }
        }
        WindowEvent::Focused(_) | WindowEvent::Resized(_) => report_activity(&main),
        WindowEvent::CloseRequested { api, .. } => {
            let app = main.app_handle();
            let shell = app.state::<Shell>();
            if !shell.exiting.load(Ordering::Acquire) && app.tray_by_id(TRAY_ID).is_some() {
                api.prevent_close();
                let _ = main.hide();
                report_activity(&main);
                if !shell.tray_hint.swap(true, Ordering::AcqRel) {
                    notify(
                        app,
                        "Only continua aberto",
                        "Use o ícone da bandeja para voltar ou encerrar o app.",
                        true,
                    );
                }
            } else {
                let _ = crate::media::close_floating(app);
            }
        }
        _ => {}
    });
}

fn configure_tray(app: &AppHandle, enabled: bool) -> tauri::Result<()> {
    if !enabled {
        app.remove_tray_by_id(TRAY_ID);
        return Ok(());
    }
    if app.tray_by_id(TRAY_ID).is_some() {
        return Ok(());
    }
    let open = MenuItem::with_id(app, "open-only", "Abrir Only", true, None::<&str>)?;
    let exit = MenuItem::with_id(app, "exit-only", "Sair", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[&open, &separator, &exit])?;
    let mut tray = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("Only")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open-only" => reveal(app),
            "exit-only" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                reveal(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

pub fn apply_settings(app: &AppHandle, settings: &Value, previous: Option<&Value>) {
    let changed = |section: &str, key: &str| {
        previous.is_none_or(|old| old[section][key] != settings[section][key])
    };
    if changed("app", "minimizeToTray")
        && let Err(error) = configure_tray(app, settings["app"]["minimizeToTray"] == true)
    {
        eprintln!("Only: bandeja: {error}");
    }
    if changed("app", "startWithWindows") && !app.state::<Shell>().isolated {
        let autostart = app.autolaunch();
        let result = if settings["app"]["startWithWindows"] == true {
            autostart.enable()
        } else if autostart.is_enabled().unwrap_or(false) {
            autostart.disable()
        } else {
            Ok(())
        };
        if let Err(error) = result {
            eprintln!("Only: início automático: {error}");
        }
    }
    if previous.is_none_or(|old| old["shortcuts"] != settings["shortcuts"])
        || changed("audio", "pttReleaseDelay")
    {
        register_shortcuts(app, settings);
    }
}

fn parse_shortcut(accelerator: &str) -> Result<Shortcut, String> {
    let accelerator = accelerator.replace(
        "CommandOrControl",
        if cfg!(target_os = "macos") {
            "Super"
        } else {
            "Ctrl"
        },
    );
    accelerator
        .parse::<Shortcut>()
        .map_err(|error| error.to_string())
}

pub fn test_shortcut(app: &AppHandle, value: &str) -> Value {
    if value.is_empty() {
        return json!({ "ok": true });
    }
    let shortcut = match parse_shortcut(value) {
        Ok(shortcut) => shortcut,
        Err(error) => return json!({ "ok": false, "detail": error }),
    };
    let global = app.global_shortcut();
    if global.is_registered(shortcut) {
        return json!({ "ok": true });
    }
    if global.register(shortcut).is_ok() {
        let _ = global.unregister(shortcut);
        json!({ "ok": true })
    } else {
        json!({ "ok": false, "detail": "Outro programa já usa esta combinação." })
    }
}

fn register_shortcuts(app: &AppHandle, settings: &Value) {
    let global = app.global_shortcut();
    let _ = global.unregister_all();
    let epoch = &app.state::<Shell>().ptt_epoch;
    epoch.fetch_add(1, Ordering::Relaxed);
    emit(app, "event:shortcut", &json!("ptt-up"));
    if settings["shortcuts"]["global"] != true {
        return;
    }
    let delay = Duration::from_millis(
        settings["audio"]["pttReleaseDelay"]
            .as_u64()
            .unwrap_or(300)
            .min(5000),
    );
    for (setting, action) in [
        ("toggleMute", "toggle-mute"),
        ("toggleDeafen", "toggle-deafen"),
        ("pushToTalk", "ptt-down"),
    ] {
        let value = string(&settings["shortcuts"][setting]);
        let Ok(shortcut) = parse_shortcut(value) else {
            continue;
        };
        let epoch = Arc::clone(epoch);
        let _ = global.on_shortcut(shortcut, move |app, _, event| {
            if action != "ptt-down" {
                if event.state == ShortcutState::Pressed {
                    emit(app, "event:shortcut", &json!(action));
                }
                return;
            }
            let generation = epoch.fetch_add(1, Ordering::Relaxed) + 1;
            if event.state == ShortcutState::Pressed {
                emit(app, "event:shortcut", &json!(action));
            } else {
                let app = app.clone();
                let epoch = Arc::clone(&epoch);
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(delay).await;
                    if epoch.load(Ordering::Relaxed) == generation {
                        emit(&app, "event:shortcut", &json!("ptt-up"));
                    }
                });
            }
        });
    }
}

pub fn notify_chat(app: &AppHandle, message: &Value, self_id: Option<&str>) {
    if message["fromId"].as_str() == self_id {
        return;
    }
    let settings = app.state::<Arc<Storage>>().settings();
    let notifications = &settings["notifications"];
    if notifications["desktopOnMessage"] != true
        || (notifications["onlyWhenUnfocused"] == true
            && app
                .get_webview_window("main")
                .is_some_and(|window| activity(&window) == "active"))
    {
        return;
    }
    let title = message["username"]
        .as_str()
        .filter(|name| !name.is_empty())
        .unwrap_or("Only");
    let text = string(&message["text"]).trim();
    let attachment = message["attachment"].is_object();
    let body = if notifications["showPreview"] != true {
        "Nova mensagem na sala".to_owned()
    } else if text.is_empty() && attachment {
        "Enviou uma imagem".to_owned()
    } else {
        let mut preview: String = text.chars().take(119).collect();
        if text.chars().count() > 119 {
            preview.push('…');
        }
        if attachment {
            preview.push_str(" (com imagem)");
        }
        preview
    };
    notify(app, title, &body, true);
}

#[cfg(windows)]
pub fn notify(app: &AppHandle, title: &str, body: &str, silent: bool) -> bool {
    use tauri_winrt_notification::{Sound, Toast};
    let handle = app.clone();
    Toast::new(&app.config().identifier)
        .text1(title)
        .text2(body)
        .sound((!silent).then_some(Sound::Default))
        .on_activated(move |_| {
            reveal(&handle);
            Ok(())
        })
        .show()
        .is_ok()
}

#[cfg(not(windows))]
pub fn notify(app: &AppHandle, title: &str, body: &str, _silent: bool) -> bool {
    use tauri_plugin_notification::NotificationExt;
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .is_ok()
}
