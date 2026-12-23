use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::{
    net::TcpStream,
    sync::{mpsc, watch},
    time::{interval, sleep, timeout},
};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async_with_config,
    tungstenite::{
        Message,
        client::IntoClientRequest,
        http::{HeaderValue, header::AUTHORIZATION},
    },
};
use url::Url;

use super::{
    Emit, MAX_PAYLOAD, Network, PROTOCOL, ROOM_ENDED, close, decode, host::Host, send, text,
    wire_config,
};

pub const DOMAIN_HOST: &str = "rooms.fsociety.city";
const HEADER_BYTES: usize = 37;
const OPEN: u8 = 1;
const DATA: u8 = 2;
const CLOSE: u8 = 3;
pub type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

pub struct Invite {
    pub host: String,
    pub port: u16,
    pub token: String,
    pub secure: bool,
    pub room: Option<String>,
}

impl Invite {
    pub fn parse(input: &str) -> Option<Self> {
        let input = input.trim();
        let lower = input.to_ascii_lowercase();
        if lower.starts_with("only://") {
            let uri = Url::parse(input).ok()?;
            let pairs: HashMap<_, _> = uri.query_pairs().collect();
            let token = pairs.get("token")?.to_string();
            if token.is_empty() {
                return None;
            }
            if let Some(room) = pairs.get("room") {
                return if uri.host_str()? == "join" {
                    Self::domain(room, &token)
                } else {
                    None
                };
            }
            let host = pairs.get("host")?.to_string();
            let secure = pairs.get("secure").is_some_and(|value| value == "1");
            let port = if secure {
                443
            } else {
                pairs.get("port")?.parse().ok()?
            };
            return Self::direct(host, port, token, secure);
        }
        let (address, token) = input.rsplit_once('#')?;
        if token.is_empty() {
            return None;
        }
        if lower.starts_with("https://") {
            let uri = Url::parse(address).ok()?;
            if uri.host_str()? != DOMAIN_HOST
                || uri.port().is_some()
                || !uri.username().is_empty()
                || uri.password().is_some()
            {
                return None;
            }
            return Self::domain(uri.path().strip_prefix("/join/")?, token);
        }
        if lower.starts_with("ws://") || lower.starts_with("wss://") {
            let uri = Url::parse(address).ok()?;
            if uri.path() != "/"
                || !uri.username().is_empty()
                || uri.password().is_some()
                || uri.query().is_some()
            {
                return None;
            }
            return Self::direct(
                uri.host_str()?.to_owned(),
                uri.port_or_known_default()?,
                token.to_owned(),
                uri.scheme() == "wss",
            );
        }
        let (host, port) = address.rsplit_once(':')?;
        Self::direct(host.to_owned(), port.parse().ok()?, token.to_owned(), false)
    }

    fn domain(room: &str, token: &str) -> Option<Self> {
        if valid_key(room) && valid_key(token) {
            Some(Self {
                host: DOMAIN_HOST.to_owned(),
                port: 443,
                token: token.to_owned(),
                secure: true,
                room: Some(room.to_owned()),
            })
        } else {
            None
        }
    }

    fn direct(host: String, port: u16, token: String, secure: bool) -> Option<Self> {
        if host.is_empty() || port == 0 || token.len() > 256 {
            return None;
        }
        let host = host
            .trim_start_matches('[')
            .trim_end_matches(']')
            .to_owned();
        if host.parse::<IpAddr>().is_err()
            && !host
                .bytes()
                .all(|part| part.is_ascii_alphanumeric() || part == b'-' || part == b'.')
        {
            return None;
        }
        Some(Self {
            host,
            port,
            token,
            secure,
            room: None,
        })
    }

    pub fn address(&self) -> String {
        if let Some(room) = &self.room {
            return domain_address(room, "guest");
        }
        let host = if self.host.contains(':') {
            format!("[{}]", self.host)
        } else {
            self.host.clone()
        };
        format!(
            "{}://{}:{}",
            if self.secure { "wss" } else { "ws" },
            host,
            self.port
        )
    }

    pub fn label(&self) -> String {
        if self.secure {
            self.host.clone()
        } else {
            format!("{}:{}", self.host, self.port)
        }
    }

    pub fn code(&self) -> String {
        if let Some(room) = &self.room {
            format!("https://{DOMAIN_HOST}/join/{room}#{}", self.token)
        } else if self.secure {
            format!("wss://{}#{}", self.host, self.token)
        } else {
            format!("{}:{}#{}", self.host, self.port, self.token)
        }
    }

    pub fn link(&self) -> String {
        let mut params = url::form_urlencoded::Serializer::new(String::new());
        if let Some(room) = &self.room {
            params.append_pair("room", room);
        } else {
            params
                .append_pair("host", &self.host)
                .append_pair("port", &self.port.to_string());
            if self.secure {
                params.append_pair("secure", "1");
            }
        }
        params.append_pair("token", &self.token);
        format!("only://join?{}", params.finish())
    }
}

