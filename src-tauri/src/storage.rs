use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::Local;
use serde_json::{Map, Value, json};
use std::{
    collections::{HashSet, VecDeque},
    fs::{self, File, OpenOptions},
    io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};
use tempfile::NamedTempFile;
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

const DEFAULT_SETTINGS: &str = include_str!("../../src/shared/defaultSettings.json");
const HISTORY_BUDGET: u64 = 8 * 1024 * 1024;
const DAY_MS: i64 = 86_400_000;
const NOISE_LEVELS: [&str; 4] = ["off", "light", "medium", "max"];

pub struct Storage {
    root: PathBuf,
    defaults: Value,
    settings: Mutex<Value>,
    active: Mutex<Option<String>>,
}

impl Storage {
    pub fn new(root: PathBuf) -> Self {
        let defaults = serde_json::from_str(DEFAULT_SETTINGS).expect("valid default settings");
        let previous = read_json(&root.join("settings.json")).unwrap_or_default();
        let mut settings = merge_settings(&defaults, &previous);
        if previous["audio"]["noiseSuppressionLevel"].is_null()
            && let Some(enabled) = previous["audio"]["noiseSuppression"].as_bool()
        {
            settings["audio"]["noiseSuppressionLevel"] =
                json!(if enabled { "medium" } else { "off" });
        }
        sanitize_settings(&mut settings, &defaults);
        Self {
            root,
            defaults,
            settings: Mutex::new(settings),
            active: Mutex::new(None),
        }
    }

    pub fn settings(&self) -> Value {
        self.settings.lock().unwrap().clone()
    }

    pub fn update(&self, patch: &Value) -> io::Result<Value> {
        let mut current = self.settings.lock().unwrap();
        let mut next = merge_settings(&current, patch);
        if let Some(patch) = patch["audio"].as_object() {
            let input = string(&current["audio"]["inputDeviceId"]);
            let next_input = string(&next["audio"]["inputDeviceId"]).to_owned();
            let mut profiles = current["audio"]["microphoneProfiles"]
                .as_object()
                .cloned()
                .unwrap_or_default();
            if input != next_input {
                profiles.insert(input.to_owned(), profile(&current["audio"]));
                let restored = profiles.get(&next_input).unwrap_or(&self.defaults["audio"]);
                for key in ["inputVolume", "noiseSuppressionLevel"] {
                    if !patch.contains_key(key) {
                        next["audio"][key] = restored[key].clone();
                    }
                }
            }
            profiles.insert(next_input, profile(&next["audio"]));
            next["audio"]["microphoneProfiles"] = Value::Object(profiles);
        }
        sanitize_settings(&mut next, &self.defaults);
        self.replace_settings(&mut current, next)
    }

    pub fn reset(&self) -> io::Result<Value> {
        self.replace_settings(&mut self.settings.lock().unwrap(), self.defaults.clone())
    }

    fn replace_settings(&self, current: &mut Value, next: Value) -> io::Result<Value> {
        atomic_write(&self.root.join("settings.json"), |file| {
            serde_json::to_writer_pretty(file, &next).map_err(io::Error::other)
        })?;
        *current = next.clone();
        Ok(next)
    }

    pub fn network_data(&self, method: &str, payload: Value) -> Value {
        match method {
            "settings" => self.settings(),
            "open" => self
                .open(payload.as_str())
                .map_or(Value::Null, |id| json!(id)),
            "persist" => {
                if self.settings()["chat"]["saveHistory"].as_bool() == Some(true) {
                    self.append(&payload);
                }
                payload
            }
            "history" => self.recent(),
            "search" => self.search(&payload),
            "attachment" => self.attachment(string(&payload)),
            "userData" => json!(self.root),
            "closedInvite" => {
                let settings = self.settings();
                if let Some(recent) = settings["app"]["recentServers"].as_array() {
                    let recent: Vec<&Value> = recent
                        .iter()
                        .filter(|server| server["invite"] != payload)
                        .collect();
                    return self
                        .update(&json!({ "app": { "recentServers": recent } }))
                        .unwrap_or_default();
                }
                Value::Null
            }
            "close" => {
                *self.active.lock().unwrap() = None;
                Value::Null
            }
            "lastSession" => self
                .update(&json!({ "app": { "lastSession": payload } }))
                .unwrap_or_else(|error| {
                    eprintln!("Only: preferências: {error}");
                    Value::Null
                }),
            _ => Value::Null,
        }
    }

