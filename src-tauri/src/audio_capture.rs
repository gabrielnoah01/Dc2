use futures_util::{SinkExt, StreamExt};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use tokio::{net::TcpListener, sync::mpsc};
use tokio_tungstenite::{
    accept_hdr_async,
    tungstenite::{
        Message,
        handshake::server::{ErrorResponse, Request, Response},
        http::StatusCode,
    },
};

#[derive(Default)]
pub struct SystemAudio {
    active: Mutex<Option<CaptureHandle>>,
}

struct CaptureHandle {
    stop: Arc<AtomicBool>,
    task: tokio::task::AbortHandle,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Drop for CaptureHandle {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        self.task.abort();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl SystemAudio {
    pub async fn start(&self) -> Result<String, String> {
        self.stop();

        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(|error| format!("Não foi possível abrir o canal local de áudio: {error}"))?;
        let port = listener
            .local_addr()
            .map_err(|error| error.to_string())?
            .port();

        let mut raw_token = [0u8; 24];
        getrandom::fill(&mut raw_token)
            .map_err(|error| format!("Falha ao gerar token de áudio: {error}"))?;
        let token: String = raw_token.iter().map(|b| format!("{b:02x}")).collect();
        let expected_query = format!("token={token}");

        let stop = Arc::new(AtomicBool::new(false));
        let (tx, mut rx) = mpsc::channel::<Vec<u8>>(8);
        let thread = start_capture(Arc::clone(&stop), tx)?;

        let task_stop = Arc::clone(&stop);
        let task = tokio::spawn(async move {
            let accepted =
                tokio::time::timeout(std::time::Duration::from_secs(10), listener.accept()).await;
            let Ok(Ok((stream, _))) = accepted else {
                task_stop.store(true, Ordering::Release);
                return;
            };
            drop(listener);
            let _ = stream.set_nodelay(true);

            let ws = accept_hdr_async(stream, |req: &Request, resp: Response| {
                if req.uri().query() == Some(expected_query.as_str()) {
                    Ok(resp)
                } else {
                    let mut err = ErrorResponse::new(None);
                    *err.status_mut() = StatusCode::UNAUTHORIZED;
                    Err(err)
                }
            })
            .await;

            let Ok(ws) = ws else {
                task_stop.store(true, Ordering::Release);
                return;
            };

            let (mut sink, mut incoming) = ws.split();
            loop {
                tokio::select! {
                    chunk = rx.recv() => {
                        let Some(bytes) = chunk else { break };
                        if sink.send(Message::Binary(bytes.into())).await.is_err() {
                            break;
                        }
                    }
                    msg = incoming.next() => {
                        match msg {
                            None | Some(Err(_)) | Some(Ok(Message::Close(_))) => break,
                            _ => {}
                        }
                    }
                }
            }
            task_stop.store(true, Ordering::Release);
        })
        .abort_handle();

        *self.active.lock().unwrap() = Some(CaptureHandle {
            stop,
            task,
            thread: Some(thread),
        });

        Ok(format!("ws://127.0.0.1:{port}/?token={token}"))
    }

    pub fn stop(&self) {
        if let Some(existing) = self.active.lock().unwrap().take() {
            existing.stop.store(true, Ordering::Release);
            existing.task.abort();
            std::thread::spawn(move || drop(existing));
        }
    }
}

#[cfg(not(windows))]
fn start_capture(
    _stop: Arc<AtomicBool>,
    _tx: mpsc::Sender<Vec<u8>>,
) -> Result<std::thread::JoinHandle<()>, String> {
    Err("A captura nativa de áudio do sistema está disponível apenas no Windows.".to_owned())
}

#[cfg(windows)]
fn start_capture(
    stop: Arc<AtomicBool>,
    tx: mpsc::Sender<Vec<u8>>,
) -> Result<std::thread::JoinHandle<()>, String> {
    let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel::<Result<(), String>>(1);
    let thread = std::thread::Builder::new()
        .name("only-system-audio".into())
        .spawn(move || {
            windows_impl::capture_loop(stop, ready_tx, move |bytes| {
                match tx.try_send(bytes) {
                    Ok(()) => true,
                    Err(mpsc::error::TrySendError::Full(_)) => true,
                    Err(mpsc::error::TrySendError::Closed(_)) => false,
                }
            });
        })
        .map_err(|error| format!("Não foi possível iniciar a captura de áudio: {error}"))?;

    match ready_rx.recv() {
        Ok(Ok(())) => Ok(thread),
        Ok(Err(error)) => {
            let _ = thread.join();
            Err(error)
        }
        Err(_) => {
            let _ = thread.join();
            Err("A captura de áudio do sistema encerrou antes de iniciar.".to_owned())
        }
    }
}

#[cfg(windows)]
mod windows_impl {
    use std::{
        mem::size_of,
        sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
            mpsc::SyncSender,
        },
    };
    use windows::Win32::{
        Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0},
        Media::Audio::{
            AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED,
            AUDCLNT_STREAMFLAGS_EVENTCALLBACK, AUDCLNT_STREAMFLAGS_LOOPBACK,
            AUDIOCLIENT_ACTIVATION_PARAMS, AUDIOCLIENT_ACTIVATION_PARAMS_0,
            AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK, AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS,
            ActivateAudioInterfaceAsync, IActivateAudioInterfaceAsyncOperation,
            IActivateAudioInterfaceCompletionHandler,
            IActivateAudioInterfaceCompletionHandler_Impl, IAudioCaptureClient, IAudioClient,
            PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
            VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, WAVE_FORMAT_PCM, WAVEFORMATEX,
        },
        System::{
            Com::{
                BLOB, COINIT_MULTITHREADED, CoInitializeEx, CoUninitialize, IAgileObject,
                IAgileObject_Impl,
                StructuredStorage::{
                    PROPVARIANT, PROPVARIANT_0, PROPVARIANT_0_0, PROPVARIANT_0_0_0,
                },
            },
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
                TH32CS_SNAPPROCESS,
            },
            Threading::{CreateEventW, GetCurrentProcessId, SetEvent, WaitForSingleObject},
            Variant::VT_BLOB,
        },
    };
    use windows_core::{HRESULT, IUnknown, Interface, Ref, Result as WinResult, implement};

    const SAMPLE_RATE: u32 = 48_000;
    const CHANNELS: u16 = 2;
    const BITS_PER_SAMPLE: u16 = 16;
    const BLOCK_ALIGN: u16 = CHANNELS * (BITS_PER_SAMPLE / 8);

    #[implement(IActivateAudioInterfaceCompletionHandler, IAgileObject)]
    struct ActivationHandler {
        event: HANDLE,
    }

    // SAFETY: Windows HANDLE values can be signaled from the MTA activation callback thread.
    unsafe impl Send for ActivationHandler {}
    unsafe impl Sync for ActivationHandler {}

    impl IAgileObject_Impl for ActivationHandler_Impl {}

    impl IActivateAudioInterfaceCompletionHandler_Impl for ActivationHandler_Impl {
        fn ActivateCompleted(
            &self,
            _activateoperation: Ref<'_, IActivateAudioInterfaceAsyncOperation>,
        ) -> WinResult<()> {
            unsafe {
                let _ = SetEvent(self.event);
            }
            Ok(())
        }
    }

    struct ComGuard;
    impl Drop for ComGuard {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }

    struct HandleGuard(HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }

    pub fn capture_loop(
        stop: Arc<AtomicBool>,
        ready_tx: SyncSender<Result<(), String>>,
        mut on_pcm: impl FnMut(Vec<u8>) -> bool,
    ) {
        let init = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if init.is_err() {
            let _ = ready_tx.send(Err("Falha ao inicializar COM para captura de áudio.".into()));
            return;
        }
        let _com = ComGuard;

        let setup = activate_and_initialize();
        let (audio_client, capture_client, data_event) = match setup {
            Ok(parts) => {
                let _ = ready_tx.send(Ok(()));
                parts
            }
            Err(error) => {
                let _ = ready_tx.send(Err(error));
                return;
            }
        };

        // Envia pacotes de 20 ms (960 frames estéreo = 3840 bytes, 50 pacotes/s).
        const CHUNK_BYTES: usize = 960 * (BLOCK_ALIGN as usize);
        let mut buffer = Vec::<u8>::with_capacity(CHUNK_BYTES * 2);

        while !stop.load(Ordering::Acquire) {
            let wait = unsafe { WaitForSingleObject(data_event.0, 25) };
            if stop.load(Ordering::Acquire) {
                break;
            }
            if wait != WAIT_OBJECT_0 {
                continue;
            }

            loop {
                let packet_frames = match unsafe { capture_client.GetNextPacketSize() } {
                    Ok(frames) => frames,
                    Err(_) => break,
                };
                if packet_frames == 0 {
                    break;
                }

                let mut data_ptr = std::ptr::null_mut();
                let mut frames = 0u32;
                let mut flags = 0u32;
                let read = unsafe {
                    capture_client.GetBuffer(&mut data_ptr, &mut frames, &mut flags, None, None)
                };
                if read.is_err() {
                    break;
                }

                let byte_len = frames as usize * BLOCK_ALIGN as usize;
                if byte_len > 0 {
                    if (flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32) != 0 || data_ptr.is_null() {
                        buffer.resize(buffer.len() + byte_len, 0);
                    } else {
                        let slice = unsafe { std::slice::from_raw_parts(data_ptr, byte_len) };
                        buffer.extend_from_slice(slice);
                    }
                }
                let _ = unsafe { capture_client.ReleaseBuffer(frames) };

                while buffer.len() >= CHUNK_BYTES {
                    let chunk: Vec<u8> = buffer.drain(..CHUNK_BYTES).collect();
                    if !on_pcm(chunk) {
                        stop.store(true, Ordering::Release);
                        break;
                    }
                }
                if stop.load(Ordering::Acquire) {
                    break;
                }
            }
        }

        unsafe {
            let _ = audio_client.Stop();
        }
        drop(capture_client);
        drop(audio_client);
        drop(data_event);
    }

    /// Localiza o PID raiz do processo `msedgewebview2.exe` filho direto do
    /// `Only.exe`.
    ///
    /// No Windows, o áudio WebRTC do Tauri é reproduzido pelo processo filho
    /// `msedgewebview2.exe` (`audio.mojom.AudioService`), que fica sob o processo
    /// navegador do WebView2. Por causa da fronteira de job/sandbox do WebView2,
    /// passar o PID do `Only.exe` em `PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE`
    /// não exclui o `AudioService` e devolve a voz da sala em eco na transmissão.
    /// Excluir a árvore do processo raiz `msedgewebview2.exe` elimina o eco da
    /// chamada (inclusive se o `AudioService` reiniciar durante a transmissão) sem
    /// afetar outros aplicativos ou outras instâncias do WebView2.
    fn resolve_exclusion_pid() -> u32 {
        let current_pid = unsafe { GetCurrentProcessId() };
        let processes = snapshot_processes();
        select_exclusion_pid(current_pid, &processes)
    }

    fn snapshot_processes() -> Vec<(u32, u32, String)> {
        let mut list = Vec::new();
        let Ok(snapshot) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else {
            return list;
        };
        let _guard = HandleGuard(snapshot);
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if unsafe { Process32FirstW(snapshot, &mut entry) }.is_ok() {
            loop {
                let len = entry
                    .szExeFile
                    .iter()
                    .position(|&ch| ch == 0)
                    .unwrap_or(entry.szExeFile.len());
                let name = String::from_utf16_lossy(&entry.szExeFile[..len]).to_ascii_lowercase();
                list.push((entry.th32ProcessID, entry.th32ParentProcessID, name));
                if unsafe { Process32NextW(snapshot, &mut entry) }.is_err() {
                    break;
                }
            }
        }
        list
    }

    fn select_exclusion_pid(current_pid: u32, processes: &[(u32, u32, String)]) -> u32 {
        let candidates: Vec<u32> = processes
            .iter()
            .filter(|&&(_, ppid, ref name)| ppid == current_pid && name == "msedgewebview2.exe")
            .map(|&(pid, _, _)| pid)
            .collect();

        if candidates.is_empty() {
            return current_pid;
        }

        // Prefere o processo navegador do WebView2 (que possui filhos como
        // renderer, GPU e AudioService) caso exista mais de um filho direto.
        candidates
            .into_iter()
            .max_by_key(|&candidate| {
                processes
                    .iter()
                    .filter(|&&(_, ppid, _)| ppid == candidate)
                    .count()
            })
            .unwrap_or(current_pid)
    }

    fn activate_and_initialize() -> Result<(IAudioClient, IAudioCaptureClient, HandleGuard), String>
    {
        let activation_event = HandleGuard(
            unsafe { CreateEventW(None, true, false, None) }.map_err(|error| {
                format!("Não foi possível criar evento de ativação de áudio: {error}")
            })?,
        );

        let exclude_pid = resolve_exclusion_pid();
        let mut params = AUDIOCLIENT_ACTIVATION_PARAMS {
            ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
            Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
                ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                    TargetProcessId: exclude_pid,
                    ProcessLoopbackMode: PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
                },
            },
        };

        // ManuallyDrop evita que PROPVARIANT::drop chame PropVariantClear/CoTaskMemFree
        // no ponteiro de stack `params`.
        let prop = std::mem::ManuallyDrop::new(PROPVARIANT {
            Anonymous: PROPVARIANT_0 {
                Anonymous: std::mem::ManuallyDrop::new(PROPVARIANT_0_0 {
                    vt: VT_BLOB,
                    wReserved1: 0,
                    wReserved2: 0,
                    wReserved3: 0,
                    Anonymous: PROPVARIANT_0_0_0 {
                        blob: BLOB {
                            cbSize: size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
                            pBlobData: (&mut params as *mut AUDIOCLIENT_ACTIVATION_PARAMS)
                                .cast::<u8>(),
                        },
                    },
                }),
            },
        });

        let handler: IActivateAudioInterfaceCompletionHandler = ActivationHandler {
            event: activation_event.0,
        }
        .into();

        let operation = unsafe {
            ActivateAudioInterfaceAsync(
                VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
                &IAudioClient::IID,
                Some(&*prop),
                &handler,
            )
        }
        .map_err(|error| {
            format!("O Windows não suporta captura de áudio sem eco nesta versão ({error}).")
        })?;

        let waited = unsafe { WaitForSingleObject(activation_event.0, 5_000) };
        if waited != WAIT_OBJECT_0 {
            return Err("Tempo esgotado ao ativar a captura de áudio do Windows.".into());
        }

        let mut activate_hr = HRESULT(0);
        let mut activated: Option<IUnknown> = None;
        unsafe { operation.GetActivateResult(&mut activate_hr, &mut activated) }
            .map_err(|error| format!("Falha ao obter interface de áudio do Windows: {error}"))?;
        activate_hr.ok().map_err(|error| {
            format!("O Windows recusou a captura de áudio do sistema ({error}).")
        })?;

        let audio_client: IAudioClient = activated
            .ok_or_else(|| "Interface de áudio do Windows ausente.".to_owned())?
            .cast()
            .map_err(|error| format!("Interface de áudio incompatível: {error}"))?;

        let format = WAVEFORMATEX {
            wFormatTag: WAVE_FORMAT_PCM as u16,
            nChannels: CHANNELS,
            nSamplesPerSec: SAMPLE_RATE,
            nAvgBytesPerSec: SAMPLE_RATE * BLOCK_ALIGN as u32,
            nBlockAlign: BLOCK_ALIGN,
            wBitsPerSample: BITS_PER_SAMPLE,
            cbSize: 0,
        };

        // Documentação oficial da Microsoft (ApplicationLoopback): o endpoint
        // virtual já faz conversão para o WAVEFORMATEX pedido e usa duração 0.
        let flags = AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK;
        unsafe {
            audio_client.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                flags,
                0,
                0,
                &format,
                None,
            )
        }
        .map_err(|error| format!("Não foi possível inicializar a captura de áudio: {error}"))?;

        let data_event = HandleGuard(
            unsafe { CreateEventW(None, false, false, None) }
                .map_err(|error| format!("Não foi possível criar evento de áudio: {error}"))?,
        );
        unsafe { audio_client.SetEventHandle(data_event.0) }
            .map_err(|error| format!("Não foi possível configurar o evento de áudio: {error}"))?;

        let capture_client: IAudioCaptureClient = unsafe { audio_client.GetService() }
            .map_err(|error| format!("Não foi possível abrir o serviço de captura: {error}"))?;

        unsafe { audio_client.Start() }
            .map_err(|error| format!("Não foi possível iniciar o fluxo de áudio: {error}"))?;

        Ok((audio_client, capture_client, data_event))
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::sync::atomic::AtomicUsize;

        #[test]
        fn selects_webview2_browser_root_for_loopback_exclusion() {
            let procs = vec![
                (6464, 9940, "only.exe".to_owned()),
                (2836, 6464, "msedgewebview2.exe".to_owned()),
                (32080, 2836, "msedgewebview2.exe".to_owned()),
                (23932, 2836, "msedgewebview2.exe".to_owned()),
                (14604, 2836, "msedgewebview2.exe".to_owned()),
                // Outra instância de WebView2 (ex.: Windows Search) não deve ser escolhida.
                (14840, 11792, "msedgewebview2.exe".to_owned()),
                (15548, 14840, "msedgewebview2.exe".to_owned()),
            ];
            assert_eq!(select_exclusion_pid(6464, &procs), 2836);
            assert_eq!(select_exclusion_pid(99999, &procs), 99999);
        }

        #[test]
        fn wasapi_process_loopback_activates_and_captures_chunks() {
            let stop = Arc::new(AtomicBool::new(false));
            let chunks = Arc::new(AtomicUsize::new(0));
            let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel(1);
            let stop_worker = Arc::clone(&stop);
            let chunks_worker = Arc::clone(&chunks);
            let handle = std::thread::spawn(move || {
                capture_loop(stop_worker, ready_tx, move |bytes| {
                    assert_eq!(bytes.len(), 960 * 4);
                    chunks_worker.fetch_add(1, Ordering::Relaxed);
                    true
                });
            });
            match ready_rx.recv().expect("ready signal") {
                Ok(()) => {}
                Err(error)
                    if std::env::var_os("GITHUB_ACTIONS").is_some()
                        && error.contains("0x88890010") =>
                {
                    let _ = handle.join();
                    return;
                }
                Err(error) => panic!("WASAPI process loopback init: {error}"),
            }
            std::thread::sleep(std::time::Duration::from_millis(120));
            stop.store(true, Ordering::Release);
            handle.join().expect("join capture thread");
        }
    }
}