fn valid_key(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn domain_address(room: &str, role: &str) -> String {
    if cfg!(debug_assertions) {
        if let Ok(origin) = std::env::var("ONLY_RELAY_ORIGIN") {
            if let Ok(url) = Url::parse(&origin) {
                if url.scheme() == "http"
                    && url.host_str() == Some("127.0.0.1")
                    && url.path() == "/"
                    && url.query().is_none()
                    && url.fragment().is_none()
                    && url.username().is_empty()
                    && url.password().is_none()
                {
                    if let Some(port) = url.port() {
                        return format!("ws://127.0.0.1:{port}/v1/rooms/{room}/{role}");
                    }
                }
            }
        }
    }
    format!("wss://{DOMAIN_HOST}/v1/rooms/{room}/{role}")
}

pub fn relay_key() -> Result<String, String> {
    let mut random = [0; 32];
    getrandom::fill(&mut random).map_err(|err| err.to_string())?;
    Ok(random.iter().map(|byte| format!("{byte:02x}")).collect())
}

pub fn direct_key() -> Result<String, String> {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let mut result = String::with_capacity(8);
    while result.len() < 8 {
        let mut random = [0; 8];
        getrandom::fill(&mut random).map_err(|err| err.to_string())?;
        for byte in random
            .into_iter()
            .filter(|byte| *byte < 248)
            .take(8 - result.len())
        {
            result.push(char::from(ALPHABET[usize::from(byte) % ALPHABET.len()]));
        }
    }
    Ok(result)
}

fn hashed(key: &str) -> String {
    format!("{:x}", Sha256::digest(key.as_bytes()))
}

async fn open(
    address: String,
    key: Option<&str>,
    guest_hash: Option<&str>,
) -> Result<Socket, String> {
    let mut request = address
        .into_client_request()
        .map_err(|err| err.to_string())?;
    if let Some(key) = key {
        request.headers_mut().insert(
            AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {key}")).map_err(|err| err.to_string())?,
        );
    }
    if let Some(hash) = guest_hash {
        request.headers_mut().insert(
            "x-only-guest-hash",
            HeaderValue::from_str(hash).map_err(|err| err.to_string())?,
        );
    }
    timeout(
        Duration::from_secs(8),
        connect_async_with_config(request, Some(wire_config()), true),
    )
    .await
    .map_err(|_| "tempo esgotado — a porta pode não estar aberta no roteador do host".to_owned())?
    .map(|(socket, _)| socket)
    .map_err(|error| error.to_string())
}

pub async fn join(invite: &Invite, username: &str, emit: &Emit) -> Result<(Socket, Value), String> {
    let relay = invite.room.is_some();
    let mut socket = open(invite.address(), relay.then_some(&invite.token), None)
        .await
        .map_err(|error| {
            if relay {
                if error.contains("403") {
                    format!("o convite de {DOMAIN_HOST} é inválido")
                } else if error.contains("404") {
                    "a sala não está aberta. Se o anfitrião a reabriu, peça o novo convite".into()
                } else if error.contains("429") {
                    "a sala está cheia ou houve muitas tentativas. Tente novamente mais tarde"
                        .into()
                } else {
                    format!("não foi possível acessar a sala em {DOMAIN_HOST}")
                }
            } else {
                error
            }
        })?;
    socket
        .send(text(
            &json!({"type":"join","protocol":PROTOCOL,"username":username,"token":invite.token}),
        ))
        .await
        .map_err(|error| error.to_string())?;
    let mut last_seen = Instant::now();
    let mut deadline = Instant::now() + Duration::from_secs(15);
    let mut pulse = interval(Duration::from_secs(5));
    loop {
        tokio::select! {
            frame = socket.next() => {
                let Some(Ok(frame)) = frame else { return Err(describe_close(1006, false)); };
                last_seen = Instant::now();
                if let Message::Close(close) = frame {
                    return Err(close.map(|frame| if frame.reason.is_empty() {describe_close(frame.code.into(),false)}
                        else {frame.reason.to_string()}).unwrap_or_else(||describe_close(1006,false)));
                }
                if let Some(message) = decode(&frame) {
                    match message["type"].as_str() {
                        Some("join:accepted") => {
                            let protocol = message["protocol"].as_u64().unwrap_or(1);
                            if protocol != PROTOCOL { return Err(if protocol < PROTOCOL {
                                "o Only do host está desatualizado — peça para ele atualizar"
                            } else {"seu Only está desatualizado — atualize para entrar neste servidor"}.into()); }
                            return Ok((socket,message));
                        }
                        Some("join:pending") => {
                            deadline = Instant::now() + Duration::from_secs(130);
                            emit("event:join-pending", json!(message["reason"].as_str().unwrap_or("o host precisa aprovar sua entrada")));
                        }
                        Some("join:rejected") => return Err(message["reason"].as_str().unwrap_or("o host recusou a entrada").into()),
                        _ => {}
                    }
                }
            }
            _ = pulse.tick() => {
                if last_seen.elapsed() >= Duration::from_secs(15) || Instant::now() >= deadline {
                    return Err("o host não confirmou a entrada a tempo".into());
                }
                if relay { socket.send(Message::Ping(Vec::new().into())).await.map_err(|error|error.to_string())?; }
            }
        }
    }
}

pub fn describe_close(code: u16, connected: bool) -> String {
    match code {
        1000 if connected => "o host encerrou o servidor".into(),
        1000 => "o host recusou a conexão".into(),
        1001 => "o host fechou o servidor".into(),
        1006 if connected => "a conexão caiu (rede instável ou o app do host foi fechado)".into(),
        1006 => {
            "não deu para falar com o host — verifique o firewall e se a sala ainda está aberta"
                .into()
        }
        4000 => "o host desistiu de esperar a entrada".into(),
        4001 => "o host recusou a entrada — verifique o código de convite".into(),
        _ => format!("conexão encerrada pelo host (código {code})"),
    }
}

pub fn managed_ice(value: &Value) -> Value {
    let Some(entries) = value.as_array().filter(|entries| entries.len() <= 12) else {
        return json!([]);
    };
    let mut validated = Vec::new();
    for entry in entries {
        let urls = entry["urls"]
            .as_array()
            .cloned()
            .unwrap_or_else(|| vec![entry["urls"].clone()]);
        if urls.is_empty()
            || urls.len() > 12
            || !urls.iter().all(|url| url.as_str().is_some_and(ice_url))
        {
            continue;
        }
        if let (Some(username), Some(credential)) =
            (entry["username"].as_str(), entry["credential"].as_str())
        {
            if username.len() <= 512 && credential.len() <= 512 {
                validated.push(json!({"urls":urls,"username":username,"credential":credential}));
            }
        } else if urls
            .iter()
            .all(|url| url.as_str().is_some_and(|url| url.starts_with("stun:")))
        {
            validated.push(json!({"urls":urls}));
        }
    }
    json!(validated)
}

fn ice_url(url: &str) -> bool {
    for prefix in [
        "stun:stun.cloudflare.com",
        "turn:turn.cloudflare.com",
        "turns:turn.cloudflare.com",
    ] {
        let Some(suffix) = url.strip_prefix(prefix) else {
            continue;
        };
        let (port, query) = suffix.split_once('?').unwrap_or((suffix, ""));
        let port = if let Some(port) = port.strip_prefix(':') {
            !port.is_empty() && port.len() <= 5 && port.bytes().all(|byte| byte.is_ascii_digit())
        } else {
            port.is_empty()
        };
        return port && matches!(query, "" | "transport=udp" | "transport=tcp");
    }
    false
}

pub struct Relay {
    room: String,
    host_key: String,
    guest_key: String,
    port: u16,
    mode: watch::Sender<RelayMode>,
    status: watch::Sender<bool>,
    ice: Mutex<Value>,
    finished: AtomicBool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RelayMode {
    Live,
    Retired,
    Stopped,
}

impl Relay {
    pub async fn start(port: u16, guest_key: String) -> Result<Arc<Self>, String> {
        let host_key = relay_key()?;
        let room = hashed(&host_key);
        let relay = Arc::new(Self {
            room,
            host_key,
            guest_key,
            port,
            mode: watch::channel(RelayMode::Live).0,
            status: watch::channel(true).0,
            ice: Mutex::new(json!([])),
            finished: AtomicBool::new(false),
        });
        let socket = relay.connect().await?;
        let running = relay.clone();
        tokio::spawn(async move {
            running.run(socket).await;
        });
        Ok(relay)
    }

    pub fn ice(&self) -> Value {
        self.ice
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }
    pub fn status(&self) -> watch::Receiver<bool> {
        self.status.subscribe()
    }
    pub fn stop(&self) {
        self.mode.send_replace(RelayMode::Stopped);
    }
    pub fn retire(&self) {
        if *self.mode.borrow() == RelayMode::Live {
            self.mode.send_replace(RelayMode::Retired);
        }
    }
    pub fn finished(&self) -> bool {
        self.finished.load(Ordering::Acquire)
    }

    pub fn connection(&self, token: &str, online: bool) -> Value {
        let invite = Invite::domain(&self.room, token).expect("relay keys are generated by Rust");
        json!({"inviteCode":invite.code(),"inviteUrl":invite.link(),"publicIp":null,
            "portStatus":if online {"domain"} else {"domain-offline"}})
    }

    async fn connect(&self) -> Result<Socket, String> {
        let hash = hashed(&self.guest_key);
        let mut socket = open(
            domain_address(&self.room, "host"),
            Some(&self.host_key),
            Some(&hash),
        )
        .await
        .map_err(|_| format!("não consegui abrir a sala em {DOMAIN_HOST}"))?;
        let greeting = timeout(Duration::from_secs(8), socket.next())
            .await
            .ok()
            .flatten()
            .and_then(Result::ok)
            .and_then(|frame| match frame {
                Message::Text(message) => serde_json::from_str::<Value>(message.as_str()).ok(),
                _ => None,
            })
            .filter(|value| value["iceServers"].is_array())
            .ok_or_else(|| format!("não consegui abrir a sala em {DOMAIN_HOST}"))?;
        *self.ice.lock().unwrap_or_else(|error| error.into_inner()) =
            managed_ice(&greeting["iceServers"]);
        Ok(socket)
    }

    async fn run(self: Arc<Self>, socket: Socket) {
        let mut mode = self.mode.subscribe();
        let mut current = Some(socket);
        while let Some(socket) = current.take() {
            self.connection_loop(socket, &mut mode).await;
            if *mode.borrow() != RelayMode::Live {
                break;
            }
            self.status.send_replace(false);
            loop {
                tokio::select! {
                    _ = mode.changed() => {},
                    _ = sleep(Duration::from_secs(4)) => {},
                }
                if *mode.borrow() != RelayMode::Live {
                    break;
                }
                let connect = tokio::select! {
                    _ = mode.changed() => None,
                    result = self.connect() => result.ok(),
                };
                if *mode.borrow() != RelayMode::Live {
                    break;
                }
                if let Some(next) = connect {
                    self.status.send_replace(true);
                    current = Some(next);
                    break;
                }
            }
            if *mode.borrow() != RelayMode::Live {
                break;
            }
        }
        self.finished.store(true, Ordering::Release);
        self.status.send_replace(false);
    }

    async fn connection_loop(&self, mut socket: Socket, mode: &mut watch::Receiver<RelayMode>) {
        let mut peers: HashMap<String, (mpsc::Sender<Message>, bool)> = HashMap::new();
        let (bridged, mut output) = mpsc::channel::<(String, Option<Message>)>(16);
        let mut pulse = interval(Duration::from_secs(5));
        let mut last_seen = Instant::now();
        loop {
            let phase = *mode.borrow_and_update();
            match phase {
                RelayMode::Stopped => {
                    let _ =
                        timeout(Duration::from_secs(1), socket.send(close(4002, ROOM_ENDED))).await;
                    break;
                }
                RelayMode::Retired if peers.is_empty() => break,
                _ => {}
            }
            let mut outgoing = None;
            tokio::select! {
                _ = mode.changed() => {},
                event = output.recv() => {
                    if let Some((id, message)) = event {
                        if peers.contains_key(&id) {
                            outgoing = match message {
                                Some(frame) => match frame {
                                    Message::Text(value) => Some(frame_for(DATA, &id, value.as_bytes())),
                                    Message::Binary(value) => Some(frame_for(DATA, &id, &value)),
                                    _ => None,
                                },
                                None => {
                                    peers.remove(&id);
                                    Some(frame_for(CLOSE, &id, &[]))
                                }
                            };
                        }
                    }
                }
                event = socket.next() => {
                    let Some(Ok(event)) = event else { break; };
                    last_seen = Instant::now();
                    match event {
                        Message::Close(_) => break,
                        Message::Binary(bytes) => {
                            if let Some((kind, id, payload)) = relay_frame(&bytes) {
                                match kind {
                                    OPEN => {
                                        if *mode.borrow() != RelayMode::Live || peers.len() >= 32 {
                                            outgoing = Some(frame_for(CLOSE,id,&[]));
                                        } else if !peers.contains_key(id) {
                                            let (tx, rx) = mpsc::channel(8);
                                            peers.insert(id.to_owned(), (tx, false));
                                            tokio::spawn(bridge(self.port,id.to_owned(),rx,bridged.clone()));
                                        }
                                    }
                                    CLOSE => { peers.remove(id); }
                                    DATA => {
                                        if let Some((messages, joined)) = peers.get_mut(id) {
                                            let payload = std::str::from_utf8(payload).ok();
                                            let valid = *joined || payload.filter(|text|text.len() <= 4096)
                                                .and_then(|text|serde_json::from_str::<Value>(text).ok())
                                                .is_some_and(|value|value["type"]=="join" && value["token"]==self.guest_key);
                                            let sent = valid && payload.is_some_and(|payload|
                                                send(messages,Message::Text(payload.into())));
                                            if sent { *joined = true; }
                                            else {
                                                peers.remove(id);
                                                outgoing=Some(frame_for(CLOSE,id,&[]));
                                            }
                                        }
                                    }
                                    _ => {}
                                }
                            }
                        }
                        _ => {}
                    }
                }
                _ = pulse.tick() => {
                    if last_seen.elapsed() >= Duration::from_secs(15) { break; }
                    outgoing = Some(Message::Ping(Vec::new().into()));
                }
            }
            if let Some(frame) = outgoing {
                if !matches!(
                    timeout(Duration::from_secs(4), socket.send(frame)).await,
                    Ok(Ok(()))
                ) {
                    break;
                }
            }
        }
    }
}

fn relay_frame(bytes: &[u8]) -> Option<(u8, &str, &[u8])> {
    if bytes.len() < HEADER_BYTES
        || bytes.len() > HEADER_BYTES + MAX_PAYLOAD
        || !matches!(bytes[0], OPEN | DATA | CLOSE)
    {
        return None;
    }
    if bytes[0] != DATA && bytes.len() != HEADER_BYTES {
        return None;
    }
    let id = std::str::from_utf8(&bytes[1..HEADER_BYTES]).ok()?;
    if !id.bytes().enumerate().all(|(index, byte)| match index {
        8 | 13 | 18 | 23 => byte == b'-',
        _ => byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase(),
    }) {
        return None;
    }
    Some((bytes[0], id, &bytes[HEADER_BYTES..]))
}

fn frame_for(kind: u8, id: &str, payload: &[u8]) -> Message {
    let mut frame = Vec::with_capacity(HEADER_BYTES + payload.len());
    frame.push(kind);
    frame.extend_from_slice(id.as_bytes());
    frame.extend_from_slice(payload);
    Message::Binary(frame.into())
}

async fn bridge(
    port: u16,
    id: String,
    mut input: mpsc::Receiver<Message>,
    output: mpsc::Sender<(String, Option<Message>)>,
) {
    if let Ok(mut socket) = open(format!("ws://127.0.0.1:{port}"), None, None).await {
        loop {
            tokio::select! {
                message = input.recv() => {
                    let Some(message) = message else { break; };
                    if socket.send(message).await.is_err() { break; }
                }
                frame = socket.next() => {
                    match frame {
                        Some(Ok(frame @ (Message::Text(_) | Message::Binary(_)))) => {
                            if output.send((id.clone(),Some(frame))).await.is_err() { return; }
                        }
                        Some(Ok(_)) => {}
                        _ => break,
                    }
                }
            }
        }
    }
    let _ = output.send((id, None)).await;
}

pub fn local_ip() -> String {
    local_ip_address::local_ip()
        .ok()
        .filter(IpAddr::is_ipv4)
        .filter(|ip| !ip.is_loopback())
        .unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST))
        .to_string()
}