    fn conversations(&self) -> PathBuf {
        self.root.join("conversations")
    }

    fn open(&self, preferred: Option<&str>) -> io::Result<String> {
        let settings = self.settings();
        let id = preferred
            .filter(|id| safe_id(id) && self.conversations().join(id).is_dir())
            .map(str::to_owned)
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let dir = self.conversations().join(&id);
        let mut active = self.active.lock().unwrap();
        fs::create_dir_all(dir.join("attachments"))?;
        if read_json(&dir.join("meta.json")).is_none() {
            let date = Local::now();
            write_meta(
                &dir,
                &json!({
                    "id": id,
                    "name": format!("Conversa de {}", date.format("%d/%m, %H:%M")),
                    "createdAt": date.timestamp_millis(),
                    "updatedAt": date.timestamp_millis(),
                }),
            )?;
        }
        *active = Some(id.clone());
        self.prune_locked(&id, &settings, true);
        Ok(id)
    }

    pub fn list(&self) -> Value {
        let _active = self.active.lock().unwrap();
        let mut summaries = vec![];
        for (dir, mut meta) in self.metadata() {
            let count = lines(&dir).map(|lines| lines.count()).unwrap_or(0);
            if count == 0 {
                continue;
            }
            let bytes: u64 = fs::read_dir(dir.join("attachments"))
                .into_iter()
                .flatten()
                .flatten()
                .filter_map(|entry| entry.metadata().ok())
                .map(|meta| meta.len())
                .sum();
            meta["messageCount"] = json!(count);
            meta["attachmentBytes"] = json!(bytes);
            summaries.push(meta);
        }
        summaries.sort_by_key(|entry| std::cmp::Reverse(entry["updatedAt"].as_i64().unwrap_or(0)));
        json!(summaries)
    }

