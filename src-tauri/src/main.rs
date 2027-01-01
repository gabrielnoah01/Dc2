#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod activity;
mod audio_capture;
mod media;
mod memory;
mod network;
mod shell;
mod storage;
mod updater;

use activity::ActivityTracker;
use audio_capture::SystemAudio;
use chrono::Local;
use network::Network;
use serde_json::{Value, json};
use std::{path::PathBuf, sync::Arc, time::Duration};
use storage::{Storage, string};
use tauri::{AppHandle, Manager, RunEvent, State, WebviewWindow, WebviewWindowBuilder};
use tauri::{
    ipc::{InvokeBody, Request},
    webview::PageLoadEvent,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
use updater::Updater;
use url::Url;

#[tauri::command]
async fn only_request(
    app: AppHandle,
    window: WebviewWindow,
    network: State<'_, Arc<Network>>,
    storage: State<'_, Arc<Storage>>,
    tracker: State<'_, Arc<ActivityTracker>>,
    updater: State<'_, Updater>,
    method: String,
    payload: Value,
) -> Result<Value, String> {
    if window.label() != "main" {
        return Err("Janela inválida.".to_owned());
    }
    let response = match method.as_str() {
        "getSettings" => storage.settings(),
        "updateSettings" | "resetSettings" => {
            let previous = storage.settings();
            let settings = if method == "resetSettings" {
                storage.reset()
            } else {
                storage.update(&payload)
            }
            .map_err(|error| format!("Não foi possível salvar as configurações. {error}"))?;
            shell::apply_settings(&app, &settings, Some(&previous));
            shell::emit(&app, "event:settings", &settings);
            if settings["app"]["checkUpdates"] == true && previous["app"]["checkUpdates"] != true {
                let update_app = app.clone();
                tauri::async_runtime::spawn(async move {
                    update_app.state::<Updater>().check(&update_app).await;
                });
            }
            if settings["profile"]["shareActivity"] != previous["profile"]["shareActivity"]
                || settings["profile"]["shareMusic"] != previous["profile"]["shareMusic"]
            {
                let poll_app = app.clone();
                let poll_tracker = Arc::clone(tracker.inner());
                let share_activity = settings["profile"]["shareActivity"] == true;
                let share_music = settings["profile"]["shareMusic"] == true;
                tauri::async_runtime::spawn(async move {
                    if let Ok((snapshot, _)) = tokio::task::spawn_blocking(move || {
                        poll_tracker.poll(share_activity, share_music)
                    })
                    .await
                    {
                        shell::emit(&poll_app, "event:local-activity", &snapshot.to_json());
                    }
                });
            }
            settings
        }
        "openExternal" => {
            let raw = string(&payload).trim();
            let opened = Url::parse(raw)
                .ok()
                .filter(|url| matches!(url.scheme(), "http" | "https") && url.host_str().is_some())
                .is_some_and(|url| app.opener().open_url(url.as_str(), None::<&str>).is_ok());
            json!(opened)
        }
        "getLocalActivity" => {
            let settings = storage.settings();
            let share_activity = settings["profile"]["shareActivity"] == true;
            let share_music = settings["profile"]["shareMusic"] == true;
            let poll_tracker = Arc::clone(tracker.inner());
            let (snapshot, changed) = tokio::task::spawn_blocking(move || {
                poll_tracker.poll(share_activity, share_music)
            })
            .await
            .map_err(|error| error.to_string())?;
            let json_snapshot = snapshot.to_json();
            if changed {
                shell::emit(&app, "event:local-activity", &json_snapshot);
            }
            json_snapshot
        }
        "testShortcut" => shell::test_shortcut(&app, string(&payload)),
        "takePendingInvite" => json!(
            app.state::<shell::Shell>()
                .pending_invite
                .lock()
                .unwrap()
                .take()
        ),
        "windowActivity" => json!(shell::activity(&window)),
        "windowCommand" => {
            match string(&payload) {
                "minimize" => window.minimize(),
                "toggleMaximize" => match window.is_maximized() {
                    Ok(true) => window.unmaximize(),
                    Ok(false) => window.maximize(),
                    Err(error) => Err(error),
                },
                "close" => window.close(),
                _ => return Err("Ação de janela inválida.".to_owned()),
            }
            .map_err(|error| error.to_string())?;
            shell::report_activity(&window);
            Value::Null
        }
        "floatOnTop" => {
            media::float_on_top(&app, payload == true).map_err(|error| error.to_string())?;
            Value::Null
        }
        "floatClose" => {
            media::close_floating(&app).map_err(|error| error.to_string())?;
            Value::Null
        }
        "floatToggleFullscreen" => {
            media::toggle_floating_fullscreen(&app).map_err(|error| error.to_string())?;
            Value::Null
        }
        "hideSharingIndicator" => {
            media::hide_sharing_indicator();
            Value::Null
        }
        "checkUpdate" => updater.check(&app).await,
        "getUpdateStatus" => updater.status(),
        "installUpdate" => {
            if updater.status()["state"] == "ready" {
                let _ = tokio::time::timeout(Duration::from_secs(3), network.shutdown()).await;
            }
            updater.install(&app)?;
            Value::Null
        }
        "notifyMutedSpeech" => {
            let prefs = storage.settings();
            let notify = prefs["notifications"]["mutedSpeechReminder"] == true
                && network.in_session().await
                && shell::activity(&window) != "active";
            json!(
                notify
                    && shell::notify(
                        &app,
                        "Only · Microfone mutado",
                        "Você está falando. Reative o microfone para a sala ouvir.",
                        prefs["notifications"]["volume"].as_f64().unwrap_or(0.0) <= 0.0
                    )
            )
        }
        "listConversations" => {
            let data = Arc::clone(storage.inner());
            tauri::async_runtime::spawn_blocking(move || data.list())
                .await
                .map_err(|error| error.to_string())?
        }
        "deleteConversation" | "clearConversation" => {
            let data = Arc::clone(storage.inner());
            let clear_only = method == "clearConversation";
            tauri::async_runtime::spawn_blocking(move || data.remove(string(&payload), clear_only))
                .await
                .map_err(|error| error.to_string())?
                .map_err(|error| error.to_string())?;
            Value::Null
        }
        _ => {
            if method == "setScreenShare" {
                if payload == true {
                    media::hide_sharing_indicator();
                } else {
                    app.state::<SystemAudio>().stop();
                    memory::reclaim_after_media(&app);
                }
            } else if method == "leave" {
                app.state::<SystemAudio>().stop();
                memory::reclaim_after_media(&app);
            }
            let entering = matches!(method.as_str(), "createServer" | "joinServer");
            let response = network
                .inner()
                .dispatch(&method, payload)
                .await
                .ok_or_else(|| "Ação desconhecida.".to_owned())?;
            if entering && response["ok"] == true {
                let poll_app = app.clone();
                let poll_storage = Arc::clone(storage.inner());
                let poll_tracker = Arc::clone(tracker.inner());
                tauri::async_runtime::spawn(async move {
                    let settings = poll_storage.settings();
                    let share_activity = settings["profile"]["shareActivity"] == true;
                    let share_music = settings["profile"]["shareMusic"] == true;
                    if let Ok((snapshot, _)) = tokio::task::spawn_blocking(move || {
                        poll_tracker.poll(share_activity, share_music)
                    })
                    .await
                    {
                        shell::emit(&poll_app, "event:local-activity", &snapshot.to_json());
                    }
                });
            }
            response
        }
    };
    Ok(response)
}

#[tauri::command]
async fn start_system_audio(
    window: WebviewWindow,
    audio: State<'_, SystemAudio>,
) -> Result<String, String> {
    if window.label() != "main" {
        return Err("Janela inválida.".to_owned());
    }
    audio.start().await
}

#[tauri::command]
async fn stop_system_audio(
    window: WebviewWindow,
    audio: State<'_, SystemAudio>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Janela inválida.".to_owned());
    }
    audio.stop();
    Ok(())
}