struct Mapping {
    gateway: igd_next::aio::Gateway<igd_next::aio::tokio::Tokio>,
    external: Option<IpAddr>,
    address: SocketAddr,
}

static MAPPING_GUARD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn map(port: u16) -> Result<Mapping, String> {
    let gateway = timeout(
        Duration::from_secs(8),
        igd_next::aio::tokio::search_gateway(igd_next::SearchOptions::default()),
    )
    .await
    .map_err(|_| "roteador não respondeu ao pedido UPnP".to_owned())?
    .map_err(|error| error.to_string())?;
    let bind =
        std::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).map_err(|error| error.to_string())?;
    bind.connect(gateway.addr)
        .map_err(|error| error.to_string())?;
    let address = SocketAddr::new(
        bind.local_addr().map_err(|error| error.to_string())?.ip(),
        port,
    );
    let protocol = igd_next::PortMappingProtocol::TCP;
    let mapping = timeout(
        Duration::from_secs(4),
        gateway.add_port(protocol, port, address, 3600, "Only"),
    )
    .await
    .map_err(|_| "roteador não respondeu ao pedido UPnP".to_owned())?;
    if let Err(error) = mapping {
        let owns_port = timeout(Duration::from_secs(2), async {
            for index in 0..256 {
                let Ok(existing) = gateway.get_generic_port_mapping_entry(index).await else {
                    break;
                };
                if existing.protocol == protocol && existing.external_port == port {
                    return existing.port_mapping_description == "Only"
                        && existing.internal_port == port
                        && existing.internal_client.parse::<IpAddr>() == Ok(address.ip());
                }
            }
            false
        })
        .await
        .unwrap_or(false);
        if !owns_port {
            return Err(error.to_string());
        }
        timeout(Duration::from_secs(3), gateway.remove_port(protocol, port))
            .await
            .map_err(|_| "roteador não renovou a porta UPnP".to_owned())?
            .map_err(|error| error.to_string())?;
        timeout(
            Duration::from_secs(3),
            gateway.add_port(protocol, port, address, 3600, "Only"),
        )
        .await
        .map_err(|_| "roteador não renovou a porta UPnP".to_owned())?
        .map_err(|error| error.to_string())?;
    }
    let external = timeout(Duration::from_secs(3), gateway.get_external_ip())
        .await
        .ok()
        .and_then(Result::ok);
    Ok(Mapping {
        gateway,
        external,
        address,
    })
}