    pub fn remove(&self, id: &str, clear_only: bool) -> io::Result<()> {
        if !safe_id(id) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Conversa inválida.",
            ));
        }
        let mut active = self.active.lock().unwrap();
        let dir = self.conversations().join(id);
        if !dir.is_dir() {
            return Ok(());
        }
        if clear_only {
            File::create(dir.join("messages.jsonl"))?;
            let attachments = dir.join("attachments");
            if attachments.is_dir() {
                fs::remove_dir_all(&attachments)?;
            }
            fs::create_dir_all(attachments)?;
        } else {
            fs::remove_dir_all(dir)?;
            if active.as_deref() == Some(id) {
                *active = None;
            }
        }
        Ok(())
    }

    pub fn prune(&self) {
        let settings = self.settings();
        let active = self.active.lock().unwrap();
        if settings["chat"]["saveHistory"].as_bool() == Some(true)
            && let Some(id) = active.as_deref()
        {
            self.prune_locked(id, &settings, false);
        }
    }

    fn prune_locked(&self, id: &str, settings: &Value, remove_empty: bool) {
        let dir = self.conversations().join(id);
        let now = Local::now().timestamp_millis();
        let chat = &settings["chat"];
        if let Some(days) = chat["retentionDays"].as_i64().filter(|days| *days >= 0)
            && let Ok(source) = lines(&dir)
        {
            let cutoff = now.saturating_sub(days.saturating_mul(DAY_MS));
            let mut kept = HashSet::new();
            let path = dir.join("messages.jsonl");
            if atomic_write(&path, |file| {
                for message in source {
                    if days > 0 && message["ts"].as_i64().unwrap_or(0) >= cutoff {
                        serde_json::to_writer(&mut *file, &message).map_err(io::Error::other)?;
                        file.write_all(b"\n")?;
                        kept.extend(attachment_name(&message["attachment"]));
                    }
                }
                Ok(())
            })
            .is_ok()
            {
                for entry in fs::read_dir(dir.join("attachments"))
                    .into_iter()
                    .flatten()
                    .flatten()
                {
                    if !kept.contains(&entry.file_name().to_string_lossy().into_owned()) {
                        let _ = fs::remove_file(entry.path());
                    }
                }
            }
        }
        let cutoff = chat["conversationRetentionDays"]
            .as_i64()
            .filter(|days| *days >= 0)
            .map(|days| now.saturating_sub(days.saturating_mul(DAY_MS)));
        for (dir, meta) in self.metadata() {
            if meta["id"].as_str() == Some(id) {
                continue;
            }
            let empty = match fs::metadata(dir.join("messages.jsonl")) {
                Ok(meta) => meta.len() == 0,
                Err(error) => error.kind() == io::ErrorKind::NotFound,
            };
            if (remove_empty && empty)
                || cutoff.is_some_and(|cutoff| meta["updatedAt"].as_i64().unwrap_or(now) < cutoff)
            {
                let _ = fs::remove_dir_all(dir);
            }
        }
    }

    fn metadata(&self) -> impl Iterator<Item = (PathBuf, Value)> {
        fs::read_dir(self.conversations())
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name();
                let name = name.to_str()?;
                if !safe_id(name) || !entry.file_type().ok()?.is_dir() {
                    return None;
                }
                let path = entry.path();
                let meta = read_json(&path.join("meta.json"))?;
                (meta["id"].as_str() == Some(name)).then_some((path, meta))
            })
    }

    fn append(&self, message: &Value) {
        let active = self.active.lock().unwrap();
        let Some(id) = active.as_deref() else {
            return;
        };
        let dir = self.conversations().join(id);
        let mut stored = message.clone();
        if let Some(attachment) = stored.get_mut("attachment").and_then(Value::as_object_mut) {
            let data = attachment.remove("dataUrl");
            let name = attachment_name(&Value::Object(attachment.clone()));
            if let Some((name, bytes)) = name.zip(
                data.as_ref()
                    .and_then(Value::as_str)
                    .and_then(|value| value.split_once(','))
                    .and_then(|(_, value)| STANDARD.decode(value).ok()),
            ) {
                if fs::write(dir.join("attachments").join(name), &bytes).is_ok() {
                    attachment.insert("size".to_owned(), json!(bytes.len()));
                } else {
                    stored.as_object_mut().unwrap().remove("attachment");
                }
            }
        }
        let result = (|| -> io::Result<()> {
            let mut bytes = serde_json::to_vec(&stored).map_err(io::Error::other)?;
            bytes.push(b'\n');
            let mut log = OpenOptions::new()
                .create(true)
                .append(true)
                .open(dir.join("messages.jsonl"))?;
            log.write_all(&bytes)?;
            if let Some(mut meta) = read_json(&dir.join("meta.json")) {
                meta["updatedAt"] = json!(Local::now().timestamp_millis());
                write_meta(&dir, &meta)?;
            }
            Ok(())
        })();
        if let Err(error) = result {
            eprintln!("Only: histórico: {error}");
        }
    }

    fn recent(&self) -> Value {
        let limit = self.settings()["chat"]["historyOnJoin"]
            .as_u64()
            .unwrap_or(200)
            .min(1000) as usize;
        let active = self.active.lock().unwrap();
        let Some(id) = active.as_deref().filter(|_| limit > 0) else {
            return json!([]);
        };
        let dir = self.conversations().join(id);
        let mut budget = HISTORY_BUDGET;
        let mut messages = Vec::with_capacity(limit);
        newest(&dir, |mut message| {
            if let Some(size) = message["attachment"]["size"]
                .as_u64()
                .filter(|size| *size <= budget)
                && let Some(data) = read_attachment(&dir, &message["attachment"])
            {
                budget -= size;
                message["attachment"]["dataUrl"] = json!(data);
            }
            messages.push(message);
            messages.len() < limit
        });
        messages.reverse();
        json!(messages)
    }

    fn search(&self, payload: &Value) -> Value {
        let since = payload["since"].as_i64().unwrap_or(0);
        let query = &payload["query"];
        let term = normalize(string(&query["text"]).trim());
        let anchor = query["anchor"].as_str();
        let first_id = payload["firstId"].as_str();
        let active = self.active.lock().unwrap();
        let mut messages = VecDeque::new();
        let mut found = false;
        let mut after = 0;
        let mut reached_boundary = first_id.is_none();
        if let Some(id) = active.as_deref()
            && let Ok(lines) = lines(&self.conversations().join(id))
        {
            for message in lines {
                let timestamp = message["ts"].as_i64().unwrap_or(0);
                if timestamp < since {
                    continue;
                }
                if timestamp == since && !reached_boundary {
                    if message["id"].as_str() != first_id {
                        continue;
                    }
                    reached_boundary = true;
                }
                if let Some(anchor) = anchor {
                    let matched = message["id"].as_str() == Some(anchor);
                    if !found && messages.len() == 10 && !matched {
                        messages.pop_front();
                    }
                    messages.push_back(message);
                    if found {
                        after += 1;
                        if after == 10 {
                            break;
                        }
                    }
                    found |= matched;
                } else if !term.is_empty()
                    && ["text", "username"]
                        .iter()
                        .any(|key| normalize(string(&message[key])).contains(&term))
                {
                    if messages.len() == 60 {
                        messages.pop_front();
                    }
                    messages.push_back(message);
                }
            }
        }
        if anchor.is_some() && !found {
            messages.clear();
        }
        json!({ "messages": messages, "since": since })
    }

    fn attachment(&self, message_id: &str) -> Value {
        let active = self.active.lock().unwrap();
        let Some(id) = active.as_deref() else {
            return Value::Null;
        };
        let dir = self.conversations().join(id);
        let mut data = None;
        newest(&dir, |message| {
            if message["id"].as_str() == Some(message_id) {
                data = read_attachment(&dir, &message["attachment"]);
                return false;
            }
            true
        });
        json!(data)
    }
}

