use super::{provider, youtube_media};
use reqwest::{Client, Url};
use rquickjs::{Context, Function, Object, Runtime};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    io::Write,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tokio::{io::AsyncReadExt, sync::Mutex};

const SOLVER_LIB: &str = include_str!("../../vendor/youtube-signature/yt.solver.lib.js");
const SOLVER_CORE: &str = include_str!("../../vendor/youtube-signature/yt.solver.core.js");
const MAX_PLAYER_BYTES: usize = 5 * 1024 * 1024;
const MAX_CHALLENGE_BYTES: usize = 256;
const CACHE_VERSION: u8 = 1;

pub struct PlayerScripts {
    tv_cache: Mutex<Option<CachedPlayer>>,
    cache_path: PathBuf,
}

#[derive(Clone, Deserialize, Serialize)]
struct CachedPlayer {
    version: u8,
    player_id: String,
    player: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TvMedia {
    pub player_id: String,
    pub cipher: String,
}

impl PlayerScripts {
    pub fn new(profile: &Path) -> Self {
        Self {
            tv_cache: Mutex::default(),
            cache_path: profile.join("youtube-tv-parser.json"),
        }
    }

    async fn load_player(client: &Client, id: &str) -> Result<String, &'static str> {
        let url = format!("https://www.youtube.com/s/player/{id}/player_es6.vflset/en_US/base.js");
        let mut response = client
            .get(url)
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .map_err(|_| "YouTube player download failed")?;
        if !response.status().is_success() {
            return Err("YouTube player download failed");
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| "YouTube player download failed")?
        {
            if bytes.len().saturating_add(chunk.len()) > MAX_PLAYER_BYTES {
                return Err("YouTube player script is too large");
            }
            bytes.extend_from_slice(&chunk);
        }
        String::from_utf8(bytes).map_err(|_| "YouTube player script is invalid")
    }

    pub async fn resolve_tv(
        &self,
        client: &Client,
        input: TvMedia,
    ) -> Result<String, &'static str> {
        if !(4..=64).contains(&input.player_id.len())
            || !input
                .player_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        {
            return Err("Invalid YouTube player ID");
        }
        let Signature {
            mut url,
            name,
            challenge,
        } = Signature::parse(&input.cipher).ok_or("Invalid YouTube TV media URL")?;
        let n = n_parameter(&url);
        if n.as_deref().is_some_and(|n| !valid_challenge(n)) {
            return Err("Invalid YouTube TV media challenge");
        }
        let mut cache = self.tv_cache.lock().await;
        let mut requests = vec![json!({"type":"sig", "challenges":[challenge]})];
        if let Some(n) = &n {
            requests.push(json!({"type":"n", "challenges":[n]}));
        }
        if cache
            .as_ref()
            .is_none_or(|entry| entry.player_id != input.player_id)
        {
            *cache = read_cache(&self.cache_path, &input.player_id).await;
        }
        let cached_result = if let Some(entry) = cache.as_ref() {
            let request = json!({"type":"preprocessed", "preprocessed_player":entry.player, "requests":requests});
            run_solver(request).await.ok().filter(|output| {
                solved_value(output, 0, &challenge).is_some()
                    && n.as_deref()
                        .is_none_or(|n| solved_value(output, 1, n).is_some())
            })
        } else {
            None
        };
        let solved = match cached_result {
            Some(output) => output,
            None => {
                let source = Self::load_player(client, &input.player_id).await?;
                run_solver(json!({"type":"player", "player":source, "output_preprocessed":true, "requests":requests})).await?
            }
        };
        let signed_query = solved_value(&solved, 0, &challenge)
            .ok_or("YouTube TV signature could not be resolved")?;
        set_parameters(&mut url, &[(name.as_str(), signed_query)]);
        if let Some(challenge) = &n {
            let value = solved_value(&solved, 1, challenge)
                .ok_or("YouTube TV media challenge could not be resolved")?;
            set_parameters(&mut url, &[("n", value)]);
        }
        if let Some(player) = solved
            .get("preprocessed_player")
            .filter(|player| !player.is_null())
        {
            let entry = CachedPlayer {
                version: CACHE_VERSION,
                player_id: input.player_id,
                player: player.clone(),
            };
            *cache = Some(entry.clone());
            let path = self.cache_path.clone();
            // Only the preprocessed public player is cached. Signed links and challenges stay in memory.
            tokio::task::spawn_blocking(move || write_cache(&path, &entry));
        }
        Ok(url.into())
    }
}

async fn read_cache(path: &Path, player_id: &str) -> Option<CachedPlayer> {
    let file = tokio::fs::File::open(path).await.ok()?;
    let mut bytes = Vec::new();
    file.take(MAX_PLAYER_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .await
        .ok()?;
    if bytes.len() > MAX_PLAYER_BYTES {
        return None;
    }
    let entry: CachedPlayer = serde_json::from_slice(&bytes).ok()?;
    (entry.version == CACHE_VERSION && entry.player_id == player_id && !entry.player.is_null())
        .then_some(entry)
}

fn write_cache(path: &Path, entry: &CachedPlayer) -> Option<()> {
    let bytes = serde_json::to_vec(entry).ok()?;
    if bytes.len() > MAX_PLAYER_BYTES {
        return None;
    }
    let mut temporary = tempfile::NamedTempFile::new_in(path.parent()?).ok()?;
    temporary.write_all(&bytes).ok()?;
    temporary.persist(path).ok()?;
    Some(())
}

async fn run_solver(input: Value) -> Result<Value, &'static str> {
    tokio::task::spawn_blocking(move || solve_tv(input))
        .await
        .map_err(|_| "YouTube TV signature worker stopped")?
}