async fn public_ip() -> Option<IpAddr> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(4))
        .build()
        .ok()?;
    let ip = client
        .get("https://api.ipify.org")
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?
        .text()
        .await
        .ok()?;
    ip.trim().parse().ok()
}

pub async fn discover(network: Arc<Network>, generation: u64, host: Arc<Host>) {
    let settings = (network.data)("settings", Value::Null);
    let mut stop = host.stop_receiver();
    let port = host.port;
    let mut exclusive = None;
    let mapping = async {
        if settings["network"]["useUpnp"] != true {
            return Err("UPnP desligado nas configurações".to_owned());
        }
        let guard = MAPPING_GUARD.lock().await;
        if *stop.borrow() {
            return Err("sala encerrada".to_owned());
        }
        let mapped = map(port).await?;
        exclusive = Some(guard);
        Ok(mapped)
    };
    let (mapping, public_ip) = tokio::join!(mapping, public_ip());
    let router = mapping.as_ref().ok().and_then(|mapping| mapping.external);
    let external = public_ip.or(router);
    let carrier_nat = router.is_some_and(|ip| match ip {
        IpAddr::V4(ip) => {
            ip.is_private() || ip.is_loopback() || {
                let [a, b, _, _] = ip.octets();
                a == 100 && (64..=127).contains(&b)
            }
        }
        IpAddr::V6(ip) => ip.is_unique_local() || ip.is_loopback(),
    });
    let double_nat = public_ip
        .zip(router)
        .is_some_and(|(public, router)| public != router);
    let works = mapping.is_ok() && !carrier_nat && !double_nat;
    let mut detail = mapping.as_ref().err().cloned();
    if let (Some(public), Some(router)) = (public_ip, router) {
        if double_nat {
            detail = Some(format!(
                "porta aberta no roteador {router}, mas a internet chega por {public} — há outro roteador na frente"
            ));
        }
    }
    let fallback = !works && settings["network"]["useTunnel"] == true;
    let invite = external.filter(|_| works).map(|ip| Invite {
        host: ip.to_string(),
        port,
        token: host.token(),
        secure: false,
        room: None,
    });
    if !*stop.borrow() {
        network.network_update(generation,json!({"inviteCode":invite.as_ref().map(Invite::code),
            "inviteUrl":invite.as_ref().map(Invite::link),"publicIp":external.map(|ip|ip.to_string()),
            "portStatus":if works {"mapped"} else if fallback {"tunneling"} else {"closed"},
            "portMappingDetail":detail,"behindCarrierNat":carrier_nat}));
    }
    if fallback && !*stop.borrow() {
        let mut stopped = stop.clone();
        tokio::select! {
            _ = stopped.changed() => {},
            _ = quick_tunnel(&network,generation,&host,external,carrier_nat) => {},
        }
    }
    if let Ok(mapped) = mapping {
        let protocol = igd_next::PortMappingProtocol::TCP;
        while !*stop.borrow() {
            tokio::select! {
                _ = stop.changed() => break,
                _ = sleep(Duration::from_secs(3000)) => {
                    let _ = timeout(Duration::from_secs(4),
                        mapped.gateway.add_port(protocol,port,mapped.address,3600,"Only")).await;
                }
            }
        }
        let _ = timeout(
            Duration::from_secs(4),
            mapped.gateway.remove_port(protocol, port),
        )
        .await;
    }
}