#[tauri::command]
async fn save_clip(
    app: AppHandle,
    window: WebviewWindow,
    network: State<'_, Arc<Network>>,
    request: Request<'_>,
) -> Result<Value, String> {
    let invalid = || json!({ "ok": false, "error": "Clipe inválido." });
    let InvokeBody::Raw(bytes) = request.body() else {
        return Ok(invalid());
    };
    let name = match request
        .headers()
        .get("x-only-clip-kind")
        .and_then(|value| value.to_str().ok())
    {
        Some("voice") => "voz",
        Some("screen") => "tela",
        _ => return Ok(invalid()),
    };
    if window.label() != "main"
        || bytes.len() < 4
        || bytes.len() > 18 * 1024 * 1024
        || !network.in_session().await
    {
        return Ok(invalid());
    }
    if !bytes.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
        return Ok(json!({ "ok": false, "error": "O formato do clipe não foi reconhecido." }));
    }
    let (send, recv) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Salvar clipe")
        .set_file_name(format!(
            "Only-{name}-{}.webm",
            Local::now().format("%Y-%m-%dT%H-%M-%S")
        ))
        .add_filter("WebM", &["webm"])
        .set_parent(&window)
        .save_file(move |path| {
            let _ = send.send(path);
        });
    let Some(path) = recv.await.map_err(|error| error.to_string())? else {
        return Ok(json!({ "ok": true, "data": false }));
    };
    let path = path.into_path().map_err(|error| error.to_string())?;
    Ok(match tokio::fs::write(path, bytes).await {
        Ok(()) => json!({ "ok": true, "data": true }),
        Err(_) => json!({ "ok": false, "error": "Não foi possível salvar o clipe." }),
    })
}

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let path_override = std::env::var_os("ONLY_DATA_DIR").map(PathBuf::from);
    let isolated = path_override.is_some() || app.config().identifier.ends_with(".releasetest");
    let profile = match path_override {
        Some(path) => path,
        None if isolated => app.path().app_data_dir()?,
        None => app.path().data_dir()?.join("only"),
    };
    std::fs::create_dir_all(&profile)?;
    let storage = Arc::new(Storage::new(profile.clone()));
    let tracker = Arc::new(ActivityTracker::default());
    app.manage(Arc::clone(&storage));
    app.manage(Arc::clone(&tracker));
    app.manage(shell::Shell::new(isolated));
    app.manage(Updater::new());
    app.manage(SystemAudio::default());

    let emit_app = app.handle().clone();
    let data_app = app.handle().clone();
    let data = Arc::clone(&storage);
    let network = Network::new(
        move |event, payload| {
            if event == "event:chat" {
                let app = emit_app.clone();
                let message = payload.clone();
                tauri::async_runtime::spawn(async move {
                    let self_id = app.state::<Arc<Network>>().self_id();
                    shell::notify_chat(&app, &message, self_id.as_deref());
                });
            }
            shell::emit(&emit_app, event, &payload);
        },
        move |method, payload| {
            let response = data.network_data(method, payload);
            if matches!(method, "lastSession" | "closedInvite") && response.is_object() {
                shell::emit(&data_app, "event:settings", &response);
            }
            response
        },
    );
    let network = Arc::new(network);
    app.manage(Arc::clone(&network));

    let hidden = std::env::args().any(|arg| arg == "--hidden");
    let window_config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "main")
        .ok_or("Configuração da janela principal ausente.")?;
    let dev_url = app.config().build.dev_url.clone();
    let window = WebviewWindowBuilder::from_config(app, window_config)?
        .data_directory(profile.join("webview2"))
        .enable_clipboard_access()
        .on_navigation(move |url| {
            (url.scheme() == "https" && url.host_str() == Some("tauri.localhost"))
                || (tauri::is_dev()
                    && dev_url
                        .as_ref()
                        .is_some_and(|dev| dev.origin() == url.origin()))
        })
        .on_new_window(media::floating_window_handler(app.handle().clone()))
        .on_page_load(move |window, page| {
            if page.event() == PageLoadEvent::Finished {
                if !hidden || window.app_handle().tray_by_id("only-tray").is_none() {
                    let _ = window.show();
                }
                shell::report_activity(&window);
            }
        })
        .build()?;
    shell::attach_window(&window);
    shell::receive_invite(app.handle(), std::env::args());
    shell::apply_settings(app.handle(), &storage.settings(), None);
    let updater_storage = Arc::clone(&storage);
    app.state::<Updater>().start(app.handle(), move || {
        updater_storage.settings()["app"]["checkUpdates"] == true
    });
    let activity_storage = Arc::clone(&storage);
    let activity_tracker = Arc::clone(&tracker);
    let activity_network = Arc::clone(&network);
    let activity_app = app.handle().clone();
    tauri::async_runtime::spawn(async move {
        let mut first = true;
        loop {
            if !first {
                tokio::time::sleep(Duration::from_secs(60)).await;
            }
            first = false;
            let in_session = activity_network.in_session().await;
            let hidden = activity_app
                .get_webview_window("main")
                .is_none_or(|window| shell::activity(&window) == "hidden");
            // Na bandeja fora de sala não acorda o WebView2 nem varre processos.
            if !in_session && hidden {
                continue;
            }
            let settings = activity_storage.settings();
            let share_activity = settings["profile"]["shareActivity"] == true;
            let share_music = settings["profile"]["shareMusic"] == true;
            let tracker_ref = Arc::clone(&activity_tracker);
            if let Ok((snapshot, changed)) = tokio::task::spawn_blocking(move || {
                tracker_ref.poll(share_activity, share_music)
            })
            .await
                && changed
            {
                shell::emit(&activity_app, "event:local-activity", &snapshot.to_json());
            }
        }
    });
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(3600)).await;
            let data = Arc::clone(&storage);
            let _ = tauri::async_runtime::spawn_blocking(move || data.prune()).await;
        }
    });
    Ok(())
}

