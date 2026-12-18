use serde_json::{json, Value};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

// All windows and the service process get the same immutable policy at startup.
pub struct Privacy {
    marker: PathBuf,
    pub active: bool,
}

impl Privacy {
    pub fn load(profile: &Path) -> io::Result<Self> {
        let marker = profile.join("private-mode.enabled");
        Ok(Self {
            active: marker.try_exists()?,
            marker,
        })
    }

    pub fn status(&self) -> io::Result<Value> {
        Ok(json!({"active": self.active, "enabled": self.marker.try_exists()?}))
    }

    pub fn set(&self, enabled: bool) -> io::Result<Value> {
        if enabled != self.marker.try_exists()? {
            if enabled {
                fs::File::create_new(&self.marker)?.sync_all()?;
            } else {
                fs::remove_file(&self.marker)?;
            }
        }
        self.status()
    }

    pub fn restrict(&self, channel: &str) -> Option<Result<Value, String>> {
        if !self.active {
            return None;
        }
        match channel {
            "youtube:accountStatus" => Some(Ok(json!({"connected":false,"loginOpen":false}))),
            // Chords and tabs are online-only. Lyrics can still use the local database.
            "music:warmYouTubePlayback" | "music:getChords" | "music:getSongsterrTab" => {
                Some(Ok(Value::Null))
            }
            "app:checkUpdates"
            | "offline:download"
            | "temporaryAudio:download"
            | "youtube:connectAccount"
            | "youtube:refreshSession"
            | "youtube:importSession"
            | "youtube:disconnectAccount"
            | "playlist:readExternal"
            | "playlist:readVkInWindow"
            | "rooms:request"
            | "sync:start"
            | "music:getFullStreamUrl"
            | "music:getVideoStream"
            | "provider:recover"
            | "provider:fetch"
            | "youtube:resolveTvMediaUrl"
            | "youtube:evaluateSignature" => {
                Some(Err("Онлайн-функции отключены в приватном режиме.".into()))
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn changes_apply_only_to_the_next_session() {
        let profile = tempfile::tempdir().unwrap();
        let normal = Privacy::load(profile.path()).unwrap();
        assert_eq!(
            normal.set(true).unwrap(),
            json!({"active":false,"enabled":true})
        );
        assert!(normal.restrict("app:checkUpdates").is_none());
        let private = Privacy::load(profile.path()).unwrap();
        for channel in ["music:getChords", "music:getSongsterrTab"] {
            assert!(normal.restrict(channel).is_none());
            assert_eq!(private.restrict(channel).unwrap().unwrap(), Value::Null);
        }
        for channel in [
            "app:checkUpdates",
            "provider:recover",
            "provider:fetch",
            "offline:download",
            "youtube:connectAccount",
            "rooms:request",
            "sync:start",
            "music:getFullStreamUrl",
            "playlist:readExternal",
        ] {
            assert!(private.restrict(channel).unwrap().is_err(), "{channel}");
        }
        for channel in [
            "db:getPlaylists",
            "db:importDatabase",
            "music:offlineAudioUrl",
            "offline:keys",
            "music:getLyrics",
        ] {
            assert!(private.restrict(channel).is_none());
        }
        assert_eq!(
            private.set(false).unwrap(),
            json!({"active":true,"enabled":false})
        );
        assert!(!Privacy::load(profile.path()).unwrap().active);
    }
}