fn profile(audio: &Value) -> Value {
    json!({ "inputVolume": audio["inputVolume"], "noiseSuppressionLevel": audio["noiseSuppressionLevel"] })
}

fn merge_settings(current: &Value, patch: &Value) -> Value {
    let mut merged = current.clone();
    for (section, fields) in patch.as_object().into_iter().flatten() {
        if let Some(target) = merged.get_mut(section).and_then(Value::as_object_mut)
            && let Some(fields) = fields.as_object()
        {
            for (key, value) in fields {
                if section == "peers" || target.contains_key(key) {
                    target.insert(key.clone(), value.clone());
                }
            }
        }
    }
    merged
}

fn sanitize_settings(settings: &mut Value, defaults: &Value) {
    let audio = &mut settings["audio"];
    if !NOISE_LEVELS.contains(&string(&audio["noiseSuppressionLevel"])) {
        audio["noiseSuppressionLevel"] = defaults["audio"]["noiseSuppressionLevel"].clone();
    }
    let profiles: Map<String, Value> = audio["microphoneProfiles"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(id, profile)| {
            let level = string(&profile["noiseSuppressionLevel"]);
            let volume = profile["inputVolume"].as_f64()?.clamp(0.0, 200.0);
            NOISE_LEVELS.contains(&level).then(|| {
                (
                    id.clone(),
                    json!({ "inputVolume": volume, "noiseSuppressionLevel": level }),
                )
            })
        })
        .collect();
    audio["microphoneProfiles"] = Value::Object(profiles);
    let app = &mut settings["app"];
    if !app["performanceMode"].is_boolean() {
        app["performanceMode"] = defaults["app"]["performanceMode"].clone();
    }
    if !matches!(app["clipBufferSeconds"].as_u64(), Some(30 | 60)) {
        app["clipBufferSeconds"] = json!(0);
    }
    if app["lastSession"]["role"] == "host"
        && let Some(session) = app["lastSession"].as_object_mut()
    {
        session.remove("token");
        session.remove("relayHostKey");
    }
    let servers: Vec<Value> = settings["network"]["iceServers"].as_array().into_iter().flatten()
        .filter_map(|server| {
            let url = server["url"].as_str()?.trim();
            let (scheme, target) = url.split_once(':')?;
            (["stun", "stuns", "turn", "turns"].contains(&scheme.to_ascii_lowercase().as_str()) &&
                !target.is_empty() && !target.chars().any(char::is_whitespace))
                .then(|| json!({ "url": url, "username": string(&server["username"]), "credential": string(&server["credential"]) }))
        }).take(8).collect();
    settings["network"]["iceServers"] = json!(servers);
    sanitize_profile_settings(&mut settings["profile"], &defaults["profile"]);
}

const PRESENCE_STATUSES: [&str; 4] = ["online", "away", "busy", "invisible"];
const ACCENT_PRESETS: [&str; 8] = [
    "indigo", "violet", "cyan", "emerald", "rose", "amber", "crimson", "slate",
];
const AVATAR_PRESETS: [&str; 8] = [
    "preset:aurora",
    "preset:nebula",
    "preset:forest",
    "preset:sunset",
    "preset:midnight",
    "preset:volt",
    "preset:sakura",
    "preset:crimson",
];

