use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc, watch};
use tokio::time::{interval, timeout};
use tokio_tungstenite::tungstenite::Message;

use super::{Data, Emit, PROTOCOL, ROOM_ENDED, close, id, now, text, wire_config};

const MAX_QUEUED_BYTES: usize = 24 * 1024 * 1024;

struct Queued {
    frame: Message,
    budget: OwnedSemaphorePermit,
}

struct Peer {
    address: String,
    tx: mpsc::Sender<Queued>,
    byte_budget: Arc<Semaphore>,
    cancel: watch::Sender<bool>,
    joined: Option<String>,
    queued: Option<(String, u64)>,
    opened: Instant,
    since: u64,
    first: Option<String>,
    searching: bool,
    clips: bool,
    profile: Value,
    activity: Value,
    listening: Value,
}

pub struct Host {
    pub id: String,
    pub port: u16,
    emit: Emit,
    data: Data,
    stop: watch::Sender<bool>,
    listener_closed: watch::Sender<bool>,
    state: Mutex<Room>,
}

struct Room {
    token: String,
    username: String,
    peers: HashMap<String, Peer>,
    attempts: HashMap<String, (u32, Instant)>,
    sharers: HashSet<String>,
    ice: Value,
    pin: Value,
    quotes: std::collections::VecDeque<(String, u64, Value)>,
    clips: bool,
    profile: Value,
    activity: Value,
    listening: Value,
}

impl Host {
    pub async fn start(
        port: u16,
        token: String,
        username: String,
        emit: Emit,
        data: Data,
    ) -> Result<Arc<Self>, String> {
        let listener = TcpListener::bind(("0.0.0.0", port))
            .await
            .map_err(|error| format!("Não foi possível abrir a porta {port}: {error}"))?;
        let port = listener
            .local_addr()
            .map_err(|error| error.to_string())?
            .port();
        let (stop, mut stopped) = watch::channel(false);
        let host = Arc::new(Self {
            id: id(),
            port,
            emit,
            data,
            stop,
            listener_closed: watch::channel(false).0,
            state: Mutex::new(Room {
                token,
                username: clean_name(&username),
                peers: HashMap::new(),
                attempts: HashMap::new(),
                sharers: HashSet::new(),
                ice: Value::Null,
                pin: Value::Null,
                quotes: Default::default(),
                clips: false,
                profile: Value::Null,
                activity: Value::Null,
                listening: Value::Null,
            }),
        });
        let running = host.clone();
        tokio::spawn(async move {
            loop {
                let accepted = tokio::select! {
                    _ = stopped.changed() => break,
                    result = listener.accept() => result,
                };
                match accepted {
                    Ok((socket, address)) => {
                        let _ = socket.set_nodelay(true);
                        tokio::spawn(running.clone().serve(socket, address.ip().to_string()));
                    }
                    Err(error) => {
                        (running.emit)("event:error", json!(error.to_string()));
                        break;
                    }
                }
            }
            drop(listener);
            running.listener_closed.send_replace(true);
        });
        Ok(host)
    }