fn main() {
    let workers = std::thread::available_parallelism().map_or(2, |count| count.get().clamp(2, 4));
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(workers)
        .enable_all()
        .build()
        .expect("Não foi possível iniciar o processamento assíncrono.");
    tauri::async_runtime::set(runtime.handle().clone());
    let mut builder = tauri::Builder::default();
    if std::env::var("ONLY_ALLOW_MULTIPLE").as_deref() != Ok("1") {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _| {
            shell::receive_invite(app, args);
            shell::reveal(app);
        }));
    }
    let app = builder
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .app_name("Only")
                .arg("--hidden")
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            only_request,
            save_clip,
            start_system_audio,
            stop_system_audio
        ])
        .setup(setup)
        .build(tauri::generate_context!())
        .expect("Não foi possível iniciar o Only");
    app.run(|app, event| {
        if let RunEvent::ExitRequested { api, .. } = event
            && let Some(shell) = app.try_state::<shell::Shell>()
            && !shell
                .exiting
                .swap(true, std::sync::atomic::Ordering::AcqRel)
        {
            api.prevent_exit();
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                if let Some(audio) = app.try_state::<SystemAudio>() {
                    audio.stop();
                }
                if let Some(network) = app.try_state::<Arc<Network>>() {
                    let _ = tokio::time::timeout(Duration::from_secs(3), network.shutdown()).await;
                }
                app.state::<Updater>().install_on_exit(&app);
                app.exit(0);
            });
        }
    });
}
