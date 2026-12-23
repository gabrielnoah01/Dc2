use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::{Update, UpdaterExt};

const RELEASES: &str = "https://github.com/gabrielnoah01/Dc2/releases/latest";
const START_DELAY: Duration = Duration::from_secs(4);
const CHECK_INTERVAL: Duration = Duration::from_secs(15 * 60);
const MIN_CHECK_GAP: Duration = Duration::from_secs(5 * 60);

#[derive(Clone, Copy, PartialEq, Eq)]
enum Channel {
    Installed,
    Portable,
    Store,
}

#[derive(Clone)]
pub struct Updater {
    channel: Channel,
    inner: Arc<Mutex<UpdateState>>,
}

struct UpdateState {
    status: Value,
    last_check: Option<Instant>,
    busy: bool,
    pending: Option<(Update, Vec<u8>)>,
    notified_version: Option<String>,
}

impl Updater {
    pub fn new() -> Self {
        let channel = if store_managed() {
            Channel::Store
        } else if std::env::current_exe()
            .is_ok_and(|exe| exe.with_file_name(".only-installed").is_file())
        {
            Channel::Installed
        } else {
            Channel::Portable
        };
        let status = json!({"state": if channel == Channel::Store { "store" } else { "idle" }});
        Self {
            channel,
            inner: Arc::new(Mutex::new(UpdateState {
                status,
                last_check: None,
                busy: false,
                pending: None,
                notified_version: None,
            })),
        }
    }

    pub fn status(&self) -> Value {
        self.inner.lock().expect("update state").status.clone()
    }

    pub fn start(&self, app: &AppHandle, enabled: impl Fn() -> bool + Send + Sync + 'static) {
        if self.channel == Channel::Store || !feed_configured(app) {
            return;
        }
        let app = app.clone();
        let updater = self.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(START_DELAY).await;
            loop {
                if enabled() {
                    updater.check_in_background(&app);
                }
                tokio::time::sleep(CHECK_INTERVAL).await;
            }
        });
    }

    pub fn check_in_background(&self, app: &AppHandle) {
        self.schedule_check(app, true);
    }

    pub async fn check(&self, app: &AppHandle) -> Value {
        self.schedule_check(app, false);
        self.status()
    }

    fn schedule_check(&self, app: &AppHandle, background: bool) {
        if self.channel == Channel::Store {
            return;
        }
        if !feed_configured(app) {
            if !background {
                self.publish(
                    app,
                    json!({
                        "state": "unavailable",
                        "detail": "O atualizador está disponível nas compilações configuradas para distribuição."
                    }),
                );
            }
            return;
        }
        {
            let mut state = self.inner.lock().expect("update state");
            let recently_checked = state
                .last_check
                .is_some_and(|at| at.elapsed() < MIN_CHECK_GAP);
            if state.busy || state.pending.is_some() || (background && recently_checked) {
                return;
            }
            state.busy = true;
            state.last_check = Some(Instant::now());
        }
        self.publish(app, json!({"state": "checking"}));
        let app = app.clone();
        let updater = self.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(error) = updater.download(&app).await {
                updater.publish(&app, json!({"state": "unavailable", "detail": error}));
            }
            updater.inner.lock().expect("update state").busy = false;
        });
    }

    async fn download(&self, app: &AppHandle) -> Result<(), String> {
        let check = app
            .updater_builder()
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|error| error.to_string())?;
        let Some(update) = check.check().await.map_err(|error| error.to_string())? else {
            self.publish(app, json!({"state": "idle"}));
            return Ok(());
        };
        if update.download_url.scheme() != "https"
            && !(update.download_url.scheme() == "http"
                && update.download_url.host_str() == Some("127.0.0.1")
                && app.config().plugins.0["updater"]["dangerousInsecureTransportProtocol"] == true)
        {
            return Err("O download da atualização deve usar HTTPS.".into());
        }
        let version = update.version.clone();
        if self.channel == Channel::Portable {
            self.publish(app, json!({"state": "available", "version": version}));
            return Ok(());
        }
        self.publish(
            app,
            json!({"state": "downloading", "version": version, "percent": 0}),
        );
        let at = Instant::now();
        let mut last_report = None;
        let mut received = 0u64;
        let bytes = update
            .download(
                |chunk, total| {
                    received = received.saturating_add(chunk as u64);
                    let percent = total
                        .filter(|&size| size > 0)
                        .map_or(0, |size| (received.saturating_mul(100) / size).min(100));
                    if last_report == Some(percent) {
                        return;
                    }
                    last_report = Some(percent);
                    let speed = (received as f64 / at.elapsed().as_secs_f64()) as u64;
                    self.publish(
                        app,
                        json!({
                            "state": "downloading", "version": version, "percent": percent,
                            "speed": speed, "transferred": received, "total": total,
                        }),
                    );
                },
                || {},
            )
            .await
            .map_err(|error| error.to_string())?;
        self.inner.lock().expect("update state").pending = Some((update, bytes));
        self.publish(app, json!({"state": "ready", "version": version}));
        Ok(())
    }

    pub fn install(&self, app: &AppHandle) -> Result<(), String> {
        if self.channel == Channel::Portable && self.status()["state"] == "available" {
            return app
                .opener()
                .open_url(RELEASES, None::<&str>)
                .map_err(|error| error.to_string());
        }
        self.apply_install(app, true)
    }

    fn apply_install(&self, app: &AppHandle, restart: bool) -> Result<(), String> {
        let pending = self.inner.lock().expect("update state").pending.take();
        if let Some((update, bytes)) = pending {
            if let Err(error) = update.restart_after_install(restart).install(bytes) {
                // The caller will also receive the error. A new check can retry the download.
                let detail = error.to_string();
                self.publish(app, json!({"state": "unavailable", "detail": detail}));
                return Err(detail);
            }
        }
        Ok(())
    }

    pub fn install_on_exit(&self, app: &AppHandle) {
        if self.channel == Channel::Installed {
            let _ = self.apply_install(app, false);
        }
    }

    fn publish(&self, app: &AppHandle, status: Value) {
        let notify = {
            let mut state = self.inner.lock().expect("update state");
            state.status = status.clone();
            let version = status["version"].as_str().filter(|version| {
                matches!(status["state"].as_str(), Some("ready" | "available"))
                    && state.notified_version.as_deref() != Some(version)
            });
            if let Some(version) = version {
                state.notified_version = Some(version.to_owned());
            }
            version
        };
        if let Some(version) = notify {
            let body = if self.channel == Channel::Portable {
                format!("A versão {version} está disponível para baixar.")
            } else {
                format!("A versão {version} está pronta para instalar.")
            };
            let _ = app
                .notification()
                .builder()
                .title("Atualização do Only")
                .body(body)
                .show();
        }
        let _ = app.emit("event:update", status);
    }
}

fn feed_configured(app: &AppHandle) -> bool {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|config| config.get("pubkey"))
        .and_then(Value::as_str)
        .is_some_and(|key| !key.is_empty())
}

#[cfg(windows)]
fn store_managed() -> bool {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentPackageFullName(length: *mut u32, name: *mut u16) -> i32;
    }
    const ERROR_INSUFFICIENT_BUFFER: i32 = 122;
    let mut length = 0;
    // A process with package identity reports the required length with a zero-sized buffer.
    unsafe {
        GetCurrentPackageFullName(&mut length, std::ptr::null_mut()) == ERROR_INSUFFICIENT_BUFFER
    }
}

#[cfg(not(windows))]
fn store_managed() -> bool {
    false
}