async fn quick_tunnel(
    network: &Network,
    generation: u64,
    host: &Host,
    external: Option<IpAddr>,
    behind_nat: bool,
) {
    use tokio::io::{AsyncBufReadExt, BufReader};

    let binary = tunnel_binary(network, generation).await;
    network.network_update(
        generation,
        json!({"portStatus":"tunneling","portMappingDetail":"abrindo a ponte de internet"}),
    );
    let mut child = binary.and_then(|binary| {
        let mut command = tokio::process::Command::new(binary);
        command
            .args([
                "tunnel",
                "--no-autoupdate",
                "--url",
                &format!("http://127.0.0.1:{}", host.port),
                "--protocol",
                "http2",
            ])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        command.spawn().map_err(|error| error.to_string())
    });
    let hostname = if let Ok(child) = child.as_mut() {
        if let Some(stderr) = child.stderr.take() {
            let mut lines = BufReader::new(stderr).lines();
            let lookup = async {
                while let Ok(Some(line)) = lines.next_line().await {
                    if let Some(hostname) = tunnel_hostname(&line) {
                        return Some(hostname);
                    }
                }
                None
            };
            if let Ok(Some(hostname)) = timeout(Duration::from_secs(45), lookup).await {
                tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
                Some(hostname)
            } else {
                None
            }
        } else {
            None
        }
    } else {
        None
    };
    if let Some(hostname) = hostname {
        let invite = Invite {
            host: hostname.clone(),
            port: host.port,
            token: host.token(),
            secure: true,
            room: None,
        };
        network.network_update(generation,json!({"inviteCode":invite.code(),"inviteUrl":invite.link(),
            "publicIp":external.map(|ip|ip.to_string()),"portStatus":"tunnel","behindCarrierNat":behind_nat,
            "portMappingDetail":format!("entrando pela ponte {hostname} — não precisou mexer no roteador")}));
        if let Ok(child) = child.as_mut() {
            let _ = child.wait().await;
        }
    }
    network.network_update(generation,json!({"inviteCode":null,"inviteUrl":null,
        "publicIp":external.map(|ip|ip.to_string()),"portStatus":"closed","behindCarrierNat":behind_nat,
        "portMappingDetail":"não consegui abrir a porta nem subir a ponte de internet"}));
}