    fn room(&self) -> MutexGuard<'_, Room> {
        self.state.lock().unwrap_or_else(|error| error.into_inner())
    }

    async fn serve(self: Arc<Self>, tcp: TcpStream, address: String) {
        let mut stopped = self.stop.subscribe();
        if *stopped.borrow() {
            return;
        }
        let upgraded = timeout(
            Duration::from_secs(8),
            tokio_tungstenite::accept_async_with_config(tcp, Some(wire_config())),
        );
        let socket = tokio::select! {
            _ = stopped.changed() => return,
            result = upgraded => match result {
                Ok(Ok(socket)) => socket,
                _ => return,
            },
        };
        let id = id();
        let (tx, mut rx) = mpsc::channel(32);
        let (cancel, mut cancelled) = watch::channel(false);
        {
            let mut room = self.room();
            if *stopped.borrow() || room.peers.len() >= 128 {
                return;
            }
            room.peers.insert(
                id.clone(),
                Peer {
                    address,
                    tx,
                    byte_budget: Arc::new(Semaphore::new(MAX_QUEUED_BYTES)),
                    cancel,
                    joined: None,
                    queued: None,
                    opened: Instant::now(),
                    since: now(),
                    first: None,
                    searching: false,
                    clips: false,
                    profile: Value::Null,
                    activity: Value::Null,
                    listening: Value::Null,
                },
            );
        }
        let (mut writer, mut reader) = socket.split();
        let mut pulse = interval(Duration::from_secs(5));
        let mut last_seen = Instant::now();
        loop {
            let outgoing = tokio::select! {
                biased;
                _ = stopped.changed() => Some((close(4002, ROOM_ENDED), None)),
                _ = cancelled.changed() => break,
                queued = rx.recv() => match queued {
                    Some(message) => Some((message.frame, Some(message.budget))),
                    None => break,
                },
                frame = reader.next() => {
                    let Some(Ok(frame)) = frame else { break; };
                    last_seen = Instant::now();
                    match frame {
                        Message::Close(_) => break,
                        Message::Text(_) | Message::Binary(_) => {
                            if let Some(message) = super::decode(&frame) {
                                self.receive(&id, message);
                            }
                        }
                        _ => {}
                    }
                    None
                },
                _ = pulse.tick() => {
                    if last_seen.elapsed() >= Duration::from_secs(15) { break; }
                    if let Some(reply) = self.expire(&id) {
                        let _ = timeout(Duration::from_secs(3), writer.send(text(&reply))).await;
                        Some((close(4001, "o host não respondeu a tempo"), None))
                    } else {
                        let waiting = self.room().peers.get(&id)
                            .is_some_and(|peer| peer.joined.is_none() && peer.queued.is_none()
                                && peer.opened.elapsed() >= Duration::from_secs(10));
                        if waiting { Some((close(4000, "join não recebido"), None)) }
                        else { Some((Message::Ping(Vec::new().into()), None)) }
                    }
                }
            };
            if let Some((message, _budget)) = outgoing {
                let done = message.is_close();
                if !matches!(
                    timeout(Duration::from_secs(3), writer.send(message)).await,
                    Ok(Ok(()))
                ) || done
                {
                    break;
                }
            }
        }
        let mut room = self.room();
        let peer = room.peers.remove(&id);
        if !*stopped.borrow() {
            if peer.as_ref().is_some_and(|peer| peer.queued.is_some()) {
                self.emit_queue(&room);
            }
            if room.sharers.remove(&id) {
                self.share_update(&room, &id, false);
            }
            if peer.is_some_and(|peer| peer.joined.is_some()) {
                self.presence(&room);
            }
        }
    }

    pub fn stop(&self) {
        self.stop.send_replace(true);
    }

    pub async fn wait_for_listener(&self) {
        let mut closed = self.listener_closed.subscribe();
        let _ = closed.wait_for(|closed| *closed).await;
    }

    pub fn stop_receiver(&self) -> watch::Receiver<bool> {
        self.stop.subscribe()
    }

    pub fn token(&self) -> String {
        self.room().token.clone()
    }

    pub fn rotate(&self, token: String) {
        let mut room = self.room();
        room.token = token;
        for peer in room.peers.values_mut().filter(|peer| peer.queued.is_some()) {
            peer.queued = None;
            reject(peer, "O convite mudou. Peça o novo link ao host.");
        }
        self.emit_queue(&room);
    }

    pub fn set_ice(&self, ice: Value) {
        self.room().ice = ice;
    }

    pub fn features(&self) -> Value {
        self.room_features(&self.room())
    }

    fn room_features(&self, room: &Room) -> Value {
        let settings = (self.data)("settings", Value::Null);
        let mut features = json!({
            "mesh": settings["network"]["mesh"].as_bool().unwrap_or(false),
            "approval": settings["security"]["approval"] == "manual"
        });
        if room.ice.is_array() {
            features["managedIce"] = room.ice.clone();
        }
        features
    }

    pub fn people(&self) -> Value {
        self.participants(&self.room())
    }

    fn participants(&self, room: &Room) -> Value {
        let mut host_entry = json!({
            "id": self.id, "username": room.username, "isHost": true, "clipBuffer": room.clips
        });
        attach_presence(&mut host_entry, &room.profile, &room.activity, &room.listening);
        let mut people = vec![host_entry];
        people.extend(room.peers.iter().filter_map(|(id, peer)| {
            let username = peer.joined.as_ref()?;
            let mut entry = json!({"id": id, "username": username, "isHost": false, "clipBuffer": peer.clips});
            attach_presence(&mut entry, &peer.profile, &peer.activity, &peer.listening);
            Some(entry)
        }));
        Value::Array(people)
    }

    fn presence(&self, room: &Room) {
        let people = self.participants(room);
        broadcast(
            room,
            &json!({"type":"presence:update","participants":people}),
        );
        (self.emit)("event:participants", people);
    }

    pub fn join_requests(&self) -> Value {
        queue(&self.room())
    }

    fn emit_queue(&self, room: &Room) {
        (self.emit)("event:join-requests", queue(room));
    }

    pub fn decide(&self, id: &str, accept: bool) -> bool {
        let mut room = self.room();
        let Some((username, _)) = room.peers.get_mut(id).and_then(|peer| peer.queued.take()) else {
            return false;
        };
        self.emit_queue(&room);
        if accept {
            self.admit(&mut room, id, username);
        } else if let Some(peer) = room.peers.get(id) {
            reject(peer, "o host não aprovou sua entrada");
        }
        true
    }

    fn expire(&self, id: &str) -> Option<Value> {
        let mut room = self.room();
        let peer = room.peers.get_mut(id)?;
        let (_, since) = peer.queued.as_ref()?;
        if now().saturating_sub(*since) < 120_000 {
            return None;
        }
        peer.queued = None;
        self.emit_queue(&room);
        Some(json!({"type":"join:rejected","reason":"o host não respondeu a tempo"}))
    }

    pub fn direct(&self, id: &str, message: &Value) {
        if let Some(peer) = self.room().peers.get(id) {
            if peer.joined.is_some() {
                queue_frame(peer, text(message));
            }
        }
    }

    pub fn kick(&self, id: &str) -> bool {
        let room = self.room();
        let Some(peer) = room.peers.get(id).filter(|peer| peer.joined.is_some()) else {
            return false;
        };
        let reason = "O anfitrião removeu você da sala.";
        queue_frame(peer, text(&json!({"type":"room:kicked","reason":reason})));
        queue_frame(peer, close(4003, reason));
        true
    }

    pub fn clip_buffer(&self, active: bool) {
        let mut room = self.room();
        if room.clips != active {
            room.clips = active;
            self.presence(&room);
        }
    }

    pub fn update_profile(&self, payload: &Value) {
        let mut room = self.room();
        let mut changed = false;
        if let Some(profile) = payload.get("profile") {
            let clean = sanitize_wire_profile(profile);
            if room.profile != clean {
                room.profile = clean;
                changed = true;
            }
        }
        if let Some(activity) = payload.get("activity") {
            let clean = sanitize_wire_activity(activity);
            if room.activity != clean {
                room.activity = clean;
                changed = true;
            }
        }
        if let Some(listening) = payload.get("listening") {
            let clean = sanitize_wire_activity(listening);
            if room.listening != clean {
                room.listening = clean;
                changed = true;
            }
        }
        if changed {
            self.presence(&room);
        }
    }

    pub fn pinned(&self) -> Value {
        self.room().pin.clone()
    }

    pub fn set_pin(&self, id: Option<&str>) -> bool {
        let mut room = self.room();
        let quote = match id {
            Some(id) => self.resolve_quote(&room, id, 0, None),
            None => Value::Null,
        };
        if id.is_some() && quote.is_null() {
            return false;
        }
        room.pin = quote.clone();
        broadcast(&room, &json!({"type":"chat:pin","message":quote}));
        (self.emit)("event:pin", quote);
        true
    }

    pub fn chat(&self, payload: Value) {
        let mut room = self.room();
        let username = room.username.clone();
        self.publish(&mut room, &self.id, &username, payload, 0, None);
    }

    fn publish(
        &self,
        room: &mut Room,
        from: &str,
        username: &str,
        payload: Value,
        since: u64,
        first: Option<&str>,
    ) {
        let body = payload
            .as_str()
            .or_else(|| payload["text"].as_str())
            .unwrap_or_default();
        let body = limited(body.trim(), 2000);
        let attachment = image(&payload["attachment"]);
        if body.is_empty() && attachment.is_none() {
            return;
        }
        let id = id();
        let now = now();
        let mut message = json!({"id":id,"fromId":from,"username":username,"text":body,"ts":now});
        if let Some(attachment) = attachment {
            message["attachment"] = attachment;
        }
        if let Some(reply) = payload["replyTo"].as_str() {
            let quote = self.resolve_quote(room, reply, since, first);
            if !quote.is_null() {
                message["reply"] = quote;
            }
        }
        room.quotes.push_back((id.clone(), now, quote(&message)));
        if room.quotes.len() > 500 {
            room.quotes.pop_front();
        }
        (self.data)("persist", message.clone());
        broadcast(room, &json!({"type":"chat:broadcast","message":message}));
        for peer in room.peers.values_mut().filter(|peer| peer.joined.is_some()) {
            if peer.first.is_none() {
                peer.first = Some(id.clone());
            }
        }
        (self.emit)("event:chat", message);
    }

    fn resolve_quote(&self, room: &Room, id: &str, since: u64, first: Option<&str>) -> Value {
        if id.is_empty() || id.len() > 100 {
            return Value::Null;
        }
        if let Some(index) = room
            .quotes
            .iter()
            .position(|(key, timestamp, _)| key == id && *timestamp >= since)
        {
            let oldest =
                first.and_then(|first| room.quotes.iter().position(|(key, _, _)| key == first));
            if oldest.is_none_or(|oldest| index >= oldest) {
                return room.quotes[index].2.clone();
            }
        }
        let page = (self.data)(
            "search",
            json!({"query":{"text":"","anchor":id},"since":since,"firstId":first}),
        );
        page["messages"]
            .as_array()
            .and_then(|messages| messages.iter().find(|message| message["id"] == id))
            .map(quote)
            .unwrap_or_default()
    }

    pub fn set_share(&self, active: bool) {
        self.share(&mut self.room(), &self.id, active);
    }

    fn share(&self, room: &mut Room, id: &str, active: bool) {
        let changed = if active {
            room.sharers.insert(id.to_owned())
        } else {
            room.sharers.remove(id)
        };
        if changed {
            self.share_update(room, id, active);
        }
    }

    fn share_update(&self, room: &Room, id: &str, active: bool) {
        broadcast(
            room,
            &json!({
                "type": if active {"screenshare:started"} else {"screenshare:stopped"},
                "fromId": id
            }),
        );
        (self.emit)("event:screenshare", json!(room.sharers));
    }

    fn attempt_join(&self, room: &mut Room, id: &str, message: &Value) {
        let Some(peer) = room.peers.get(id).filter(|peer| peer.joined.is_none()) else {
            return;
        };
        let protocol = message["protocol"].as_u64().unwrap_or(1);
        if protocol != PROTOCOL {
            reject(
                peer,
                if protocol < PROTOCOL {
                    "seu Only está desatualizado — atualize para entrar neste servidor"
                } else {
                    "o Only do host está desatualizado — peça para ele atualizar"
                },
            );
            return;
        }
        room.attempts
            .retain(|_, (_, first)| first.elapsed() <= Duration::from_secs(60));
        if room
            .attempts
            .get(&peer.address)
            .is_some_and(|(tries, _)| *tries >= 5)
        {
            reject(peer, "muitas tentativas — tente novamente em um minuto");
            return;
        }
        if message["token"] != room.token {
            room.attempts
                .entry(peer.address.clone())
                .or_insert((0, Instant::now()))
                .0 += 1;
            reject(peer, "token inválido");
            return;
        }
        let username = clean_name(message["username"].as_str().unwrap_or_default());
        if username.is_empty() {
            reject(peer, "nome de usuário inválido");
            return;
        }
        room.attempts.remove(&peer.address);
        if self.room_features(room)["approval"] == true {
            if let Some(peer) = room.peers.get_mut(id) {
                peer.queued = Some((username, now()));
                queue_frame(
                    peer,
                    text(&json!({
                        "type":"join:pending","reason":"o host precisa aprovar sua entrada"
                    })),
                );
            }
            self.emit_queue(room);
            return;
        }
        self.admit(room, id, username);
    }

    fn admit(&self, room: &mut Room, id: &str, username: String) {
        let taken: HashSet<_> = std::iter::once(room.username.to_lowercase())
            .chain(
                room.peers
                    .values()
                    .filter_map(|peer| peer.joined.as_ref().map(|name| name.to_lowercase())),
            )
            .collect();
        let available = if !taken.contains(&username.to_lowercase()) {
            username
        } else {
            (2..100)
                .map(|suffix| format!("{username} ({suffix})"))
                .find(|name| !taken.contains(&name.to_lowercase()))
                .unwrap_or_else(|| format!("{username} ({})", &id[..4]))
        };
        let history = (self.data)("history", Value::Null);
        if let Some(peer) = room.peers.get_mut(id) {
            peer.queued = None;
            peer.joined = Some(available);
            peer.since = history[0]["ts"].as_u64().unwrap_or_else(now);
            peer.first = history[0]["id"].as_str().map(str::to_owned);
        }
        if let Some(peer) = room.peers.get(id) {
            queue_frame(
                peer,
                text(&json!({
                    "type":"join:accepted","protocol":PROTOCOL,"selfId":id,
                    "participants":self.participants(room),"screenSharerIds":room.sharers,
                    "features":self.room_features(room)
                })),
            );
            if history
                .as_array()
                .is_some_and(|history| !history.is_empty())
            {
                queue_frame(
                    peer,
                    text(&json!({"type":"chat:history","messages":history})),
                );
            }
            queue_frame(peer, text(&json!({"type":"chat:pin","message":room.pin})));
        }
        self.presence(room);
    }

    fn receive(self: &Arc<Self>, id: &str, mut message: Value) {
        let mut room = self.room();
        let kind = message["type"].as_str().unwrap_or_default().to_owned();
        if kind == "join" {
            self.attempt_join(&mut room, id, &message);
            return;
        }
        let Some(peer) = room.peers.get_mut(id).filter(|peer| peer.joined.is_some()) else {
            return;
        };
        match kind.as_str() {
            "chat:send" => {
                let username = peer.joined.clone().unwrap_or_default();
                let since = peer.since;
                let first = peer.first.clone();
                self.publish(&mut room, id, &username, message, since, first.as_deref());
            }
            "chat:search" => {
                let query = &message["query"];
                let Some(request) = message["requestId"]
                    .as_str()
                    .filter(|request| request.len() <= 64)
                else {
                    return;
                };
                let valid = query["text"]
                    .as_str()
                    .is_some_and(|s| s.chars().count() <= 200)
                    && query
                        .get("anchor")
                        .is_none_or(|anchor| anchor.as_str().is_some_and(|s| s.len() <= 128));
                if !valid {
                    return;
                }
                if peer.searching {
                    queue_frame(
                        peer,
                        text(&json!({"type":"chat:results","requestId":request,
                        "page":{"messages":[],"since":peer.since}})),
                    );
                } else {
                    peer.searching = true;
                    let args = json!({"query":query,"since":peer.since,"firstId":peer.first});
                    let host = self.clone();
                    let id = id.to_owned();
                    let request = request.to_owned();
                    tokio::task::spawn_blocking(move || {
                        let page = (host.data)("search", args);
                        let mut room = host.room();
                        if let Some(peer) = room.peers.get_mut(&id) {
                            peer.searching = false;
                            queue_frame(
                                peer,
                                text(
                                    &json!({"type":"chat:results","requestId":request,"page":page}),
                                ),
                            );
                        }
                    });
                }
            }
            "chat:attachment" => {
                if let Some(message_id) = message["messageId"].as_str().filter(|id| id.len() <= 128)
                {
                    let seen = self.resolve_quote(
                        &room,
                        message_id,
                        room.peers[id].since,
                        room.peers[id].first.as_deref(),
                    );
                    let image = if seen.is_null() {
                        Value::Null
                    } else {
                        (self.data)("attachment", json!(message_id))
                    };
                    queue_frame(
                        &room.peers[id],
                        text(
                            &json!({"type":"chat:attachment","messageId":message_id,"dataUrl":image}),
                        ),
                    );
                }
            }
            "room:clip-buffer" => {
                if let Some(active) = message["active"].as_bool() {
                    if peer.clips != active {
                        peer.clips = active;
                        self.presence(&room);
                    }
                }
            }
            "profile:update" => {
                let mut changed = false;
                if let Some(profile) = message.get("profile") {
                    let clean = sanitize_wire_profile(profile);
                    if peer.profile != clean {
                        peer.profile = clean;
                        changed = true;
                    }
                }
                if let Some(activity) = message.get("activity") {
                    let clean = sanitize_wire_activity(activity);
                    if peer.activity != clean {
                        peer.activity = clean;
                        changed = true;
                    }
                }
                if let Some(listening) = message.get("listening") {
                    let clean = sanitize_wire_activity(listening);
                    if peer.listening != clean {
                        peer.listening = clean;
                        changed = true;
                    }
                }
                if changed {
                    self.presence(&room);
                }
            }
            "screenshare:start" => self.share(&mut room, id, true),
            "screenshare:stop" => self.share(&mut room, id, false),
            "leave" => queue_frame(peer, close(1000, "saiu")),
            "rtc:offer" | "rtc:answer" | "rtc:ice" | "rtc:pointer" | "rtc:view" => {
                let Some(target) = message["targetId"].as_str().map(str::to_owned) else {
                    return;
                };
                let channel = message["channel"].as_str().unwrap_or_default();
                if !matches!(channel, "voice" | "screen") {
                    return;
                }
                if kind == "rtc:pointer" && (channel != "screen" || !message["pointer"].is_object())
                {
                    return;
                }
                if kind == "rtc:view" {
                    let valid_list = |list: &Value| {
                        list.as_array().is_some_and(|ids| {
                            ids.len() <= room.peers.len() + 1 && ids.iter().all(Value::is_string)
                        })
                    };
                    if channel != "screen"
                        || !valid_list(&message["unwatched"])
                        || message
                            .get("audioOnly")
                            .is_some_and(|list| !valid_list(list))
                    {
                        return;
                    }
                }
                if let Some(fields) = message.as_object_mut() {
                    fields.remove("targetId");
                    fields.insert("fromId".to_owned(), json!(id));
                }
                if target == self.id {
                    (self.emit)("event:signal", super::signal_for_ui(message));
                } else if let Some(peer) =
                    room.peers.get(&target).filter(|peer| peer.joined.is_some())
                {
                    queue_frame(peer, text(&message));
                }
            }
            _ => {}
        }
    }
}

