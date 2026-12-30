use serde_json::{Value, json};
use std::{
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DetectedActivity {
    pub kind: &'static str,
    pub name: String,
    pub details: Option<String>,
    pub started_at: u64,
}

impl DetectedActivity {
    pub fn to_json(&self) -> Value {
        let mut obj = json!({
            "kind": self.kind,
            "name": self.name,
            "startedAt": self.started_at,
        });
        if let Some(details) = &self.details {
            obj["details"] = json!(details);
        }
        obj
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LocalActivitySnapshot {
    pub primary: Option<DetectedActivity>,
    pub music: Option<DetectedActivity>,
}

impl LocalActivitySnapshot {
    pub fn to_json(&self) -> Value {
        json!({
            "primary": self.primary.as_ref().map(DetectedActivity::to_json),
            "music": self.music.as_ref().map(DetectedActivity::to_json),
        })
    }
}

#[derive(Default)]
struct TrackerState {
    last: LocalActivitySnapshot,
}

#[derive(Default)]
pub struct ActivityTracker {
    state: Mutex<TrackerState>,
}

impl ActivityTracker {
    pub fn poll(&self, include_activity: bool, include_music: bool) -> (LocalActivitySnapshot, bool) {
        let raw = if include_activity || include_music {
            let apps = collect_running_apps();
            detect_from_apps(&apps, now_ms(), include_activity, include_music)
        } else {
            LocalActivitySnapshot::default()
        };

        let mut state = self.state.lock().unwrap();
        let next = LocalActivitySnapshot {
            primary: carry_timestamp(raw.primary, state.last.primary.as_ref()),
            music: carry_timestamp(raw.music, state.last.music.as_ref()),
        };
        let changed = next != state.last;
        if changed {
            state.last = next.clone();
        }
        (next, changed)
    }
}

fn carry_timestamp(
    next: Option<DetectedActivity>,
    prev: Option<&DetectedActivity>,
) -> Option<DetectedActivity> {
    let mut next = next?;
    if let Some(prev) = prev {
        let same_identity = prev.kind == next.kind && prev.name == next.name;
        let same_track = prev.kind != "listening" || prev.details == next.details;
        if same_identity && same_track {
            next.started_at = prev.started_at;
        }
    }
    Some(next)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

struct ExactRule {
    exe: &'static str,
    name: &'static str,
    kind: &'static str,
}

// Priority-ordered exact executable matches for popular games.
const GAME_RULES: &[ExactRule] = &[
    // Roblox & Minecraft
    ExactRule { exe: "robloxplayerbeta.exe", name: "Roblox", kind: "playing" },
    ExactRule { exe: "minecraft.windows.exe", name: "Minecraft", kind: "playing" },
    // Riot Games
    ExactRule { exe: "valorant-win64-shipping.exe", name: "VALORANT", kind: "playing" },
    ExactRule { exe: "league of legends.exe", name: "League of Legends", kind: "playing" },
    ExactRule { exe: "leagueclientux.exe", name: "League of Legends", kind: "playing" },
    // Valve / FPS
    ExactRule { exe: "cs2.exe", name: "Counter-Strike 2", kind: "playing" },
    ExactRule { exe: "csgo.exe", name: "CS:GO", kind: "playing" },
    ExactRule { exe: "dota2.exe", name: "Dota 2", kind: "playing" },
    ExactRule { exe: "tf_win64.exe", name: "Team Fortress 2", kind: "playing" },
    ExactRule { exe: "left4dead2.exe", name: "Left 4 Dead 2", kind: "playing" },
    ExactRule { exe: "gmod.exe", name: "Garry's Mod", kind: "playing" },
    ExactRule { exe: "project8.exe", name: "Deadlock", kind: "playing" },
    // Battle Royale / Shooters
    ExactRule { exe: "fortniteclient-win64-shipping.exe", name: "Fortnite", kind: "playing" },
    ExactRule { exe: "r5apex.exe", name: "Apex Legends", kind: "playing" },
    ExactRule { exe: "r5apex_dx12.exe", name: "Apex Legends", kind: "playing" },
    ExactRule { exe: "overwatch.exe", name: "Overwatch 2", kind: "playing" },
    ExactRule { exe: "cod.exe", name: "Call of Duty", kind: "playing" },
    ExactRule { exe: "modernwarfare.exe", name: "Call of Duty: Modern Warfare", kind: "playing" },
    ExactRule { exe: "blackopscoldwar.exe", name: "Call of Duty: Black Ops Cold War", kind: "playing" },
    ExactRule { exe: "tslgame.exe", name: "PUBG: BATTLEGROUNDS", kind: "playing" },
    ExactRule { exe: "rainbowsix.exe", name: "Rainbow Six Siege", kind: "playing" },
    ExactRule { exe: "rainbowsix_vulkan.exe", name: "Rainbow Six Siege", kind: "playing" },
    ExactRule { exe: "rainbowsix_be.exe", name: "Rainbow Six Siege", kind: "playing" },
    ExactRule { exe: "marvel-win64-shipping.exe", name: "Marvel Rivals", kind: "playing" },
    ExactRule { exe: "helldivers2.exe", name: "HELLDIVERS 2", kind: "playing" },
    ExactRule { exe: "escapefromtarkov.exe", name: "Escape from Tarkov", kind: "playing" },
    ExactRule { exe: "discovery.exe", name: "THE FINALS", kind: "playing" },
    ExactRule { exe: "destiny2.exe", name: "Destiny 2", kind: "playing" },
    ExactRule { exe: "warframe.x64.exe", name: "Warframe", kind: "playing" },
    ExactRule { exe: "bf2042.exe", name: "Battlefield 2042", kind: "playing" },
    ExactRule { exe: "bfv.exe", name: "Battlefield V", kind: "playing" },
    ExactRule { exe: "bf1.exe", name: "Battlefield 1", kind: "playing" },
    ExactRule { exe: "deltaforceclient-win64-shipping.exe", name: "Delta Force", kind: "playing" },
    ExactRule { exe: "readyornot-win64-shipping.exe", name: "Ready or Not", kind: "playing" },
    ExactRule { exe: "huntgame.exe", name: "Hunt: Showdown", kind: "playing" },
    ExactRule { exe: "doometernalx64vk.exe", name: "DOOM Eternal", kind: "playing" },
    ExactRule { exe: "haloinfinite.exe", name: "Halo Infinite", kind: "playing" },
    // Rockstar / Open World
    ExactRule { exe: "gta5.exe", name: "Grand Theft Auto V", kind: "playing" },
    ExactRule { exe: "gta5_enhanced.exe", name: "Grand Theft Auto V", kind: "playing" },
    ExactRule { exe: "gta_sa.exe", name: "GTA: San Andreas", kind: "playing" },
    ExactRule { exe: "proxy_sa.exe", name: "MTA: San Andreas", kind: "playing" },
    ExactRule { exe: "multi theft auto.exe", name: "MTA: San Andreas", kind: "playing" },
    ExactRule { exe: "rdr2.exe", name: "Red Dead Redemption 2", kind: "playing" },
    ExactRule { exe: "cyberpunk2077.exe", name: "Cyberpunk 2077", kind: "playing" },
    // RPG / Action / MMO
    ExactRule { exe: "eldenring.exe", name: "ELDEN RING", kind: "playing" },
    ExactRule { exe: "bg3.exe", name: "Baldur's Gate 3", kind: "playing" },
    ExactRule { exe: "bg3_dx11.exe", name: "Baldur's Gate 3", kind: "playing" },
    ExactRule { exe: "witcher3.exe", name: "The Witcher 3", kind: "playing" },
    ExactRule { exe: "genshinimpact.exe", name: "Genshin Impact", kind: "playing" },
    ExactRule { exe: "yuanshen.exe", name: "Genshin Impact", kind: "playing" },
    ExactRule { exe: "starrail.exe", name: "Honkai: Star Rail", kind: "playing" },
    ExactRule { exe: "zenlesszonezero.exe", name: "Zenless Zone Zero", kind: "playing" },
    ExactRule { exe: "wow.exe", name: "World of Warcraft", kind: "playing" },
    ExactRule { exe: "wowclassic.exe", name: "World of Warcraft Classic", kind: "playing" },
    ExactRule { exe: "diablo iv.exe", name: "Diablo IV", kind: "playing" },
    ExactRule { exe: "pathofexile.exe", name: "Path of Exile", kind: "playing" },
    ExactRule { exe: "pathofexilesteam.exe", name: "Path of Exile", kind: "playing" },
    ExactRule { exe: "pathofexile_x64.exe", name: "Path of Exile", kind: "playing" },
    ExactRule { exe: "pathofexile_x64steam.exe", name: "Path of Exile", kind: "playing" },
    ExactRule { exe: "ffxiv_dx11.exe", name: "Final Fantasy XIV", kind: "playing" },
    ExactRule { exe: "blackdesert64.exe", name: "Black Desert", kind: "playing" },
    ExactRule { exe: "albion-online.exe", name: "Albion Online", kind: "playing" },
    ExactRule { exe: "runelite.exe", name: "Old School RuneScape", kind: "playing" },
    ExactRule { exe: "rs2client.exe", name: "RuneScape", kind: "playing" },
    ExactRule { exe: "monsterhunterworld.exe", name: "Monster Hunter: World", kind: "playing" },
    ExactRule { exe: "monsterhunterrise.exe", name: "Monster Hunter Rise", kind: "playing" },
    ExactRule { exe: "monsterhunterwilds.exe", name: "Monster Hunter Wilds", kind: "playing" },
    ExactRule { exe: "b1-win64-shipping.exe", name: "Black Myth: Wukong", kind: "playing" },
    ExactRule { exe: "gow.exe", name: "God of War", kind: "playing" },
    ExactRule { exe: "gowr.exe", name: "God of War Ragnarök", kind: "playing" },
    ExactRule { exe: "spider-man.exe", name: "Marvel's Spider-Man", kind: "playing" },
    ExactRule { exe: "spider-man2.exe", name: "Marvel's Spider-Man 2", kind: "playing" },
    ExactRule { exe: "re4.exe", name: "Resident Evil 4", kind: "playing" },
    ExactRule { exe: "re8.exe", name: "Resident Evil Village", kind: "playing" },
    ExactRule { exe: "hogwartslegacy.exe", name: "Hogwarts Legacy", kind: "playing" },
    ExactRule { exe: "skyrimse.exe", name: "Skyrim", kind: "playing" },
    ExactRule { exe: "fallout4.exe", name: "Fallout 4", kind: "playing" },
    ExactRule { exe: "sekiro.exe", name: "Sekiro", kind: "playing" },
    ExactRule { exe: "darksoulsiii.exe", name: "Dark Souls III", kind: "playing" },
    ExactRule { exe: "ghostoftsushima.exe", name: "Ghost of Tsushima", kind: "playing" },
    ExactRule { exe: "p5r.exe", name: "Persona 5 Royal", kind: "playing" },
    // Survival / Co-op / Party / Indie
    ExactRule { exe: "rustclient.exe", name: "Rust", kind: "playing" },
    ExactRule { exe: "dayz_x64.exe", name: "DayZ", kind: "playing" },
    ExactRule { exe: "palworld-win64-shipping.exe", name: "Palworld", kind: "playing" },
    ExactRule { exe: "valheim.exe", name: "Valheim", kind: "playing" },
    ExactRule { exe: "shootergame.exe", name: "ARK: Survival Evolved", kind: "playing" },
    ExactRule { exe: "arkascended.exe", name: "ARK: Survival Ascended", kind: "playing" },
    ExactRule { exe: "deadbydaylight-win64-shipping.exe", name: "Dead by Daylight", kind: "playing" },
    ExactRule { exe: "phasmophobia.exe", name: "Phasmophobia", kind: "playing" },
    ExactRule { exe: "lethal company.exe", name: "Lethal Company", kind: "playing" },
    ExactRule { exe: "repo.exe", name: "R.E.P.O.", kind: "playing" },
    ExactRule { exe: "content warning.exe", name: "Content Warning", kind: "playing" },
    ExactRule { exe: "among us.exe", name: "Among Us", kind: "playing" },
    ExactRule { exe: "fallguys_client_game.exe", name: "Fall Guys", kind: "playing" },
    ExactRule { exe: "stumble guys.exe", name: "Stumble Guys", kind: "playing" },
    ExactRule { exe: "terraria.exe", name: "Terraria", kind: "playing" },
    ExactRule { exe: "stardew valley.exe", name: "Stardew Valley", kind: "playing" },
    ExactRule { exe: "hollow_knight.exe", name: "Hollow Knight", kind: "playing" },
    ExactRule { exe: "hollow knight silksong.exe", name: "Hollow Knight: Silksong", kind: "playing" },
    ExactRule { exe: "celeste.exe", name: "Celeste", kind: "playing" },
    ExactRule { exe: "hades.exe", name: "Hades", kind: "playing" },
    ExactRule { exe: "hades2.exe", name: "Hades II", kind: "playing" },
    ExactRule { exe: "balatro.exe", name: "Balatro", kind: "playing" },
    ExactRule { exe: "undertale.exe", name: "UNDERTALE", kind: "playing" },
    ExactRule { exe: "deltarune.exe", name: "DELTARUNE", kind: "playing" },
    ExactRule { exe: "cuphead.exe", name: "Cuphead", kind: "playing" },
    ExactRule { exe: "osu!.exe", name: "osu!", kind: "playing" },
    ExactRule { exe: "geometrydash.exe", name: "Geometry Dash", kind: "playing" },
    ExactRule { exe: "brawlhalla.exe", name: "Brawlhalla", kind: "playing" },
    ExactRule { exe: "vrchat.exe", name: "VRChat", kind: "playing" },
    ExactRule { exe: "sotgame.exe", name: "Sea of Thieves", kind: "playing" },
    ExactRule { exe: "subnautica.exe", name: "Subnautica", kind: "playing" },
    ExactRule { exe: "nms.exe", name: "No Man's Sky", kind: "playing" },
    ExactRule { exe: "sonsoftheforest.exe", name: "Sons of the Forest", kind: "playing" },
    ExactRule { exe: "projectzomboid64.exe", name: "Project Zomboid", kind: "playing" },
    ExactRule { exe: "dontstarve_steam_x64.exe", name: "Don't Starve Together", kind: "playing" },
    ExactRule { exe: "schedule i.exe", name: "Schedule I", kind: "playing" },
    ExactRule { exe: "liar's bar.exe", name: "Liar's Bar", kind: "playing" },
    ExactRule { exe: "payday2_win32_release.exe", name: "PAYDAY 2", kind: "playing" },
    ExactRule { exe: "payday3client-win64-shipping.exe", name: "PAYDAY 3", kind: "playing" },
    ExactRule { exe: "risk of rain 2.exe", name: "Risk of Rain 2", kind: "playing" },
    ExactRule { exe: "fsd-win64-shipping.exe", name: "Deep Rock Galactic", kind: "playing" },
    ExactRule { exe: "factorio.exe", name: "Factorio", kind: "playing" },
    ExactRule { exe: "factorygamesteam-win64-shipping.exe", name: "Satisfactory", kind: "playing" },
    ExactRule { exe: "factorygameegs-win64-shipping.exe", name: "Satisfactory", kind: "playing" },
    ExactRule { exe: "rimworldwin64.exe", name: "RimWorld", kind: "playing" },
    ExactRule { exe: "vampiresurvivors.exe", name: "Vampire Survivors", kind: "playing" },
    ExactRule { exe: "brotato.exe", name: "Brotato", kind: "playing" },
    ExactRule { exe: "isaac-ng.exe", name: "The Binding of Isaac", kind: "playing" },
    // Sports / Racing / Fighting / Sim
    ExactRule { exe: "rocketleague.exe", name: "Rocket League", kind: "playing" },
    ExactRule { exe: "fc26.exe", name: "EA SPORTS FC 26", kind: "playing" },
    ExactRule { exe: "fc25.exe", name: "EA SPORTS FC 25", kind: "playing" },
    ExactRule { exe: "fc24.exe", name: "EA SPORTS FC 24", kind: "playing" },
    ExactRule { exe: "fifa23.exe", name: "FIFA 23", kind: "playing" },
    ExactRule { exe: "efootball.exe", name: "eFootball", kind: "playing" },
    ExactRule { exe: "forzahorizon5.exe", name: "Forza Horizon 5", kind: "playing" },
    ExactRule { exe: "forzahorizon4.exe", name: "Forza Horizon 4", kind: "playing" },
    ExactRule { exe: "acs.exe", name: "Assetto Corsa", kind: "playing" },
    ExactRule { exe: "ac2-win64-shipping.exe", name: "Assetto Corsa Competizione", kind: "playing" },
    ExactRule { exe: "eurotrucks2.exe", name: "Euro Truck Simulator 2", kind: "playing" },
    ExactRule { exe: "amtrucks.exe", name: "American Truck Simulator", kind: "playing" },
    ExactRule { exe: "beamng.drive.x64.exe", name: "BeamNG.drive", kind: "playing" },
    ExactRule { exe: "streetfighter6.exe", name: "Street Fighter 6", kind: "playing" },
    ExactRule { exe: "polaris-win64-shipping.exe", name: "TEKKEN 8", kind: "playing" },
    ExactRule { exe: "mk12.exe", name: "Mortal Kombat 1", kind: "playing" },
    ExactRule { exe: "sparkingzero-win64-shipping.exe", name: "Dragon Ball: Sparking! ZERO", kind: "playing" },
    ExactRule { exe: "ts4_x64.exe", name: "The Sims 4", kind: "playing" },
    ExactRule { exe: "cities.exe", name: "Cities: Skylines", kind: "playing" },
    ExactRule { exe: "cities2.exe", name: "Cities: Skylines II", kind: "playing" },
    ExactRule { exe: "civilizationvi.exe", name: "Civilization VI", kind: "playing" },
    ExactRule { exe: "civilizationvi_dx12.exe", name: "Civilization VI", kind: "playing" },
    ExactRule { exe: "flightsimulator.exe", name: "Microsoft Flight Simulator", kind: "playing" },
];

const CREATIVE_RULES: &[ExactRule] = &[
    ExactRule { exe: "robloxstudiobeta.exe", name: "Roblox Studio", kind: "creating" },
    ExactRule { exe: "blender.exe", name: "Blender", kind: "creating" },
    ExactRule { exe: "obs64.exe", name: "OBS Studio", kind: "creating" },
    ExactRule { exe: "code.exe", name: "Visual Studio Code", kind: "creating" },
    ExactRule { exe: "code - insiders.exe", name: "VS Code Insiders", kind: "creating" },
    ExactRule { exe: "cursor.exe", name: "Cursor", kind: "creating" },
    ExactRule { exe: "devenv.exe", name: "Visual Studio", kind: "creating" },
    ExactRule { exe: "idea64.exe", name: "IntelliJ IDEA", kind: "creating" },
    ExactRule { exe: "pycharm64.exe", name: "PyCharm", kind: "creating" },
    ExactRule { exe: "webstorm64.exe", name: "WebStorm", kind: "creating" },
    ExactRule { exe: "photoshop.exe", name: "Adobe Photoshop", kind: "creating" },
    ExactRule { exe: "adobe premiere pro.exe", name: "Premiere Pro", kind: "creating" },
    ExactRule { exe: "afterfx.exe", name: "After Effects", kind: "creating" },
    ExactRule { exe: "resolve.exe", name: "DaVinci Resolve", kind: "creating" },
    ExactRule { exe: "figma.exe", name: "Figma", kind: "creating" },
    ExactRule { exe: "fl64.exe", name: "FL Studio", kind: "creating" },
    ExactRule { exe: "unity.exe", name: "Unity", kind: "creating" },
    ExactRule { exe: "unrealeditor.exe", name: "Unreal Engine", kind: "creating" },
    ExactRule { exe: "aseprite.exe", name: "Aseprite", kind: "creating" },
    ExactRule { exe: "stremio.exe", name: "Stremio", kind: "watching" },
];

pub fn detect_from_apps(
    apps: &[(String, Vec<String>)],
    now: u64,
    include_activity: bool,
    include_music: bool,
) -> LocalActivitySnapshot {
    let music = if include_music {
        detect_music(apps, now)
    } else {
        None
    };

    if !include_activity {
        return LocalActivitySnapshot {
            primary: music,
            music: None,
        };
    }

    let game = detect_game(apps, now);
    if let Some(game) = game {
        return LocalActivitySnapshot {
            primary: Some(game),
            music,
        };
    }

    if let Some(media_watch) = detect_media_player(apps, now) {
        return LocalActivitySnapshot {
            primary: Some(media_watch),
            music,
        };
    }

    if let Some(music_activity) = music {
        return LocalActivitySnapshot {
            primary: Some(music_activity),
            music: None,
        };
    }

    let creative = detect_creative(apps, now);
    LocalActivitySnapshot {
        primary: creative,
        music: None,
    }
}

fn detect_game(apps: &[(String, Vec<String>)], now: u64) -> Option<DetectedActivity> {
    // 1. Exact curated game executable matches
    for rule in GAME_RULES {
        if apps.iter().any(|(exe, _)| exe == rule.exe) {
            return Some(DetectedActivity {
                kind: rule.kind,
                name: rule.name.to_owned(),
                details: None,
                started_at: now,
            });
        }
    }

    // 2. Dynamic/prefix & title-based famous games
    for (exe, titles) in apps {
        if exe.starts_with("fivem") && exe.ends_with(".exe") {
            return Some(DetectedActivity {
                kind: "playing",
                name: "FiveM".to_owned(),
                details: None,
                started_at: now,
            });
        }
        if exe.starts_with("redm") && exe.ends_with(".exe") {
            return Some(DetectedActivity {
                kind: "playing",
                name: "RedM".to_owned(),
                details: None,
                started_at: now,
            });
        }
        if exe == "javaw.exe" || exe == "java.exe" {
            for title in titles {
                let lower = title.to_ascii_lowercase();
                if lower.contains("minecraft")
                    || lower.contains("lunar client")
                    || lower.contains("badlion")
                    || lower.contains("feather client")
                {
                    return Some(DetectedActivity {
                        kind: "playing",
                        name: "Minecraft".to_owned(),
                        details: None,
                        started_at: now,
                    });
                }
            }
        }
        if exe == "windows10universal.exe" {
            if titles
                .iter()
                .any(|title| title.to_ascii_lowercase().contains("roblox"))
            {
                return Some(DetectedActivity {
                    kind: "playing",
                    name: "Roblox".to_owned(),
                    details: None,
                    started_at: now,
                });
            }
        }
        if exe == "client-win64-shipping.exe" {
            if titles
                .iter()
                .any(|title| title.to_ascii_lowercase().contains("wuthering waves"))
            {
                return Some(DetectedActivity {
                    kind: "playing",
                    name: "Wuthering Waves".to_owned(),
                    details: None,
                    started_at: now,
                });
            }
        }
        if exe == "client.exe" {
            if titles
                .iter()
                .any(|title| title.to_ascii_lowercase().contains("tibia"))
            {
                return Some(DetectedActivity {
                    kind: "playing",
                    name: "Tibia".to_owned(),
                    details: None,
                    started_at: now,
                });
            }
        }
        if exe == "hd-player.exe" || exe == "dnplayer.exe" {
            if titles
                .iter()
                .any(|title| title.to_ascii_lowercase().contains("free fire"))
            {
                return Some(DetectedActivity {
                    kind: "playing",
                    name: "Free Fire".to_owned(),
                    details: None,
                    started_at: now,
                });
            }
        }
    }

    None
}

fn detect_music(apps: &[(String, Vec<String>)], now: u64) -> Option<DetectedActivity> {
    // Spotify: window title is "Artist - Track" while playing, and "Spotify" / "Spotify Free" / "Spotify Premium" when paused.
    if let Some((_, titles)) = apps.iter().find(|(exe, _)| exe == "spotify.exe") {
        if let Some(track) = titles.iter().find_map(|title| clean_spotify_title(title)) {
            return Some(DetectedActivity {
                kind: "listening",
                name: "Spotify".to_owned(),
                details: Some(track),
                started_at: now,
            });
        }
    }

    // YouTube Music Desktop
    for (exe, titles) in apps {
        if exe == "youtube music.exe" || exe == "youtube music desktop app.exe" {
            let track = titles.iter().find_map(|title| {
                let trimmed = title.trim();
                let lower = trimmed.to_ascii_lowercase();
                if trimmed.is_empty()
                    || lower == "youtube music"
                    || is_noise_window_title(&lower)
                {
                    return None;
                }
                let cleaned = trimmed
                    .strip_suffix(" - YouTube Music")
                    .unwrap_or(trimmed)
                    .trim();
                (!cleaned.is_empty()).then(|| truncate_chars(cleaned, 120))
            });
            return Some(DetectedActivity {
                kind: "listening",
                name: "YouTube Music".to_owned(),
                details: track,
                started_at: now,
            });
        }
        if exe == "tidal.exe" {
            let track = titles.iter().find_map(|title| {
                let trimmed = title.trim();
                let lower = trimmed.to_ascii_lowercase();
                if trimmed.is_empty() || lower == "tidal" || is_noise_window_title(&lower) {
                    return None;
                }
                Some(truncate_chars(trimmed, 120))
            });
            if track.is_some() {
                return Some(DetectedActivity {
                    kind: "listening",
                    name: "TIDAL".to_owned(),
                    details: track,
                    started_at: now,
                });
            }
        }
        if exe == "deezer.exe" {
            let track = titles.iter().find_map(|title| {
                let trimmed = title.trim();
                let lower = trimmed.to_ascii_lowercase();
                if trimmed.is_empty() || lower == "deezer" || is_noise_window_title(&lower) {
                    return None;
                }
                let cleaned = trimmed.strip_suffix(" - Deezer").unwrap_or(trimmed).trim();
                (!cleaned.is_empty()).then(|| truncate_chars(cleaned, 120))
            });
            if track.is_some() {
                return Some(DetectedActivity {
                    kind: "listening",
                    name: "Deezer".to_owned(),
                    details: track,
                    started_at: now,
                });
            }
        }
        if exe == "applemusic.exe" {
            return Some(DetectedActivity {
                kind: "listening",
                name: "Apple Music".to_owned(),
                details: None,
                started_at: now,
            });
        }
    }

    None
}

fn detect_media_player(apps: &[(String, Vec<String>)], now: u64) -> Option<DetectedActivity> {
    if let Some((_, titles)) = apps.iter().find(|(exe, _)| exe == "vlc.exe") {
        let playing = titles.iter().find_map(|title| {
            let trimmed = title.trim();
            let lower = trimmed.to_ascii_lowercase();
            if trimmed.is_empty()
                || lower == "vlc media player"
                || is_noise_window_title(&lower)
            {
                return None;
            }
            let cleaned = trimmed
                .strip_suffix(" - VLC media player")
                .unwrap_or(trimmed)
                .trim();
            (!cleaned.is_empty()).then(|| truncate_chars(cleaned, 120))
        });
        if playing.is_some() {
            return Some(DetectedActivity {
                kind: "watching",
                name: "VLC".to_owned(),
                details: playing,
                started_at: now,
            });
        }
    }
    None
}

fn detect_creative(apps: &[(String, Vec<String>)], now: u64) -> Option<DetectedActivity> {
    for rule in CREATIVE_RULES {
        if apps.iter().any(|(exe, _)| exe == rule.exe) {
            return Some(DetectedActivity {
                kind: rule.kind,
                name: rule.name.to_owned(),
                details: None,
                started_at: now,
            });
        }
    }
    if apps
        .iter()
        .any(|(exe, _)| exe.starts_with("ableton live") && exe.ends_with(".exe"))
    {
        return Some(DetectedActivity {
            kind: "creating",
            name: "Ableton Live".to_owned(),
            details: None,
            started_at: now,
        });
    }
    None
}

fn clean_spotify_title(title: &str) -> Option<String> {
    let trimmed = title.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "spotify" | "spotify free" | "spotify premium" | "advertisement" | "anúncio"
    ) || is_noise_window_title(&lower)
    {
        return None;
    }
    if !trimmed.contains(" - ") && !trimmed.contains(" — ") {
        return None;
    }
    Some(truncate_chars(trimmed, 120))
}

fn is_noise_window_title(lower: &str) -> bool {
    lower.contains("default ime")
        || lower.contains("msctfime")
        || lower.contains("gdi+ window")
        || lower.contains("anglehiddenwindow")
        || lower.contains("chrome_widgetwin")
}

fn truncate_chars(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

#[cfg(windows)]
fn collect_running_apps() -> Vec<(String, Vec<String>)> {
    use std::collections::HashMap;
    use windows::Win32::{
        Foundation::{CloseHandle, HWND, LPARAM},
        System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
            TH32CS_SNAPPROCESS,
        },
        UI::WindowsAndMessaging::{
            EnumWindows, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId,
            IsWindowVisible,
        },
    };
    use windows_core::BOOL;

    let mut pid_to_exe: HashMap<u32, String> = HashMap::new();
    let mut exe_titles: HashMap<String, Vec<String>> = HashMap::new();

    if let Ok(snapshot) = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) } {
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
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
                if !name.is_empty() {
                    exe_titles.entry(name.clone()).or_default();
                    pid_to_exe.insert(entry.th32ProcessID, name);
                }
                if unsafe { Process32NextW(snapshot, &mut entry) }.is_err() {
                    break;
                }
            }
        }
        unsafe {
            let _ = CloseHandle(snapshot);
        }
    }

    struct WindowCollector<'a> {
        pid_to_exe: &'a HashMap<u32, String>,
        visible_titles: HashMap<String, Vec<String>>,
        hidden_titles: HashMap<String, Vec<String>>,
    }

    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let collector = unsafe { &mut *(lparam.0 as *mut WindowCollector<'_>) };
        let len = unsafe { GetWindowTextLengthW(hwnd) };
        if len <= 0 || len > 512 {
            return BOOL(1);
        }
        let mut pid = 0u32;
        unsafe {
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        let Some(exe) = collector.pid_to_exe.get(&pid) else {
            return BOOL(1);
        };
        let mut buf = vec![0u16; (len + 1) as usize];
        let written = unsafe { GetWindowTextW(hwnd, &mut buf) }.max(0) as usize;
        if written == 0 {
            return BOOL(1);
        }
        let title = String::from_utf16_lossy(&buf[..written]).trim().to_owned();
        if title.is_empty() {
            return BOOL(1);
        }
        let visible = unsafe { IsWindowVisible(hwnd) }.as_bool();
        if visible {
            collector
                .visible_titles
                .entry(exe.clone())
                .or_default()
                .push(title);
        } else {
            collector
                .hidden_titles
                .entry(exe.clone())
                .or_default()
                .push(title);
        }
        BOOL(1)
    }

    let mut collector = WindowCollector {
        pid_to_exe: &pid_to_exe,
        visible_titles: HashMap::new(),
        hidden_titles: HashMap::new(),
    };
    let _ = unsafe {
        EnumWindows(
            Some(enum_proc),
            LPARAM(&mut collector as *mut WindowCollector<'_> as isize),
        )
    };

    for (exe, titles) in collector.visible_titles {
        exe_titles.entry(exe).or_default().extend(titles);
    }
    for (exe, titles) in collector.hidden_titles {
        exe_titles.entry(exe).or_default().extend(titles);
    }

    exe_titles.into_iter().collect()
}

#[cfg(not(windows))]
fn collect_running_apps() -> Vec<(String, Vec<String>)> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_roblox_and_spotify_together() {
        let apps = vec![
            ("robloxplayerbeta.exe".to_owned(), vec!["Roblox".to_owned()]),
            (
                "spotify.exe".to_owned(),
                vec!["Daft Punk - Instant Crush".to_owned()],
            ),
        ];
        let snapshot = detect_from_apps(&apps, 1000, true, true);
        assert_eq!(snapshot.primary.as_ref().unwrap().name, "Roblox");
        assert_eq!(snapshot.primary.as_ref().unwrap().kind, "playing");
        assert_eq!(snapshot.music.as_ref().unwrap().name, "Spotify");
        assert_eq!(
            snapshot.music.as_ref().unwrap().details.as_deref(),
            Some("Daft Punk - Instant Crush")
        );
    }

    #[test]
    fn ignores_paused_spotify_and_shows_active_spotify_as_primary() {
        let paused = vec![("spotify.exe".to_owned(), vec!["Spotify Free".to_owned()])];
        assert!(detect_from_apps(&paused, 1000, true, true).primary.is_none());

        let playing = vec![(
            "spotify.exe".to_owned(),
            vec!["Matuê - 333".to_owned()],
        )];
        let snapshot = detect_from_apps(&playing, 2000, true, true);
        assert_eq!(snapshot.primary.as_ref().unwrap().kind, "listening");
        assert_eq!(snapshot.primary.as_ref().unwrap().name, "Spotify");
        assert_eq!(
            snapshot.primary.as_ref().unwrap().details.as_deref(),
            Some("Matuê - 333")
        );
        assert!(snapshot.music.is_none());
    }

    #[test]
    fn detects_java_minecraft_and_fivem_and_respects_privacy() {
        let minecraft = vec![(
            "javaw.exe".to_owned(),
            vec!["Minecraft* 1.21.4 - Multiplayer".to_owned()],
        )];
        let snap = detect_from_apps(&minecraft, 1000, true, true);
        assert_eq!(snap.primary.as_ref().unwrap().name, "Minecraft");

        let fivem = vec![("fivem_b3095_gtaprocess.exe".to_owned(), vec![])];
        let snap = detect_from_apps(&fivem, 1000, true, true);
        assert_eq!(snap.primary.as_ref().unwrap().name, "FiveM");

        // Privacy: activity disabled, music enabled -> only music shows
        let both = vec![
            ("valorant-win64-shipping.exe".to_owned(), vec![]),
            ("spotify.exe".to_owned(), vec!["Linkin Park - Numb".to_owned()]),
        ];
        let music_only = detect_from_apps(&both, 1000, false, true);
        assert_eq!(music_only.primary.as_ref().unwrap().name, "Spotify");
        assert!(music_only.music.is_none());
    }
}