fn tunnel_hostname(line: &str) -> Option<String> {
    let (_, rest) = line.split_once("https://")?;
    let hostname = rest
        .split(|character: char| {
            !character.is_ascii_alphanumeric() && !matches!(character, '.' | '-')
        })
        .next()?;
    let subdomain = hostname.strip_suffix(".trycloudflare.com")?;
    if subdomain.is_empty() || subdomain.contains('.') {
        return None;
    }
    Some(hostname.to_owned())
}

async fn tunnel_binary(network: &Network, generation: u64) -> Result<std::path::PathBuf, String> {
    use tokio::io::AsyncWriteExt;
    let asset = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86") => "cloudflared-windows-386.exe",
        ("windows", _) => "cloudflared-windows-amd64.exe",
        ("linux", "aarch64") => "cloudflared-linux-arm64",
        ("linux", "arm") => "cloudflared-linux-arm",
        ("linux", _) => "cloudflared-linux-amd64",
        _ => return Err("túnel não disponível nesta plataforma".into()),
    };
    let data = (network.data)("userData", Value::Null);
    let base = data
        .as_str()
        .map(std::path::PathBuf::from)
        .or_else(|| {
            std::env::var_os("APPDATA").map(|app| std::path::PathBuf::from(app).join("Only"))
        })
        .ok_or("pasta de dados indisponível")?;
    let bin = base.join("bin");
    let target = bin.join(if cfg!(windows) {
        "cloudflared.exe"
    } else {
        "cloudflared"
    });
    if tokio::fs::metadata(&target)
        .await
        .is_ok_and(|info| info.is_file() && info.len() > 1_000_000)
    {
        return Ok(target);
    }
    network.network_update(
        generation,
        json!({"portStatus":"tunneling","portMappingDetail":"preparando a ponte de internet (0%)"}),
    );
    let client = reqwest::Client::builder()
        .user_agent("Only")
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|error| error.to_string())?;
    let release: Value = client
        .get("https://api.github.com/repos/cloudflare/cloudflared/releases/latest")
        .send()
        .await
        .map_err(|error| error.to_string())?
        .error_for_status()
        .map_err(|error| error.to_string())?
        .json()
        .await
        .map_err(|error| error.to_string())?;
    let entry = release["assets"]
        .as_array()
        .and_then(|entries| entries.iter().find(|entry| entry["name"] == asset))
        .ok_or("binário cloudflared indisponível")?;
    let expected = entry["digest"]
        .as_str()
        .and_then(|digest| digest.strip_prefix("sha256:"))
        .filter(|digest| valid_key(digest))
        .ok_or("verificação de integridade do cloudflared indisponível")?;
    let url = entry["browser_download_url"]
        .as_str()
        .filter(|url| {
            url.starts_with("https://github.com/cloudflare/cloudflared/releases/download/")
                && url.ends_with(asset)
        })
        .ok_or("endereço do download inválido")?;
    let expected_size = entry["size"]
        .as_u64()
        .filter(|size| (1_000_000..=150_000_000).contains(size))
        .ok_or("tamanho inválido do cloudflared")?;
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|error| error.to_string())?
        .error_for_status()
        .map_err(|error| error.to_string())?;
    tokio::fs::create_dir_all(&bin)
        .await
        .map_err(|error| error.to_string())?;
    let staged = tempfile::NamedTempFile::new_in(&bin).map_err(|error| error.to_string())?;
    let temp_path = staged.into_temp_path();
    let mut output = tokio::fs::File::create(&temp_path)
        .await
        .map_err(|error| error.to_string())?;
    let mut verify = Sha256::new();
    let mut received = 0;
    let mut percent = 0;
    while let Some(chunk) = response.chunk().await.map_err(|error| error.to_string())? {
        received += chunk.len() as u64;
        if received > expected_size {
            return Err("tamanho inválido do cloudflared".into());
        }
        verify.update(&chunk);
        output
            .write_all(&chunk)
            .await
            .map_err(|error| error.to_string())?;
        let current = (received * 100 / expected_size).min(99);
        if current > percent {
            percent = current;
            network.network_update(
                generation,
                json!({"portStatus":"tunneling",
                "portMappingDetail":format!("preparando a ponte de internet ({percent}%)")}),
            );
        }
    }
    if received != expected_size || format!("{:x}", verify.finalize()) != expected {
        return Err("integridade do cloudflared inválida".into());
    }
    output.sync_all().await.map_err(|error| error.to_string())?;
    drop(output);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tokio::fs::set_permissions(&temp_path, std::fs::Permissions::from_mode(0o755))
            .await
            .map_err(|error| error.to_string())?;
    }
    temp_path
        .persist(&target)
        .map_err(|error| error.to_string())?;
    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    async fn relay_output(
        worker: &mut WebSocketStream<TcpStream>,
        kind: u8,
        peer: &str,
        message: Option<&str>,
    ) -> Value {
        timeout(Duration::from_secs(5), async {
            loop {
                let Message::Binary(frame) = worker.next().await.unwrap().unwrap() else {
                    continue;
                };
                let Some((actual, id, payload)) = relay_frame(&frame) else {
                    continue;
                };
                if actual != kind || id != peer {
                    continue;
                }
                if let Some(message) = message {
                    let value: Value = serde_json::from_slice(payload).unwrap();
                    if value["type"] == message {
                        return value;
                    }
                } else {
                    return Value::Null;
                }
            }
        })
        .await
        .expect("relay response")
    }

    #[tokio::test]
    async fn relay_bridges_an_existing_guest_after_invite_retirement() {
        let token = relay_key().unwrap();
        let host = Host::start(
            0,
            token.clone(),
            "Host".to_owned(),
            Arc::new(|_, _| {}),
            Arc::new(|op, _| {
                if op == "history" {
                    json!([])
                } else {
                    Value::Null
                }
            }),
        )
        .await
        .unwrap();
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let address = format!("ws://{}", listener.local_addr().unwrap());
        let official = tokio::spawn(async move {
            let (peer, _) = listener.accept().await.unwrap();
            tokio_tungstenite::accept_async(peer).await.unwrap()
        });
        let socket = open(address, None, None).await.unwrap();
        let mut worker = official.await.unwrap();
        let host_key = relay_key().unwrap();
        let relay = Arc::new(Relay {
            room: hashed(&host_key),
            host_key,
            guest_key: token.clone(),
            port: host.port,
            mode: watch::channel(RelayMode::Live).0,
            status: watch::channel(true).0,
            ice: Mutex::new(json!([])),
            finished: AtomicBool::new(false),
        });
        let running = relay.clone();
        let run = tokio::spawn(async move {
            running.run(socket).await;
        });
        let admitted = "741c589c-d75b-4e44-9a69-6b974d9a2c11";
        worker.send(frame_for(OPEN, admitted, &[])).await.unwrap();
        worker
            .send(frame_for(
                DATA,
                admitted,
                json!({"type":"join","token":token,"protocol":4,
            "username":"Convidado"})
                .to_string()
                .as_bytes(),
            ))
            .await
            .unwrap();
        let result = relay_output(&mut worker, DATA, admitted, Some("join:accepted")).await;
        assert_eq!(result["participants"][1]["username"], "Convidado");

        relay.retire();
        host.rotate(relay_key().unwrap());
        let denied = "d57dba1a-5b3f-49a0-9b4b-d841ca224dab";
        worker.send(frame_for(OPEN, denied, &[])).await.unwrap();
        relay_output(&mut worker, CLOSE, denied, None).await;
        worker
            .send(frame_for(
                DATA,
                admitted,
                json!({"type":"chat:send","text":"Ainda na sala"})
                    .to_string()
                    .as_bytes(),
            ))
            .await
            .unwrap();
        let message = relay_output(&mut worker, DATA, admitted, Some("chat:broadcast")).await;
        assert_eq!(message["message"]["text"], "Ainda na sala");
        worker.send(frame_for(CLOSE, admitted, &[])).await.unwrap();
        timeout(Duration::from_secs(5), run).await.unwrap().unwrap();
        assert!(relay.finished());
        host.stop();
    }
}
