use super::{
    audio_extension, io_error, read, read_error, request, response_length, Progress, Sink,
};
use crate::media::{provider, MAX_MANIFEST};
use reqwest::{header, Client, Response, StatusCode, Url};
use soso_compute_core::TsAudioDemuxer;

const MAX_PLAYLIST_DEPTH: usize = 4;

pub(super) fn has_manifest_type(response: &Response) -> bool {
    response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|kind| kind.to_str().ok())
        .is_some_and(|kind| kind.to_ascii_lowercase().contains("mpegurl"))
}

#[derive(Debug)]
struct Segment {
    url: Url,
    discontinuity: bool,
}

enum Playlist {
    Variant(Url),
    Segments(Vec<Segment>),
}

fn parse(text: &str, base: &Url) -> Result<Playlist, String> {
    let mut lines = text.trim_start_matches('\u{feff}').lines().map(str::trim);
    if lines.next() != Some("#EXTM3U") {
        return Err("Invalid HLS playlist".into());
    }
    let resolve = |value| {
        base.join(value)
            .ok()
            .filter(|url| provider(url).is_some())
            .ok_or_else(|| "Invalid HLS media URL".to_string())
    };
    let mut parts = Vec::new();
    let mut init = None;
    let mut segment_count = 0;
    let mut discontinuity = false;
    let mut variant = false;
    for line in lines.filter(|line| !line.is_empty()) {
        match line.split_once(':') {
            Some(("#EXT-X-STREAM-INF", _)) => variant = true,
            Some(("#EXT-X-KEY", attributes)) => {
                if !attributes
                    .split(',')
                    .any(|attr| attr.trim() == "METHOD=NONE")
                {
                    return Err("Encrypted HLS cannot be saved offline".into());
                }
            }
            Some(("#EXT-X-BYTERANGE", _)) => return Err("HLS byte ranges are unsupported".into()),
            Some(("#EXT-X-MAP", attributes)) => {
                if attributes.contains("BYTERANGE=") {
                    return Err("HLS byte ranges are unsupported".into());
                }
                let uri = attributes
                    .split_once("URI=\"")
                    .and_then(|(_, value)| value.split_once('"'))
                    .map(|(uri, _)| uri)
                    .filter(|uri| !uri.is_empty())
                    .ok_or("Missing HLS initialization URL")?;
                let url = resolve(uri)?;
                if init.as_ref() == Some(&url) {
                    continue;
                }
                if init.is_some() || segment_count > 0 {
                    return Err("HLS initialization changed during the playlist".into());
                }
                init = Some(url.clone());
                parts.push(Segment {
                    url,
                    discontinuity: false,
                });
            }
            _ if line == "#EXT-X-DISCONTINUITY" => discontinuity = segment_count > 0,
            _ if !line.starts_with('#') => {
                let url = resolve(line)?;
                if variant {
                    return Ok(Playlist::Variant(url));
                }
                segment_count += 1;
                parts.push(Segment { url, discontinuity });
                discontinuity = false;
            }
            _ => {}
        }
    }
    if segment_count == 0 {
        return Err("HLS playlist contains no media segments".into());
    }
    Ok(Playlist::Segments(parts))
}

async fn segments(client: &Client, response: Response, url: Url) -> Result<Vec<Segment>, String> {
    let (mut response, mut url) = (response, url);
    for _ in 0..MAX_PLAYLIST_DEPTH {
        if provider(&url).is_none() || response.status() != StatusCode::OK {
            return Err("Invalid HLS playlist response".into());
        }
        let mut sink = Sink::Memory(Vec::new());
        read(response, MAX_MANIFEST, &mut sink, None, false)
            .await
            .map_err(read_error)?;
        let Sink::Memory(bytes) = sink else {
            unreachable!()
        };
        let text = std::str::from_utf8(&bytes).map_err(|_| "HLS playlist is not UTF-8")?;
        match parse(text, &url)? {
            Playlist::Segments(parts) => return Ok(parts),
            Playlist::Variant(next) => (response, url) = request(client, next, None, true).await?,
        }
    }
    Err("Too many nested HLS playlists".into())
}

enum Audio {
    Header(Vec<u8>),
    Direct,
    Transport(TsAudioDemuxer),
}

impl Audio {
    async fn write(&mut self, mut bytes: &[u8], sink: &mut Sink) -> Result<usize, String> {
        let mut written = 0;
        if let Self::Header(prefix) = self {
            let count = (32 - prefix.len()).min(bytes.len());
            prefix.extend_from_slice(&bytes[..count]);
            bytes = &bytes[count..];
            let Ok(header) = <&[u8; 32]>::try_from(prefix.as_slice()) else {
                return Ok(0);
            };
            if audio_extension(header).is_some() {
                sink.write(header).await.map_err(io_error)?;
                written = header.len();
                *self = Self::Direct;
            } else {
                let mut demux = TsAudioDemuxer::default();
                demux.push(header).ok_or("Invalid HLS MPEG-TS audio")?;
                *self = Self::Transport(demux);
            }
        }
        match self {
            Self::Header(_) => unreachable!(),
            Self::Direct => {
                sink.write(bytes).await.map_err(io_error)?;
                written += bytes.len();
            }
            Self::Transport(demux) => {
                for chunk in bytes.chunks(64 * 1024) {
                    let audio = demux.push(chunk).ok_or("Invalid HLS MPEG-TS audio")?;
                    sink.write(&audio).await.map_err(io_error)?;
                    written += audio.len();
                }
            }
        }
        Ok(written)
    }

