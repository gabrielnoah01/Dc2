mod host;
mod transport;

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{
    sync::{mpsc, oneshot, watch},
    time::{interval, sleep, timeout},
};
use tokio_tungstenite::tungstenite::{
    Message,
    protocol::{CloseFrame, WebSocketConfig, frame::coding::CloseCode},
};
use uuid::Uuid;

use self::{
    host::{Host, clean_name},
    transport::{DOMAIN_HOST, Invite, Relay},
};
const PROTOCOL: u64 = 4;
const MAX_PAYLOAD: usize = 12 * 1024 * 1024;
const ROOM_ENDED: &str = "o anfitrião encerrou a sala. Peça um novo convite.";
const RETRY: [u64; 8] = [1000, 2000, 4000, 8000, 15000, 20000, 30000, 30000];
type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;
type Data = Arc<dyn Fn(&str, Value) -> Value + Send + Sync>;

#[derive(Clone)]
struct Plan {
    role: &'static str,
    label: String,
    args: Value,
}

impl Plan {
    fn saved(&self, dropped: bool, reason: Option<&str>) -> Value {
        let mut value = self.args.clone();
        value["role"] = json!(self.role);
        value["label"] = json!(self.label);
        value["endedAt"] = json!(now());
        value["dropped"] = json!(dropped);
        if !value["invite"].is_string() {
            value["invite"] = json!("");
        }
        if let Some(reason) = reason {
            value["reason"] = json!(reason);
        }
        value
    }

    fn load(settings: Value) -> Option<Self> {
        let last = &settings["app"]["lastSession"];
        let label = last["label"].as_str()?.to_owned();
        let username = last["username"].as_str()?;
        let (role, args) = match last["role"].as_str()? {
            "host" => (
                "host",
                json!({"username":username,"port":last["port"].as_u64()?,
                "conversationId":last["conversationId"],"useDomain":label==DOMAIN_HOST}),
            ),
            "guest" => (
                "guest",
                json!({"username":username,"invite":last["invite"].as_str()?}),
            ),
            _ => return None,
        };
        Some(Self { role, label, args })
    }
}
struct Guest {
    tx: mpsc::Sender<Message>,
    pin: Value,
    sharers: Vec<String>,
    since: u64,
    id: String,
}
struct Hosted {
    host: Arc<Host>,
    relay: Option<Arc<Relay>>,
    retired: Vec<Arc<Relay>>,
    rotating: bool,
    connection: Value,
}
enum Active {
    Host(Hosted),
    Guest(Guest),
}
struct Session {
    generation: u64,
    changed: watch::Sender<u64>,
    active: Option<Active>,
    plan: Option<Plan>,
    searches: HashMap<String, oneshot::Sender<Value>>,
    connecting: bool,
    retrying: bool,
    timer: Option<tokio::task::AbortHandle>,
    reason: String,
    attempt: usize,
}
pub struct Network {
    emit: Emit,
    data: Data,
    state: Mutex<Session>,
}

impl Network {
    pub fn new(
        emit: impl Fn(&str, Value) + Send + Sync + 'static,
        data: impl Fn(&str, Value) -> Value + Send + Sync + 'static,
    ) -> Self {
        Self {
            emit: Arc::new(emit),
            data: Arc::new(data),
            state: Mutex::new(Session {
                generation: 0,
                changed: watch::channel(0).0,
                active: None,
                plan: None,
                searches: HashMap::new(),
                connecting: false,
                retrying: false,
                timer: None,
                reason: String::new(),
                attempt: 0,
            }),
        }
    }

