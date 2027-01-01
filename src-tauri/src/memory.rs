use tauri::{AppHandle, Manager, WebviewWindow};

/// Aplica modo econômico no WebView2 (`LOW` quando oculto/na bandeja, `NORMAL`
/// quando visível). Mantém WebRTC e áudio funcionando sem perda de qualidade,
/// mas instrui o Chromium a descartar caches de GPU, V8 e compositor.
pub fn set_low_memory_mode(window: &WebviewWindow, low: bool) {
    #[cfg(windows)]
    windows_impl::set_memory_level(window, low);
    #[cfg(not(windows))]
    let _ = (window, low);
}

/// Suspende completamente o renderer do WebView2 quando a janela está oculta na
/// bandeja e o usuário NÃO está em nenhuma sala/chamada.
pub fn suspend_idle_webview(window: &WebviewWindow) {
    #[cfg(windows)]
    windows_impl::try_suspend(window);
    #[cfg(not(windows))]
    let _ = window;
}

/// Retoma o WebView2 imediatamente antes de reexibir a janela ou processar um
/// convite `only://`.
pub fn resume_webview(window: &WebviewWindow) {
    #[cfg(windows)]
    windows_impl::resume(window);
    #[cfg(not(windows))]
    let _ = window;
}

/// Pede ao Windows para devolver páginas ociosas do working set do `Only.exe`
/// e dos processos filhos `msedgewebview2.exe` (incluindo o `gpu-process`).
pub fn trim_process_tree() {
    #[cfg(windows)]
    windows_impl::trim_working_sets();
}

/// Pulso seguro de limpeza após encerrar compartilhamento de tela ou sair de
/// uma sala: pede ao WebView2 para soltar caches de GPU/decodificador e enxuga
/// o working set logo em seguida, restaurando o nível `NORMAL` se a janela
/// continuar visível.
pub fn reclaim_after_media(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(window) = app.get_webview_window("main") {
            set_low_memory_mode(&window, true);
        }
        tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
        let _ = tokio::task::spawn_blocking(trim_process_tree).await;
        if let Some(window) = app.get_webview_window("main")
            && crate::shell::activity(&window) != "hidden"
        {
            set_low_memory_mode(&window, false);
        }
    });
}

#[cfg(windows)]
mod windows_impl {
    use std::collections::HashSet;
    use std::mem::size_of;
    use tauri::WebviewWindow;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        ICoreWebView2_3, ICoreWebView2_19,
    };
    use webview2_com::TrySuspendCompletedHandler;
    use windows::Win32::{
        Foundation::CloseHandle,
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
                TH32CS_SNAPPROCESS,
            },
            Threading::{
                GetCurrentProcess, GetCurrentProcessId, OpenProcess,
                PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_QUOTA, SetProcessWorkingSetSize,
            },
        },
    };
    use windows_core::Interface;

    pub fn set_memory_level(window: &WebviewWindow, low: bool) {
        let level = if low {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
        } else {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
        };
        let _ = window.with_webview(move |webview| unsafe {
            if let Ok(core) = webview.controller().CoreWebView2()
                && let Ok(wv19) = core.cast::<ICoreWebView2_19>()
            {
                let _ = wv19.SetMemoryUsageTargetLevel(level);
            }
        });
    }

    pub fn try_suspend(window: &WebviewWindow) {
        let _ = window.with_webview(|webview| unsafe {
            if let Ok(core) = webview.controller().CoreWebView2()
                && let Ok(wv3) = core.cast::<ICoreWebView2_3>()
            {
                let handler = TrySuspendCompletedHandler::create(Box::new(|_, _| Ok(())));
                let _ = wv3.TrySuspend(&handler);
            }
        });
    }

    pub fn resume(window: &WebviewWindow) {
        let _ = window.with_webview(|webview| unsafe {
            if let Ok(core) = webview.controller().CoreWebView2() {
                if let Ok(wv3) = core.cast::<ICoreWebView2_3>() {
                    let _ = wv3.Resume();
                }
                if let Ok(wv19) = core.cast::<ICoreWebView2_19>() {
                    let _ = wv19
                        .SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL);
                }
            }
        });
    }

    pub fn trim_working_sets() {
        unsafe {
            let _ = SetProcessWorkingSetSize(GetCurrentProcess(), usize::MAX, usize::MAX);
        }
        for pid in collect_descendant_pids() {
            unsafe {
                if let Ok(handle) =
                    OpenProcess(PROCESS_SET_QUOTA | PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
                {
                    let _ = SetProcessWorkingSetSize(handle, usize::MAX, usize::MAX);
                    let _ = CloseHandle(handle);
                }
            }
        }
    }

    fn collect_descendant_pids() -> Vec<u32> {
        let root = unsafe { GetCurrentProcessId() };
        let mut pairs = Vec::<(u32, u32)>::new();
        let Ok(snapshot) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else {
            return Vec::new();
        };
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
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
        tree.into_iter().collect()
    }
}