    fn boundary(&mut self) -> Result<(), String> {
        if let Self::Transport(demux) = self {
            demux.boundary().ok_or("Incomplete HLS MPEG-TS segment")?;
        }
        Ok(())
    }

    fn finish(&self) -> Result<(), String> {
        match self {
            Self::Direct => Ok(()),
            Self::Transport(demux) if demux.finish().is_some() => Ok(()),
            _ => Err("Incomplete HLS audio".into()),
        }
    }
}

pub(super) async fn transfer(
    client: &Client,
    response: Response,
    url: Url,
    max: usize,
    sink: &mut Sink,
    progress: &mut Progress<'_>,
) -> Result<usize, String> {
    let parts = segments(client, response, url).await?;
    let mut audio = Audio::Header(Vec::new());
    let mut size = 0;
    for (index, part) in parts.iter().enumerate() {
        if part.discontinuity {
            audio.boundary()?;
        }
        let (mut response, _) = request(client, part.url.clone(), None, true).await?;
        let declared = response_length(&response);
        if response.status() != StatusCode::OK || declared > max - progress.loaded {
            return Err("Invalid or oversized HLS segment".into());
        }
        let start = progress.loaded;
        while let Some(bytes) = response
            .chunk()
            .await
            .map_err(|_| "Incomplete HLS segment")?
        {
            progress.loaded += bytes.len();
            if progress.loaded > max {
                return Err("HLS audio exceeds size limit".into());
            }
            size += audio.write(&bytes, sink).await?;
        }
        let received = progress.loaded - start;
        if received == 0 || (declared != 0 && received != declared) {
            return Err("Incomplete HLS segment".into());
        }
        progress.fraction = Some((index + 1) as f64 / parts.len() as f64);
        progress.report(index + 1 == parts.len());
    }
    audio.finish()?;
    Ok(size)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_variants_init_and_discontinuities_against_the_effective_url() {
        let url = Url::parse("https://cf-media.sndcdn.com/path/index.m3u8?token=1").unwrap();
        let Playlist::Variant(variant) = parse(
            "#EXTM3U\r\n#EXT-X-STREAM-INF:BANDWIDTH=64000\r\nvariant/audio.m3u8\r\n",
            &url,
        )
        .unwrap() else {
            panic!("expected a variant")
        };
        let Playlist::Segments(parts) = parse(
            "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"\npart1.m4s\n#EXT-X-DISCONTINUITY\npart2.m4s\n",
            &variant,
        )
        .unwrap() else {
            panic!("expected media segments")
        };
        assert_eq!(parts.len(), 3);
        assert_eq!(parts[0].url.path(), "/path/variant/init.mp4");
        assert_eq!(parts[1].url.path(), "/path/variant/part1.m4s");
        assert!(!parts[1].discontinuity);
        assert!(parts[2].discontinuity);
    }

    #[test]
    fn rejects_unsupported_and_untrusted_resources() {
        let url = Url::parse("https://cf-media.sndcdn.com/path/index.m3u8").unwrap();
        for manifest in [
            "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"file\"\ntrack.ts",
            "#EXTM3U\n#EXT-X-BYTERANGE:10@0\ntrack.ts",
            "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\",BYTERANGE=\"10@0\"\ntrack.mp4",
            "#EXTM3U\nhttp://127.0.0.1/track.ts",
            "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"",
        ] {
            assert!(parse(manifest, &url).is_err(), "accepted {manifest}");
        }
    }

    #[tokio::test]
    async fn streams_fragmented_mp4_after_a_split_header_and_rejects_truncated_ts() {
        let mut audio = Audio::Header(Vec::new());
        let mut sink = Sink::Memory(Vec::new());
        let bytes = [b"\0\0\0\x20ftyp".as_slice(), &[7; 344]].concat();
        let mut written = 0;
        for chunk in bytes.chunks(7) {
            written += audio.write(chunk, &mut sink).await.unwrap();
        }
        audio.finish().unwrap();
        let Sink::Memory(result) = &sink else {
            unreachable!()
        };
        assert_eq!(result, &bytes);
        assert_eq!(written, bytes.len());

        let mut audio = Audio::Header(Vec::new());
        let mut packet = vec![0; 34];
        packet[0] = 0x47;
        audio.write(&packet, &mut sink).await.unwrap();
        assert!(audio.finish().is_err());
    }
}