    fn state(&self) -> MutexGuard<'_, Session> {
        self.state.lock().unwrap_or_else(|error| error.into_inner())
    }

    pub async fn in_session(&self) -> bool {
        self.state().active.is_some()
    }

    pub fn has_session_work(&self) -> bool {
        let state = self.state();
        state.active.is_some() || state.connecting || state.retrying || state.timer.is_some()
    }

    pub fn self_id(&self) -> Option<String> {
        match self.state().active.as_ref()? {
            Active::Host(hosted) => Some(hosted.host.id.clone()),
            Active::Guest(guest) => Some(guest.id.clone()),
        }
    }

    pub async fn shutdown(&self) {
        self.clear(true).await;
    }

    async fn clear(&self, remember: bool) -> u64 {
        let (generation, active, plan) = {
            let mut state = self.state();
            state.generation += 1;
            state.changed.send_replace(state.generation);
            clear_timer(&mut state);
            state.retrying = false;
            state.connecting = false;
            state.attempt = 0;
            state.searches.clear();
            (state.generation, state.active.take(), state.plan.take())
        };
        if let Some(plan) = plan.filter(|_| remember) {
            (self.data)("lastSession", plan.saved(false, None));
        }
        match active {
            Some(Active::Host(hosted)) => {
                hosted.host.stop();
                if let Some(relay) = hosted.relay {
                    relay.stop();
                }
                for relay in hosted.retired {
                    relay.stop();
                }
                (self.data)("close", Value::Null);
                hosted.host.wait_for_listener().await;
            }
            Some(Active::Guest(guest)) => {
                send(&guest.tx, text(&json!({"type":"leave"})));
                send(&guest.tx, close(1000, "saiu"));
            }
            None => {}
        }
        generation
    }

    pub async fn dispatch(self: &Arc<Self>, method: &str, payload: Value) -> Option<Value> {
        let result = match method {
            "createServer" => {
                let generation = self.clear(false).await;
                outcome(self.start_host(generation, payload).await)
            }
            "joinServer" => {
                let generation = self.clear(false).await;
                outcome(self.start_guest(generation, payload).await)
            }
            "leave" => {
                self.shutdown().await;
                Value::Null
            }
            "forgetLastSession" => (self.data)("lastSession", Value::Null),
            "reconnectNow" => outcome(self.reconnect(None).await.map(|_| Value::Null)),
            "cancelReconnect" => {
                self.cancel_reconnect();
                Value::Null
            }
            "sendChat" => {
                if let Some(host) = self.host() {
                    host.chat(payload);
                } else {
                    let mut payload = if payload.is_object() {
                        payload
                    } else {
                        json!({"text":payload})
                    };
                    payload["type"] = json!("chat:send");
                    self.send_guest(&payload);
                }
                Value::Null
            }
            "getPin" => match &self.state().active {
                Some(Active::Host(hosted)) => hosted.host.pinned(),
                Some(Active::Guest(guest)) => guest.pin.clone(),
                None => Value::Null,
            },
            "setPin" => json!(
                self.host()
                    .is_some_and(|host| host.set_pin(arg(&payload, "id").as_str()))
            ),
            "kick" => {
                json!(self.host().is_some_and(|host| {
                    host.kick(arg(&payload, "id").as_str().unwrap_or_default())
                }))
            }
            "rotateInvite" => outcome(self.rotate().await.map(|_| Value::Null)),
            "decideJoin" => json!(self.host().is_some_and(|host| host.decide(
                payload["id"].as_str().unwrap_or_default(),
                payload["accept"] == true
            ))),
            "listJoinRequests" => self
                .host()
                .map(|host| host.join_requests())
                .unwrap_or_else(|| json!([])),
            "setClipBuffer" => {
                let active = arg(&payload, "active") == true;
                if let Some(host) = self.host() {
                    host.clip_buffer(active);
                } else {
                    self.send_guest(&json!({"type":"room:clip-buffer","active":active}));
                }
                Value::Null
            }
            "updateProfilePresence" => {
                if let Some(host) = self.host() {
                    host.update_profile(&payload);
                } else if payload.is_object() {
                    let mut message = payload;
                    message["type"] = json!("profile:update");
                    self.send_guest(&message);
                }
                Value::Null
            }
            "setScreenShare" => {
                let active = arg(&payload, "active") == true;
                if let Some(host) = self.host() {
                    host.set_share(active);
                } else {
                    self.send_guest(
                        &json!({"type":if active {"screenshare:start"} else {"screenshare:stop"}}),
                    );
                }
                Value::Null
            }
            "sendSignal" => {
                self.send_signal(payload);
                Value::Null
            }
            "requestAttachment" => {
                let id = arg(&payload, "messageId");
                if self.host().is_some() {
                    let image = (self.data)("attachment", id.clone());
                    (self.emit)("event:attachment", json!({"messageId":id,"dataUrl":image}));
                } else {
                    self.send_guest(&json!({"type":"chat:attachment","messageId":id}));
                }
                Value::Null
            }
            "searchChat" => self.search(payload).await,
            _ => return None,
        };
        Some(result)
    }

    fn host(&self) -> Option<Arc<Host>> {
        match &self.state().active {
            Some(Active::Host(hosted)) => Some(hosted.host.clone()),
            _ => None,
        }
    }

    fn send_guest(&self, payload: &Value) {
        if let Some(Active::Guest(guest)) = &self.state().active {
            send(&guest.tx, text(payload));
        }
    }

    fn send_signal(&self, mut payload: Value) {
        if !matches!(payload["channel"].as_str(), Some("voice" | "screen")) {
            return;
        }
        let Some(target) = payload["targetId"].as_str().map(str::to_owned) else {
            return;
        };
        let kind = if payload["pointer"].is_object() {
            "rtc:pointer"
        } else if payload["unwatched"].is_array() {
            "rtc:view"
        } else if payload["streams"].is_array() {
            "rtc:streams"
        } else if payload["candidate"].is_object() {
            "rtc:ice"
        } else if payload["sdp"]["type"] == "offer" {
            "rtc:offer"
        } else if payload["sdp"].is_object() {
            "rtc:answer"
        } else {
            return;
        };
        payload["type"] = json!(kind);
        if let Some(host) = self.host() {
            if let Some(fields) = payload.as_object_mut() {
                fields.remove("targetId");
            }
            payload["fromId"] = json!(host.id);
            host.direct(&target, &payload);
        } else if kind != "rtc:streams" {
            self.send_guest(&payload);
        }
    }

    async fn search(&self, query: Value) -> Value {
        let request = id();
        let (rx, since) = {
            let mut state = self.state();
            match &state.active {
                Some(Active::Guest(guest)) => {
                    let since = guest.since;
                    let (tx, rx) = oneshot::channel();
                    if !send(
                        &guest.tx,
                        text(&json!({"type":"chat:search","requestId":request,"query":query})),
                    ) {
                        return json!({"since":since,"messages":[]});
                    }
                    state.searches.insert(request.clone(), tx);
                    (rx, since)
                }
                _ => return (self.data)("search", json!({"query":query,"since":0})),
            }
        };
        if let Ok(Ok(page)) = timeout(Duration::from_secs(5), rx).await {
            return page;
        }
        self.state().searches.remove(&request);
        json!({"since":since,"messages":[]})
    }

    async fn start_host(self: &Arc<Self>, generation: u64, args: Value) -> Result<Value, String> {
        let username = clean_name(args["username"].as_str().unwrap_or_default());
        if username.is_empty() {
            return Err("nome de usuário inválido".into());
        }
        let port = args["port"]
            .as_u64()
            .and_then(|port| u16::try_from(port).ok())
            .filter(|port| *port > 0)
            .ok_or("porta inválida")?;
        let domain = args["useDomain"] == true;
        let token = if domain {
            transport::relay_key()?
        } else if let Some(token) = args["token"].as_str().filter(|token| !token.is_empty()) {
            token.to_owned()
        } else {
            transport::direct_key()?
        };
        let host = Host::start(
            port,
            token.clone(),
            username.clone(),
            self.emit.clone(),
            self.data.clone(),
        )
        .await?;
        let relay = if domain {
            match Relay::start(port, token.clone()).await {
                Ok(relay) => {
                    host.set_ice(relay.ice());
                    Some(relay)
                }
                Err(error) => {
                    host.stop();
                    return Err(error);
                }
            }
        } else {
            None
        };
        let local_ip = transport::local_ip();
        let mut connection = relay.as_ref().map(|relay| relay.connection(&token, true))
            .unwrap_or_else(|| json!({"inviteCode":null,"inviteUrl":null,"publicIp":null,"portStatus":"checking"}));
        connection["localInviteCode"] = json!(format!("{local_ip}:{port}#{token}"));
        connection["localIp"] = json!(local_ip);
        connection["port"] = json!(port);
        {
            let mut state = self.state();
            if state.generation != generation {
                host.stop();
                if let Some(relay) = relay {
                    relay.stop();
                }
                return Err("A sala foi encerrada.".into());
            }
            let conversation = (self.data)("open", args["conversationId"].clone());
            let plan = Plan {
                role: "host",
                label: if domain {
                    DOMAIN_HOST.to_owned()
                } else {
                    format!("{local_ip}:{port}")
                },
                args: json!({"username":username,"port":port,"conversationId":conversation,"useDomain":domain}),
            };
            (self.data)(
                "lastSession",
                plan.saved(true, Some("o app fechou no meio da conversa")),
            );
            state.plan = Some(plan);
            state.active = Some(Active::Host(Hosted {
                host: host.clone(),
                relay: relay.clone(),
                retired: Vec::new(),
                rotating: false,
                connection: connection.clone(),
            }));
            let history = (self.data)("history", Value::Null);
            if history
                .as_array()
                .is_some_and(|history| !history.is_empty())
            {
                (self.emit)("event:history", history);
            }
        }
        connection["selfId"] = json!(host.id);
        connection["token"] = json!(token);
        connection["participants"] = host.people();
        connection["features"] = host.features();
        if let Some(relay) = relay {
            self.watch_relay(generation, relay);
        } else {
            let this = self.clone();
            tokio::spawn(async move {
                transport::discover(this, generation, host).await;
            });
        }
        Ok(connection)
    }

    fn watch_relay(self: &Arc<Self>, generation: u64, relay: Arc<Relay>) {
        let mut status = relay.status();
        let this = Arc::downgrade(self);
        tokio::spawn(async move {
            while status.changed().await.is_ok() {
                let online = *status.borrow_and_update();
                let Some(this) = this.upgrade() else {
                    break;
                };
                let mut state = this.state();
                if state.generation != generation {
                    break;
                }
                let Some(Active::Host(hosted)) = state.active.as_mut() else {
                    break;
                };
                if hosted
                    .relay
                    .as_ref()
                    .is_none_or(|current| !Arc::ptr_eq(current, &relay))
                {
                    break;
                }
                let token = hosted.host.token();
                this.connection(hosted, relay.connection(&token, online));
                if online {
                    let ice = relay.ice();
                    hosted.host.set_ice(ice.clone());
                    (this.emit)("event:managed-ice", ice);
                }
                if relay.finished() {
                    break;
                }
            }
        });
    }

    fn connection(&self, hosted: &mut Hosted, update: Value) {
        if let (Some(existing), Some(fields)) =
            (hosted.connection.as_object_mut(), update.as_object())
        {
            existing.extend(fields.clone());
        }
        (self.emit)("event:connection", update);
    }

    fn network_update(&self, generation: u64, mut update: Value) {
        let mut state = self.state();
        if state.generation != generation {
            return;
        }
        let Some(Active::Host(hosted)) = state.active.as_mut() else {
            return;
        };
        if let Some(mut invite) = update["inviteCode"].as_str().and_then(Invite::parse) {
            invite.token = hosted.host.token();
            update["inviteCode"] = json!(invite.code());
            update["inviteUrl"] = json!(invite.link());
        }
        self.connection(hosted, update);
    }

    async fn rotate(self: &Arc<Self>) -> Result<(), String> {
        let (generation, host, old, token) = {
            let mut state = self.state();
            let generation = state.generation;
            let Some(Active::Host(hosted)) = state.active.as_mut() else {
                return Err("A troca de convite não está disponível agora.".into());
            };
            if hosted.rotating {
                return Err("A troca de convite não está disponível agora.".into());
            }
            let token = if hosted.relay.is_some() {
                transport::relay_key()?
            } else {
                transport::direct_key()?
            };
            hosted.rotating = true;
            (generation, hosted.host.clone(), hosted.relay.clone(), token)
        };
        let replacement = if old.is_some() {
            Relay::start(host.port, token.clone()).await.map(Some)
        } else {
            Ok(None)
        };
        let replacement = {
            let mut state = self.state();
            let current = state.generation == generation;
            let hosted = match state.active.as_mut() {
                Some(Active::Host(hosted)) if current => hosted,
                _ => {
                    if let Ok(Some(relay)) = replacement {
                        relay.stop();
                    }
                    return Err("A sala foi encerrada.".into());
                }
            };
            hosted.rotating = false;
            let replacement = replacement?;
            host.rotate(token.clone());
            let mut update = if let Some(relay) = &replacement {
                let ice = relay.ice();
                host.set_ice(ice.clone());
                (self.emit)("event:managed-ice", ice);
                hosted.relay = Some(relay.clone());
                if let Some(previous) = old {
                    hosted.retired.retain(|relay| !relay.finished());
                    previous.retire();
                    hosted.retired.push(previous);
                }
                relay.connection(&token, true)
            } else {
                let mut update = hosted.connection.clone();
                if let Some(mut invite) = update["inviteCode"].as_str().and_then(Invite::parse) {
                    invite.token = token.clone();
                    update["inviteCode"] = json!(invite.code());
                    update["inviteUrl"] = json!(invite.link());
                }
                update
            };
            let local_ip = hosted.connection["localIp"].as_str().unwrap_or("127.0.0.1");
            update["localInviteCode"] = json!(format!("{local_ip}:{}#{token}", host.port));
            self.connection(hosted, update);
            replacement
        };
        if let Some(relay) = replacement {
            self.watch_relay(generation, relay);
        }
        Ok(())
    }

    async fn start_guest(self: &Arc<Self>, generation: u64, args: Value) -> Result<Value, String> {
        let invite_text = args["invite"].as_str().unwrap_or_default().trim();
        let invite = Invite::parse(invite_text)
            .ok_or("link de convite inválido — cole o código completo")?;
        let username = clean_name(args["username"].as_str().unwrap_or_default());
        if username.is_empty() {
            return Err("nome de usuário inválido".into());
        }
        let mut changes = {
            let mut state = self.state();
            if state.generation != generation || state.connecting {
                return Err("já existe uma conexão em andamento".into());
            }
            state.connecting = true;
            state.changed.subscribe()
        };
        let result = tokio::select! {
            _ = changes.changed() => return Err("A entrada foi cancelada.".into()),
            result = transport::join(&invite, &username, &self.emit) => result,
        };
        let mut state = self.state();
        if state.generation != generation {
            return Err("A entrada foi cancelada.".into());
        }
        state.connecting = false;
        let (socket, joined) = result?;
        let (tx, rx) = mpsc::channel(32);
        let sharers: Vec<String> = joined["screenSharerIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|value| value.as_str().map(str::to_owned))
            .collect();
        let self_id = joined["selfId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or("host não confirmou a entrada")?
            .to_owned();
        let participants = joined["participants"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let mut features = json!({"mesh":joined["features"]["mesh"] == true,"approval":joined["features"]["approval"] == true});
        if invite.room.is_some() {
            features["managedIce"] = transport::managed_ice(&joined["features"]["managedIce"]);
        }
        let plan = Plan {
            role: "guest",
            label: invite.label(),
            args: json!({"username":username,"invite":invite_text}),
        };
        (self.data)(
            "lastSession",
            plan.saved(true, Some("o app fechou no meio da conversa")),
        );
        state.plan = Some(plan);
        state.active = Some(Active::Guest(Guest {
            tx,
            pin: Value::Null,
            sharers: sharers.clone(),
            since: now(),
            id: self_id.clone(),
        }));
        let this = self.clone();
        let relay = invite.room.is_some();
        tokio::spawn(async move {
            this.run_guest(generation, relay, socket, rx, changes).await;
        });
        Ok(
            json!({"selfId":self_id,"participants":participants,"screenSharerIds":sharers,
            "features":features,"secureChat":invite.secure}),
        )
    }

    async fn run_guest(
        self: Arc<Self>,
        generation: u64,
        relay: bool,
        socket: transport::Socket,
        mut rx: mpsc::Receiver<Message>,
        mut changes: watch::Receiver<u64>,
    ) {
        let (mut writer, mut reader) = socket.split();
        let mut last_seen = Instant::now();
        let mut heartbeat = interval(Duration::from_secs(5));
        let disconnected = loop {
            let outgoing = tokio::select! {
                biased;
                _ = changes.changed() => {
                    let _ = timeout(Duration::from_secs(1), writer.send(text(&json!({"type":"leave"})))).await;
                    let _ = timeout(Duration::from_secs(1), writer.send(close(1000, "saiu"))).await;
                    return;
                }
                queued = rx.recv() => match queued { Some(frame) => Some(frame), None => return },
                frame = reader.next() => {
                    let Some(Ok(frame)) = frame else { break (transport::describe_close(1006, true), false); };
                    last_seen = Instant::now();
                    match frame {
                        Message::Close(frame) => {
                            let (code, reason) = frame.map(|frame| (u16::from(frame.code), frame.reason.to_string()))
                                .unwrap_or((1006, String::new()));
                            break (if reason.is_empty() {transport::describe_close(code, true)} else {reason}, matches!(code, 4002 | 4003));
                        }
                        Message::Text(_) | Message::Binary(_) => {
                            if let Some(message) = decode(&frame) {
                                if message["type"] == "room:kicked" {
                                    let reason = message["reason"].as_str().unwrap_or("O anfitrião removeu você da sala.");
                                    break (reason.to_owned(), true);
                                }
                                self.guest_message(generation, message);
                            }
                        }
                        _ => {}
                    }
                    None
                },
                _ = heartbeat.tick() => {
                    if last_seen.elapsed() >= Duration::from_secs(15) { break (transport::describe_close(1006, true), false); }
                    relay.then(|| Message::Ping(Vec::new().into()))
                }
            };
            if let Some(frame) = outgoing {
                let done = frame.is_close();
                if !matches!(
                    timeout(Duration::from_secs(4), writer.send(frame)).await,
                    Ok(Ok(()))
                ) {
                    break ("a conexão com o host caiu".to_owned(), false);
                }
                if done {
                    return;
                }
            }
        };
        self.disconnected(generation, disconnected.0, disconnected.1);
    }

    fn guest_message(&self, generation: u64, message: Value) {
        let mut state = self.state();
        if state.generation != generation {
            return;
        }
        let Some(Active::Guest(guest)) = state.active.as_mut() else {
            return;
        };
        let kind = message["type"].as_str().unwrap_or_default();
        match kind {
            "presence:update" => {
                if let Some(participants) = message["participants"].as_array() {
                    let count = guest.sharers.len();
                    guest
                        .sharers
                        .retain(|id| participants.iter().any(|person| person["id"] == *id));
                    (self.emit)("event:participants", json!(participants));
                    if guest.sharers.len() != count {
                        (self.emit)("event:screenshare", json!(guest.sharers));
                    }
                }
            }
            "chat:pin" => {
                guest.pin = message["message"].clone();
                (self.emit)("event:pin", guest.pin.clone());
            }
            "chat:broadcast" => (self.emit)("event:chat", message["message"].clone()),
            "chat:history" => {
                guest.since = message["messages"][0]["ts"].as_u64().unwrap_or(guest.since);
                (self.emit)("event:history", message["messages"].clone());
            }
            "chat:results" => {
                if let Some(id) = message["requestId"].as_str() {
                    if let Some(resolve) = state.searches.remove(id) {
                        let _ = resolve.send(message["page"].clone());
                    }
                }
            }
            "chat:attachment" => (self.emit)(
                "event:attachment",
                json!({"messageId":message["messageId"],"dataUrl":message["dataUrl"]}),
            ),
            "rtc:offer" | "rtc:answer" | "rtc:ice" | "rtc:streams" | "rtc:pointer" | "rtc:view" => {
                (self.emit)("event:signal", signal_for_ui(message))
            }
            "screenshare:started" | "screenshare:stopped" => {
                if let Some(id) = message["fromId"].as_str() {
                    if kind == "screenshare:started" {
                        if !guest.sharers.iter().any(|current| current == id) {
                            guest.sharers.push(id.to_owned());
                        }
                    } else {
                        guest.sharers.retain(|current| current != id);
                    }
                    (self.emit)("event:screenshare", json!(guest.sharers));
                }
            }
            _ => {}
        }
    }

    fn disconnected(self: &Arc<Self>, generation: u64, reason: String, ended: bool) {
        let mut state = self.state();
        if state.generation != generation {
            return;
        }
        state.active = None;
        state.searches.clear();
        if ended {
            let removed = state
                .plan
                .take()
                .map(|plan| plan.args["invite"].clone())
                .unwrap_or_default();
            (self.data)("lastSession", Value::Null);
            (self.data)("closedInvite", removed);
            (self.emit)("event:disconnected", json!(reason));
            return;
        }
        if let Some(plan) = &state.plan {
            (self.data)("lastSession", plan.saved(true, Some(&reason)));
        }
        let settings = (self.data)("settings", Value::Null);
        if state.plan.is_none() || settings["app"]["autoReconnect"] == false {
            state.plan = None;
            (self.emit)("event:disconnected", json!(reason));
            return;
        }
        state.attempt = 0;
        state.reason = reason;
        self.schedule(&mut state);
    }

    fn schedule(self: &Arc<Self>, state: &mut Session) {
        let Some(plan) = &state.plan else {
            return;
        };
        let delay = RETRY[state.attempt];
        (self.emit)(
            "event:reconnect",
            json!({"state":"retrying","attempt":state.attempt+1,
            "maxAttempts":RETRY.len(),"nextAttemptAt":now()+delay,"reason":state.reason,"label":plan.label}),
        );
        clear_timer(state);
        let generation = state.generation;
        let weak = Arc::downgrade(self);
        let task = tokio::spawn(async move {
            sleep(Duration::from_millis(delay)).await;
            if let Some(this) = weak.upgrade() {
                let _ = this.reconnect(Some(generation)).await;
            }
        });
        state.timer = Some(task.abort_handle());
    }

    fn reconnect(
        self: &Arc<Self>,
        timed: Option<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + '_>> {
        Box::pin(async move {
            let (plan, generation, auto) = {
                let mut state = self.state();
                if timed.is_some_and(|generation| generation != state.generation)
                    || state.active.is_some()
                    || state.retrying
                    || state.connecting
                {
                    return Err("já existe uma conexão em andamento".into());
                }
                if timed.is_some() {
                    state.timer = None;
                } else {
                    clear_timer(&mut state);
                }
                let auto = state.plan.is_some();
                let plan = state
                    .plan
                    .clone()
                    .or_else(|| Plan::load((self.data)("settings", Value::Null)))
                    .ok_or("não há sala recente para voltar")?;
                state.retrying = true;
                if auto {
                    if timed.is_some() || state.attempt == 0 {
                        state.attempt += 1;
                    }
                    (self.emit)(
                        "event:reconnect",
                        json!({"state":"connecting","attempt":state.attempt,
                        "maxAttempts":RETRY.len(),"reason":state.reason,"label":plan.label}),
                    );
                }
                (plan, state.generation, auto)
            };
            let result = if plan.role == "host" {
                self.start_host(generation, plan.args.clone())
                    .await
                    .map(|result| {
                        let mut connection = result.clone();
                        for field in ["selfId", "participants", "features", "token"] {
                            if let Some(fields) = connection.as_object_mut() {
                                fields.remove(field);
                            }
                        }
                        json!({"state":"reconnected","role":"host","selfId":result["selfId"],
                        "participants":result["participants"],"features":result["features"],
                        "screenSharerIds":[],"connection":connection})
                    })
            } else {
                self.start_guest(generation, plan.args.clone())
                    .await
                    .map(|mut result| {
                        result["state"] = json!("reconnected");
                        result["role"] = json!("guest");
                        result
                    })
            };
            let mut state = self.state();
            if state.generation != generation {
                return Err("A volta foi cancelada.".into());
            }
            state.retrying = false;
            match result {
                Ok(result) => {
                    state.attempt = 0;
                    (self.emit)("event:reconnect", result);
                    Ok(())
                }
                Err(error) => {
                    if auto {
                        state.reason = error.clone();
                        if state.attempt >= RETRY.len() {
                            (self.data)("lastSession", plan.saved(true, Some(&error)));
                            state.plan = None;
                            (self.emit)(
                                "event:reconnect",
                                json!({"state":"failed","reason":error,"label":plan.label}),
                            );
                            (self.emit)("event:disconnected", json!(error));
                        } else {
                            self.schedule(&mut state);
                        }
                    }
                    Err(error)
                }
            }
        })
    }

    fn cancel_reconnect(&self) {
        let mut state = self.state();
        if state.active.is_some() {
            return;
        }
        let Some(plan) = state.plan.take() else {
            return;
        };
        let reason = if state.reason.is_empty() {
            "você cancelou a volta".to_owned()
        } else {
            state.reason.clone()
        };
        clear_timer(&mut state);
        state.retrying = false;
        state.connecting = false;
        state.generation += 1;
        state.changed.send_replace(state.generation);
        (self.data)("lastSession", plan.saved(false, Some(&reason)));
        (self.emit)(
            "event:reconnect",
            json!({"state":"failed","reason":reason,"label":plan.label}),
        );
    }
}

fn clear_timer(state: &mut Session) {
    if let Some(handle) = state.timer.take() {
        handle.abort();
    }
}
fn arg<'a>(value: &'a Value, key: &str) -> &'a Value {
    value.get(key).unwrap_or(value)
}
fn outcome(result: Result<Value, String>) -> Value {
    match result {
        Ok(data) => json!({"ok":true,"data":data}),
        Err(error) => json!({"ok":false,"error":error}),
    }
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn id() -> String {
    Uuid::new_v4().to_string()
}
fn wire_config() -> WebSocketConfig {
    WebSocketConfig::default()
        .read_buffer_size(8 * 1024)
        .write_buffer_size(8 * 1024)
        .max_write_buffer_size(MAX_PAYLOAD + 64 * 1024)
        .max_frame_size(Some(MAX_PAYLOAD + 37))
        .max_message_size(Some(MAX_PAYLOAD + 37))
}
fn text(value: &Value) -> Message {
    Message::Text(value.to_string().into())
}
fn send(sender: &mpsc::Sender<Message>, frame: Message) -> bool {
    sender.try_send(frame).is_ok()
}
fn close(code: u16, reason: &str) -> Message {
    Message::Close(Some(CloseFrame {
        code: CloseCode::from(code),
        reason: reason.into(),
    }))
}
fn decode(frame: &Message) -> Option<Value> {
    let data: &[u8] = match frame {
        Message::Text(value) => value.as_bytes(),
        Message::Binary(value) => value,
        _ => return None,
    };
    if data.len() > MAX_PAYLOAD {
        return None;
    }
    let value: Value = serde_json::from_slice(data).ok()?;
    value.get("type")?.as_str()?;
    Some(value)
}
fn signal_for_ui(mut message: Value) -> Value {
    if let Some(signal) = message.as_object_mut() {
        if let Some(kind) = signal
            .remove("type")
            .and_then(|kind| kind.as_str().map(str::to_owned))
        {
            signal.insert("kind".to_owned(), json!(kind.trim_start_matches("rtc:")));
        }
    }
    message
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;
    use tokio_tungstenite::{accept_async, connect_async};

    async fn next(socket: &mut transport::Socket, kind: &str) -> Value {
        timeout(Duration::from_secs(5), async {
            loop {
                let frame = socket
                    .next()
                    .await
                    .expect("open socket")
                    .expect("WebSocket frame");
                if let Some(message) = decode(&frame) {
                    if message["type"] == kind {
                        return message;
                    }
                }
                assert!(!frame.is_close(), "socket closed before {kind}");
            }
        })
        .await
        .expect("wire response")
    }

    async fn hello(socket: &mut transport::Socket, token: &str, username: &str) {
        socket
            .send(text(
                &json!({"type":"join","token":token,"username":username,"protocol":4}),
            ))
            .await
            .expect("send electron protocol join");
    }

    #[tokio::test]
    async fn electron_wire_approval_signals_room_controls_and_rotation() {
        let (events, mut observed) = mpsc::unbounded_channel();
        let emit: Emit = Arc::new(move |event, value| {
            let _ = events.send((event.to_owned(), value));
        });
        let data: Data = Arc::new(|op, args| match op {
            "settings" => json!({"security":{"approval":"manual"},"network":{"mesh":true}}),
            "history" => json!([]),
            "search" => json!({"messages":[],"since":args["since"]}),
            _ => Value::Null,
        });
        let host = Host::start(0, "OldToken".to_owned(), "Host".to_owned(), emit, data)
            .await
            .unwrap();
        let address = format!("ws://127.0.0.1:{}", host.port);
        let (mut guest, _) = connect_async(&address).await.unwrap();
        hello(&mut guest, "OldToken", "Host").await;
        next(&mut guest, "join:pending").await;
        let requests = timeout(Duration::from_secs(3), async {
            loop {
                let (name, value) = observed.recv().await.unwrap();
                if name == "event:join-requests" {
                    break value;
                }
            }
        })
        .await
        .unwrap();
        let guest_id = requests[0]["id"].as_str().unwrap();
        assert!(host.decide(guest_id, true));
        let accepted = next(&mut guest, "join:accepted").await;
        assert_eq!(accepted["selfId"], guest_id);
        assert_eq!(accepted["protocol"], 4);
        assert_eq!(accepted["features"], json!({"mesh":true,"approval":true}));
        assert_eq!(accepted["participants"][1]["username"], "Host (2)");
        guest
            .send(text(
                &json!({"type":"rtc:offer","targetId":host.id,"channel":"voice",
            "sdp":{"type":"offer","sdp":"v=0"}}),
            ))
            .await
            .unwrap();
        let signal = timeout(Duration::from_secs(3), async {
            loop {
                let (name, value) = observed.recv().await.unwrap();
                if name == "event:signal" {
                    break value;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(signal["kind"], "offer");
        assert_eq!(signal["fromId"], guest_id);
        assert!(signal.get("targetId").is_none());

        host.chat(json!({"text":"mensagem original"}));
        let sent = next(&mut guest, "chat:broadcast").await;
        let original = sent["message"]["id"].as_str().unwrap();
        guest
            .send(text(
                &json!({"type":"chat:send","text":"resposta","replyTo":original}),
            ))
            .await
            .unwrap();
        let reply = next(&mut guest, "chat:broadcast").await;
        assert_eq!(reply["message"]["reply"]["text"], "mensagem original");
        guest
            .send(text(
                &json!({"type":"chat:search","requestId":"electron-search",
            "query":{"text":"mensagem"}}),
            ))
            .await
            .unwrap();
        let search = next(&mut guest, "chat:results").await;
        assert_eq!(search["requestId"], "electron-search");
        assert!(search["page"]["since"].is_u64());
        assert!(host.set_pin(Some(original)));
        loop {
            let pin = next(&mut guest, "chat:pin").await;
            if !pin["message"].is_null() {
                assert_eq!(pin["message"]["id"], original);
                break;
            }
        }

        host.rotate("NewToken".to_owned());
        let (mut old, _) = connect_async(&address).await.unwrap();
        hello(&mut old, "OldToken", "Outro").await;
        assert_eq!(
            next(&mut old, "join:rejected").await["reason"],
            "token inválido"
        );
        host.set_share(true);
        assert_eq!(
            next(&mut guest, "screenshare:started").await["fromId"],
            host.id
        );
        assert!(host.kick(guest_id));
        next(&mut guest, "room:kicked").await;
        host.stop();
    }

    #[tokio::test]
    async fn profile_and_activity_updates_propagate_and_sanitize() {
        let (events, _observed) = mpsc::unbounded_channel();
        let emit: Emit = Arc::new(move |event, value| {
            let _ = events.send((event.to_owned(), value));
        });
        let data: Data = Arc::new(|op, _| match op {
            "settings" => json!({"security":{"approval":"auto"},"network":{"mesh":false}}),
            "history" => json!([]),
            _ => Value::Null,
        });
        let host = Host::start(0, "RoomTok".to_owned(), "Anfitriao".to_owned(), emit, data)
            .await
            .unwrap();
        host.update_profile(&json!({
            "profile": {
                "avatar": "preset:aurora",
                "bio": "Jogando com amigos",
                "status": "online",
                "accentColor": "violet"
            },
            "activity": { "kind": "playing", "name": "Roblox", "startedAt": 1700000000000u64 },
            "listening": { "kind": "listening", "name": "Spotify", "details": "Daft Punk - Instant Crush" }
        }));

        let address = format!("ws://127.0.0.1:{}", host.port);
        let (mut guest, _) = connect_async(&address).await.unwrap();
        hello(&mut guest, "RoomTok", "Convidado").await;
        let accepted = next(&mut guest, "join:accepted").await;
        assert_eq!(accepted["participants"][0]["profile"]["avatar"], "preset:aurora");
        assert_eq!(accepted["participants"][0]["activity"]["name"], "Roblox");
        assert_eq!(
            accepted["participants"][0]["listening"]["details"],
            "Daft Punk - Instant Crush"
        );

        guest
            .send(text(&json!({
                "type": "profile:update",
                "profile": {
                    "avatar": "data:image/svg+xml;base64,PHN2Zz4=",
                    "bio": "Curto FPS",
                    "pronouns": "ele/dele",
                    "status": "busy"
                },
                "activity": { "kind": "playing", "name": "VALORANT" }
            })))
            .await
            .unwrap();

        loop {
            let update = next(&mut guest, "presence:update").await;
            let people = update["participants"].as_array().unwrap();
            if let Some(person) = people.iter().find(|p| p["username"] == "Convidado")
                && person["activity"]["name"] == "VALORANT"
            {
                assert!(person["profile"].get("avatar").is_none());
                assert_eq!(person["profile"]["bio"], "Curto FPS");
                assert_eq!(person["profile"]["pronouns"], "ele/dele");
                assert_eq!(person["profile"]["status"], "busy");
                break;
            }
        }
        host.stop();
    }

    #[tokio::test]
    async fn rust_guest_reconnects_to_protocol_four_after_transport_loss() {
        let server = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = server.local_addr().unwrap().port();
        let (close_first, dropped) = oneshot::channel();
        let server_task = tokio::spawn(async move {
            let mut drop_first = Some(dropped);
            for self_id in ["fixture-first", "fixture-return"] {
                let (tcp, _) = server.accept().await.unwrap();
                let mut socket = accept_async(tcp).await.unwrap();
                let request = decode(&socket.next().await.unwrap().unwrap()).unwrap();
                assert_eq!(
                    request,
                    json!({"type":"join","protocol":4,"username":"Convidado","token":"Original"})
                );
                socket.send(text(&json!({"type":"join:accepted","protocol":4,"selfId":self_id,
                    "participants":[],"screenSharerIds":[],"features":{"mesh":false,"approval":false}}))).await.unwrap();
                if let Some(drop_first) = drop_first.take() {
                    drop_first.await.unwrap();
                    drop(socket);
                } else {
                    let mut messages = socket;
                    while let Some(Ok(frame)) = messages.next().await {
                        if frame.is_close()
                            || decode(&frame).is_some_and(|value| value["type"] == "leave")
                        {
                            break;
                        }
                    }
                }
            }
        });
        let (events, mut observed) = mpsc::unbounded_channel();
        let network = Arc::new(Network::new(
            move |event, value| {
                let _ = events.send((event.to_owned(), value));
            },
            |action, _| {
                if action == "settings" {
                    json!({"app":{"autoReconnect":true}})
                } else {
                    Value::Null
                }
            },
        ));
        let result = network
            .dispatch(
                "joinServer",
                json!({"invite":format!("127.0.0.1:{port}#Original"),
            "username":"Convidado"}),
            )
            .await
            .unwrap();
        assert_eq!(result["ok"], true);
        assert_eq!(result["data"]["selfId"], "fixture-first");
        close_first.send(()).unwrap();
        let reconnected = timeout(Duration::from_secs(8), async {
            loop {
                let (event, value) = observed.recv().await.unwrap();
                if event == "event:reconnect" && value["state"] == "reconnected" {
                    break value;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(reconnected["selfId"], "fixture-return");
        network.shutdown().await;
        timeout(Duration::from_secs(3), server_task)
            .await
            .unwrap()
            .unwrap();
    }
}