fn reject(peer: &Peer, reason: &str) {
    queue_frame(peer, text(&json!({"type":"join:rejected","reason":reason})));
    queue_frame(peer, close(4001, reason));
}

fn queue(room: &Room) -> Value {
    let mut requests: Vec<_> = room
        .peers
        .iter()
        .filter_map(|(id, peer)| {
            let (username, requested) = peer.queued.as_ref()?;
            Some(json!({"id":id,"username":username,"requestedAt":requested}))
        })
        .collect();
    requests.sort_by_key(|row| row["requestedAt"].as_u64());
    json!(requests)
}

fn queue_frame(peer: &Peer, frame: Message) {
    let budget = peer
        .byte_budget
        .clone()
        .try_acquire_many_owned(frame.len() as u32);
    let sent = budget.is_ok_and(|budget| peer.tx.try_send(Queued { frame, budget }).is_ok());
    if !sent {
        peer.cancel.send_replace(true);
    }
}

fn broadcast(room: &Room, message: &Value) {
    let frame = text(message);
    for peer in room.peers.values().filter(|peer| peer.joined.is_some()) {
        queue_frame(peer, frame.clone());
    }
}

fn quote(message: &Value) -> Value {
    let text = message["text"]
        .as_str()
        .filter(|text| !text.is_empty())
        .unwrap_or("Imagem anexada");
    json!({"id":message["id"],"username":message["username"],"text":limited(text, 180)})
}