fn sanitize_profile_settings(profile: &mut Value, defaults: &Value) {
    let avatar = string(&profile["avatar"]);
    let valid_avatar = avatar.is_empty()
        || AVATAR_PRESETS.contains(&avatar)
        || (avatar.len() <= 220_000
            && (avatar.starts_with("data:image/webp;base64,")
                || avatar.starts_with("data:image/png;base64,")
                || avatar.starts_with("data:image/jpeg;base64,")));
    if !valid_avatar {
        profile["avatar"] = defaults["avatar"].clone();
    }
    let bio: String = string(&profile["bio"])
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .chars()
        .take(190)
        .collect();
    profile["bio"] = json!(bio);
    let custom_status: String = string(&profile["customStatus"])
        .replace(['\r', '\n', '\t'], " ")
        .chars()
        .take(60)
        .collect();
    profile["customStatus"] = json!(custom_status);
    let pronouns: String = string(&profile["pronouns"])
        .replace(['\r', '\n', '\t'], " ")
        .chars()
        .take(24)
        .collect();
    profile["pronouns"] = json!(pronouns);
    if !PRESENCE_STATUSES.contains(&string(&profile["status"])) {
        profile["status"] = defaults["status"].clone();
    }
    let accent = string(&profile["accentColor"]);
    let valid_hex = accent.len() == 7
        && accent.starts_with('#')
        && accent[1..].bytes().all(|byte| byte.is_ascii_hexdigit());
    if !ACCENT_PRESETS.contains(&accent) && !valid_hex {
        profile["accentColor"] = defaults["accentColor"].clone();
    }
    if !profile["shareActivity"].is_boolean() {
        profile["shareActivity"] = defaults["shareActivity"].clone();
    }
    if !profile["shareMusic"].is_boolean() {
        profile["shareMusic"] = defaults["shareMusic"].clone();
    }
}

pub fn string(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 100
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn attachment_name(attachment: &Value) -> Option<String> {
    let id = attachment["id"].as_str().filter(|value| safe_id(value))?;
    let extension = string(&attachment["mimeType"])
        .split_once('/')
        .map(|(_, suffix)| {
            suffix
                .chars()
                .filter(char::is_ascii_alphanumeric)
                .collect::<String>()
        })
        .filter(|suffix| !suffix.is_empty())
        .unwrap_or_else(|| "bin".to_owned());
    Some(format!("{id}.{extension}"))
}

fn read_attachment(dir: &Path, attachment: &Value) -> Option<String> {
    let file = dir.join("attachments").join(attachment_name(attachment)?);
    if fs::metadata(&file).ok()?.len() > HISTORY_BUDGET {
        return None;
    }
    let data = fs::read(file).ok()?;
    Some(format!(
        "data:{};base64,{}",
        string(&attachment["mimeType"]),
        STANDARD.encode(data)
    ))
}

fn normalize(value: &str) -> String {
    value
        .nfd()
        .filter(|ch| !matches!(ch, '\u{0300}'..='\u{036f}'))
        .flat_map(char::to_lowercase)
        .collect()
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_reader(BufReader::new(File::open(path).ok()?)).ok()
}

fn write_meta(dir: &Path, meta: &Value) -> io::Result<()> {
    atomic_write(&dir.join("meta.json"), |file| {
        serde_json::to_writer_pretty(file, meta).map_err(io::Error::other)
    })
}

fn atomic_write(path: &Path, write: impl FnOnce(&mut File) -> io::Result<()>) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Diretório inválido"))?;
    fs::create_dir_all(parent)?;
    let mut temp = NamedTempFile::new_in(parent)?;
    write(temp.as_file_mut())?;
    temp.as_file_mut().sync_all()?;
    temp.persist(path).map_err(|error| error.error)?;
    Ok(())
}

fn lines(dir: &Path) -> io::Result<impl Iterator<Item = Value>> {
    let file = File::open(dir.join("messages.jsonl"))?;
    Ok(BufReader::new(file)
        .lines()
        .map_while(Result::ok)
        .filter_map(|line| parse_message(line.as_bytes())))
}