fn n_parameter(url: &Url) -> Option<String> {
    url.query_pairs()
        .find_map(|(key, value)| (key == "n").then(|| value.into_owned()))
}

fn set_parameters(url: &mut Url, values: &[(&str, &str)]) {
    let remaining: Vec<_> = url
        .query_pairs()
        .filter(|(key, _)| !values.iter().any(|(name, _)| *name == key))
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    url.query_pairs_mut()
        .clear()
        .extend_pairs(remaining)
        .extend_pairs(values.iter().copied());
}

fn valid_challenge(value: &str) -> bool {
    !value.is_empty() && value.len() <= MAX_CHALLENGE_BYTES && value.is_ascii()
}

fn valid_result(value: &str) -> bool {
    valid_challenge(value) && !value.starts_with("enhanced_except_")
}

fn solved_value<'a>(output: &'a Value, index: usize, challenge: &str) -> Option<&'a str> {
    output["responses"][index]["data"][challenge]
        .as_str()
        .filter(|value| valid_result(value))
}

struct Signature {
    url: Url,
    name: String,
    challenge: String,
}

impl Signature {
    fn parse(cipher: &str) -> Option<Self> {
        if cipher.len() > 16_384 {
            return None;
        }
        let mut url = None;
        let mut name = None;
        let mut challenge = None;
        for (key, value) in url::form_urlencoded::parse(cipher.as_bytes()) {
            match key.as_ref() {
                "url" => url = Url::parse(&value).ok(),
                "sp" => name = Some(value.into_owned()),
                "s" => challenge = Some(value.into_owned()),
                _ => {}
            }
        }
        let url = url.filter(|url| {
            provider(url).is_some() && youtube_media(url) && url.path() == "/videoplayback"
        })?;
        let name = name.unwrap_or_else(|| "signature".into());
        let challenge = challenge.filter(|value| valid_challenge(value))?;
        matches!(name.as_str(), "sig" | "signature" | "lsig").then_some(Self {
            url,
            name,
            challenge,
        })
    }
}

fn solve_tv(input: Value) -> Result<Value, &'static str> {
    let runtime = Runtime::new().map_err(|_| "Could not start YouTube signature engine")?;
    runtime.set_memory_limit(192 * 1024 * 1024);
    let deadline = Instant::now() + Duration::from_secs(12);
    runtime.set_interrupt_handler(Some(Box::new(move || Instant::now() >= deadline)));
    let context =
        Context::full(&runtime).map_err(|_| "Could not initialize YouTube signature engine")?;
    let output: String = context
        .with(|ctx| -> rquickjs::Result<String> {
            let console = Object::new(ctx.clone())?;
            let noop = Function::new(ctx.clone(), || {})?;
            for method in ["log", "warn", "error", "debug", "info"] {
                console.set(method, noop.clone())?;
            }
            ctx.globals().set("console", console)?;
            ctx.eval::<(), _>(SOLVER_LIB)?;
            ctx.eval::<(), _>("Object.assign(globalThis, lib);")?;
            ctx.eval::<(), _>(SOLVER_CORE)?;
            ctx.globals().set("requestJson", input.to_string())?;
            ctx.eval("JSON.stringify(jsc(JSON.parse(requestJson)))")
        })
        .map_err(|_| "YouTube TV signature evaluation failed")?;
    serde_json::from_str(&output).map_err(|_| "Invalid YouTube TV signature result")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tv_signatures_only_resolve_provider_media() {
        let query = "s=abc&sp=sig&url=https%3A%2F%2Frr1.googlevideo.com%2Fvideoplayback%3Fn%3Dold";
        let Signature {
            mut url,
            name,
            challenge,
        } = Signature::parse(query).unwrap();
        assert_eq!(challenge, "abc");
        set_parameters(&mut url, &[(&name, "signed"), ("n", "replacement")]);
        assert_eq!(
            url.as_str(),
            "https://rr1.googlevideo.com/videoplayback?sig=signed&n=replacement"
        );
        assert!(Signature::parse(&query.replace("googlevideo.com", "example.com")).is_none());
        assert!(Signature::parse(&query.replace("videoplayback", "watch")).is_none());
        assert!(Signature::parse(&query.replace("sp=sig", "sp=other")).is_none());
    }

    #[tokio::test]
    async fn only_current_public_player_is_reused() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("youtube-tv-parser.json");
        write_cache(
            &file,
            &CachedPlayer {
                version: CACHE_VERSION,
                player_id: "buildOne".into(),
                player: json!({"compiled": "public player"}),
            },
        )
        .unwrap();
        assert!(read_cache(&file, "buildOne").await.is_some());
        assert!(read_cache(&file, "buildTwo").await.is_none());
        tokio::fs::write(&file, b"incomplete JSON").await.unwrap();
        assert!(read_cache(&file, "buildOne").await.is_none());
    }
}