pub fn clean_name(name: &str) -> String {
    limited(&name.split_whitespace().collect::<Vec<_>>().join(" "), 24)
}

fn attach_presence(entry: &mut Value, profile: &Value, activity: &Value, listening: &Value) {
    if profile.is_object() && !profile.as_object().is_none_or(|map| map.is_empty()) {
        entry["profile"] = profile.clone();
    }
    if activity.is_object() {
        entry["activity"] = activity.clone();
    }
    if listening.is_object() {
        entry["listening"] = listening.clone();
    }
}

fn sanitize_wire_profile(value: &Value) -> Value {
    let Some(obj) = value.as_object() else {
        return Value::Null;
    };
    let mut clean = serde_json::Map::new();
    if let Some(avatar) = obj.get("avatar").and_then(Value::as_str) {
        let valid = matches!(
            avatar,
            "preset:aurora"
                | "preset:nebula"
                | "preset:forest"
                | "preset:sunset"
                | "preset:midnight"
                | "preset:volt"
                | "preset:sakura"
                | "preset:crimson"
        ) || (avatar.len() <= 220_000
            && (avatar.starts_with("data:image/webp;base64,")
                || avatar.starts_with("data:image/png;base64,")
                || avatar.starts_with("data:image/jpeg;base64,")));
        if valid {
            clean.insert("avatar".to_owned(), json!(avatar));
        }
    }
    if let Some(bio) = obj.get("bio").and_then(Value::as_str) {
        let bio = limited(bio.replace("\r\n", "\n").replace('\r', "\n").trim(), 190);
        if !bio.is_empty() {
            clean.insert("bio".to_owned(), json!(bio));
        }
    }
    if let Some(status_text) = obj.get("customStatus").and_then(Value::as_str) {
        let status_text = limited(
            &status_text.split_whitespace().collect::<Vec<_>>().join(" "),
            60,
        );
        if !status_text.is_empty() {
            clean.insert("customStatus".to_owned(), json!(status_text));
        }
    }
    if let Some(pronouns) = obj.get("pronouns").and_then(Value::as_str) {
        let pronouns = limited(
            &pronouns.split_whitespace().collect::<Vec<_>>().join(" "),
            24,
        );
        if !pronouns.is_empty() {
            clean.insert("pronouns".to_owned(), json!(pronouns));
        }
    }
    if let Some(status) = obj.get("status").and_then(Value::as_str)
        && matches!(status, "online" | "away" | "busy" | "invisible")
    {
        clean.insert("status".to_owned(), json!(status));
    }
    if let Some(accent) = obj.get("accentColor").and_then(Value::as_str) {
        let valid_preset = matches!(
            accent,
            "indigo" | "violet" | "cyan" | "emerald" | "rose" | "amber" | "crimson" | "slate"
        );
        let valid_hex = accent.len() == 7
            && accent.starts_with('#')
            && accent[1..].bytes().all(|byte| byte.is_ascii_hexdigit());
        if valid_preset || valid_hex {
            clean.insert("accentColor".to_owned(), json!(accent));
        }
    }
    if clean.is_empty() {
        Value::Null
    } else {
        Value::Object(clean)
    }
}