fn parse_message(line: &[u8]) -> Option<Value> {
    let parsed: Value = serde_json::from_slice(line).ok()?;
    parsed.get("id")?.as_str()?;
    Some(parsed)
}

fn newest(dir: &Path, mut visit: impl FnMut(Value) -> bool) {
    const CHUNK: usize = 64 * 1024;
    let Ok(mut file) = File::open(dir.join("messages.jsonl")) else {
        return;
    };
    let Ok(mut position) = file.metadata().map(|meta| meta.len()) else {
        return;
    };
    let mut tail = Vec::new();
    let mut buffer = vec![0; CHUNK];
    while position > 0 {
        let size = position.min(CHUNK as u64) as usize;
        position -= size as u64;
        if file
            .seek(SeekFrom::Start(position))
            .and_then(|_| file.read_exact(&mut buffer[..size]))
            .is_err()
        {
            return;
        }
        let mut pieces = buffer[..size].rsplit(|byte| *byte == b'\n').peekable();
        if let Some(last) = pieces.next() {
            let mut line = last.to_vec();
            line.extend_from_slice(&tail);
            tail = line;
        }
        if pieces.peek().is_none() {
            continue;
        }
        if let Some(message) = parse_message(&tail)
            && !visit(message)
        {
            return;
        }
        while let Some(piece) = pieces.next() {
            if pieces.peek().is_none() {
                tail = piece.to_vec();
                break;
            }
            if let Some(message) = parse_message(piece)
                && !visit(message)
            {
                return;
            }
        }
    }
    if let Some(message) = parse_message(&tail) {
        visit(message);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrates_electron_settings_and_keeps_microphone_profiles() {
        let profile = tempfile::tempdir().unwrap();
        fs::write(profile.path().join("settings.json"), json!({
            "audio": { "inputDeviceId": "legacy", "inputVolume": 80, "noiseSuppression": false },
            "app": { "username": "Ana", "lastSession": { "role": "host", "token": "expired", "port": 51820 } },
        }).to_string()).unwrap();
        let store = Storage::new(profile.path().to_owned());
        let settings = store.settings();
        assert_eq!(settings["audio"]["noiseSuppressionLevel"], "off");
        assert_eq!(settings["app"]["lastSession"]["port"], 51820);
        assert!(settings["app"]["lastSession"].get("token").is_none());
        store
            .update(&json!({ "audio": { "inputDeviceId": "new", "inputVolume": 45 } }))
            .unwrap();
        let restored = store
            .update(&json!({ "audio": { "inputDeviceId": "legacy" } }))
            .unwrap();
        assert_eq!(restored["audio"]["inputVolume"], 80.0);
        assert_eq!(restored["audio"]["noiseSuppressionLevel"], "off");
    }

    #[test]
    fn reopens_legacy_conversation_and_pages_messages_with_attachments() {
        let profile = tempfile::tempdir().unwrap();
        let id = "legacy-room";
        let dir = profile.path().join("conversations").join(id);
        let attachments = dir.join("attachments");
        fs::create_dir_all(&attachments).unwrap();
        let now = Local::now().timestamp_millis();
        write_meta(
            &dir,
            &json!({ "id": id, "name": "Histórico", "updatedAt": now, "createdAt": now }),
        )
        .unwrap();
        fs::write(attachments.join("photo.webp"), b"sample image").unwrap();
        let line = json!({
            "id": "first", "username": "Lúcia", "text": format!("{} tela", "à".repeat(40000)), "ts": now,
            "attachment": { "id": "photo", "mimeType": "image/webp", "size": 12 }
        });
        fs::write(dir.join("messages.jsonl"), format!("{line}\n{{partial\n")).unwrap();
        let store = Storage::new(profile.path().to_owned());
        assert_eq!(store.open(Some(id)).unwrap(), id);
        assert_eq!(store.list()[0]["messageCount"], 1);
        assert_eq!(store.recent()[0]["id"], "first");
        assert_eq!(
            store.attachment("first"),
            "data:image/webp;base64,c2FtcGxlIGltYWdl"
        );
        assert_eq!(
            store.search(&json!({ "query": { "text": "lucia" }, "since": now }))["messages"][0]["id"],
            "first"
        );
        assert!(store.remove("..", false).is_err());
        store.remove(id, true).unwrap();
        assert_eq!(store.recent(), json!([]));
    }
}