fn sanitize_wire_activity(value: &Value) -> Value {
    let Some(obj) = value.as_object() else {
        return Value::Null;
    };
    let Some(kind) = obj
        .get("kind")
        .and_then(Value::as_str)
        .filter(|kind| matches!(*kind, "playing" | "listening" | "watching" | "creating"))
    else {
        return Value::Null;
    };
    let name = obj
        .get("name")
        .and_then(Value::as_str)
        .map(|s| limited(&s.split_whitespace().collect::<Vec<_>>().join(" "), 64))
        .unwrap_or_default();
    if name.is_empty() {
        return Value::Null;
    }
    let mut clean = json!({ "kind": kind, "name": name });
    if let Some(details) = obj
        .get("details")
        .and_then(Value::as_str)
        .map(|s| limited(&s.split_whitespace().collect::<Vec<_>>().join(" "), 120))
        .filter(|s| !s.is_empty())
    {
        clean["details"] = json!(details);
    }
    if let Some(started_at) = obj.get("startedAt").and_then(Value::as_u64).filter(|v| *v > 0) {
        clean["startedAt"] = json!(started_at);
    }
    clean
}

fn limited(text: &str, utf16_units: usize) -> String {
    let mut remaining = utf16_units;
    text.chars()
        .take_while(|character| {
            let width = character.len_utf16();
            if width > remaining {
                return false;
            }
            remaining -= width;
            true
        })
        .collect()
}

fn image(value: &Value) -> Option<Value> {
    let mime = value["mimeType"].as_str()?;
    if !matches!(
        mime,
        "image/webp" | "image/jpeg" | "image/png" | "image/gif"
    ) {
        return None;
    }
    let url = value["dataUrl"].as_str()?;
    let body = url.strip_prefix(&format!("data:{mime};base64,"))?;
    let size = body.len() * 3 / 4;
    if size == 0 || size > 8 * 1024 * 1024 {
        return None;
    }
    let dimension = |key| {
        value[key]
            .as_f64()
            .filter(|value| *value > 0.0)
            .map(|value| value.round() as u64)
            .unwrap_or(0)
    };
    Some(json!({
        "id":id(),"name":limited(value["name"].as_str().unwrap_or("imagem"), 120),
        "mimeType":mime,"size":size,"width":dimension("width"),"height":dimension("height"),
        "dataUrl":url
    }))
}
