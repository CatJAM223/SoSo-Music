import type { SoundCloudPlaylist, SoundCloudTrack } from '../../types/soundcloud.ts';
import { runJsonCompute } from '../../compute/jsonCompute.ts';
import type { Track } from '../../types/index.ts';
import { extractAllArtists, parseMultiArtists } from '../../utils/artistParser.ts';
import { resizeSoundCloudArtwork } from '../../utils/trackArtwork.ts';

/**
 * Converts any SoundCloud artwork/avatar URL variant to high definition 500x500
 */
export function toSoundCloudHdCover(url?: string | null): string {
  if (!url || typeof url !== 'string') return '';
  return resizeSoundCloudArtwork(url, 't500x500');
}

export function cleanSoundCloudPlaylistId(id?: string | number): string {
  return String(id ?? '').replace(/^(sc_alb_|sc_|yt_)/, '');
}

/**
 * Resolves HD artwork for a playlist/album by inspecting direct artwork,
 * tracks artwork, user avatar, and fallback avatar.
 */
export function extractPlaylistCover(
  p: SoundCloudPlaylist | null | undefined,
  fallbackUserAvatar?: string,
): string {
  if (!p) return fallbackUserAvatar ? toSoundCloudHdCover(fallbackUserAvatar) : '';

  // 1. Direct playlist artwork
  const directArt = p.artwork_url;
  if (directArt && typeof directArt === 'string') {
    return toSoundCloudHdCover(directArt);
  }

  // 2. Artwork from the first available track with artwork
  if (Array.isArray(p.tracks)) {
    for (const t of p.tracks) {
      if (t?.artwork_url && typeof t.artwork_url === 'string') {
        return toSoundCloudHdCover(t.artwork_url);
      }
    }
  }

  // 3. User avatar of the playlist uploader
  const userAvatar = p.user?.avatar_url;
  if (userAvatar && typeof userAvatar === 'string' && !userAvatar.includes('default_avatar')) {
    return toSoundCloudHdCover(userAvatar);
  }

  // 4. Fallback artist avatar
  if (
    fallbackUserAvatar &&
    typeof fallbackUserAvatar === 'string' &&
    !fallbackUserAvatar.includes('default_avatar')
  ) {
    return toSoundCloudHdCover(fallbackUserAvatar);
  }

  return '';
}

/** Fetch missing playlist track details in bounded batches and index them by ID. */
export async function fetchSoundCloudPlaylistTrackDetails(
  playlistTracks: SoundCloudTrack[],
  fetchTracks: (ids: Array<string | number>) => Promise<SoundCloudTrack[] | null>,
): Promise<Map<string, SoundCloudTrack>> {
  const uniqueStubIds = new Map<string, string | number>();
  for (const track of playlistTracks || []) {
    if (!track?.title && track?.id != null) {
      uniqueStubIds.set(String(track.id), track.id);
    }
  }

  const ids = Array.from(uniqueStubIds.values());
  const details = new Map<string, SoundCloudTrack>();
  for (let offset = 0; offset < ids.length; offset += 50) {
    const batch = ids.slice(offset, offset + 50);
    const response = await fetchTracks(batch);
    if (!Array.isArray(response)) continue;

    for (const track of response) {
      if (track?.id != null) details.set(String(track.id), track);
    }
  }
  return details;
}

/** Convert a playlist payload into normalized tracks, filling SoundCloud stubs. */
export function hydrateSoundCloudPlaylistTracks(
  playlistTracks: SoundCloudTrack[],
  fullTracksById: ReadonlyMap<string | number, SoundCloudTrack>,
  albumInfo?: { id: number | string; title: string; cover: string },
): Track[] {
  if (!Array.isArray(playlistTracks)) return [];
  const tracks = transformSCTracks(
    playlistTracks.map((item) =>
      item?.title
        ? item
        : fullTracksById.get(item?.id) || fullTracksById.get(String(item?.id)) || item,
    ),
  );
  if (albumInfo) {
    for (const track of tracks) {
      track.album = {
        id: albumInfo.id,
        title: albumInfo.title,
        cover: albumInfo.cover || track.album?.cover,
        cover_medium: albumInfo.cover || track.album?.cover_medium,
        cover_big: albumInfo.cover || track.album?.cover_big,
        cover_xl: albumInfo.cover || track.album?.cover_xl,
      };
    }
  }
  return tracks;
}

type SoundCloudItem = Record<string, unknown> & {
  user?: Record<string, unknown>;
  publisher_metadata?: Record<string, unknown>;
  media?: { transcodings?: unknown };
};

// Pass only catalog fields to WASM. Provider payloads can embed large user or playlist records.
function trackInput(value: unknown) {
  if (!value || typeof value !== 'object') return null;
  const item = value as SoundCloudItem;
  const user = item.user;
  const publisher = item.publisher_metadata;
  const formats = item.media?.transcodings;
  return {
    id: item.id,
    title: item.title,
    duration: item.duration,
    full_duration: item.full_duration,
    policy: item.policy,
    monetization_model: item.monetization_model,
    streamable: item.streamable,
    artwork_url: item.artwork_url,
    genre: item.genre,
    tag_list: item.tag_list,
    user: { id: user?.id, username: user?.username, avatar_url: user?.avatar_url },
    publisher_metadata: {
      artist: publisher?.artist,
      album_title: publisher?.album_title,
      release_title: publisher?.release_title,
    },
    media: {
      transcodings: Array.isArray(formats)
        ? formats.map((format) => ({
            url: format?.url,
            duration: format?.duration,
            snipped: format?.snipped,
            is_legacy_transcoding: format?.is_legacy_transcoding,
            format: { protocol: format?.format?.protocol },
          }))
        : undefined,
    },
  };
}

function applyArtwork(track: Track): Track {
  const cover = toSoundCloudHdCover(track.album.cover_small);
  return {
    ...track,
    cover_url: cover,
    album: { ...track.album, cover, cover_medium: cover, cover_big: cover, cover_xl: cover },
  };
}

export function transformSCTrack(item: unknown): Track | null {
  const track = runJsonCompute<Track | null>('provider_policy', {
    op: 'soundcloud_track',
    value: trackInput(item),
  });
  return track && applyArtwork(track);
}

export function transformSCTracks(items: readonly unknown[]): Track[] {
  const tracks: Track[] = [];
  const batchSize = 32;
  for (let offset = 0; offset < items.length; offset += batchSize) {
    const parsed = runJsonCompute<(Track | null)[]>('provider_policy', {
      op: 'soundcloud_tracks',
      value: items.slice(offset, offset + batchSize).map(trackInput),
    });
    for (const track of parsed) if (track) tracks.push(applyArtwork(track));
  }
  return tracks;
}

/**
 * Validates whether a track genuinely belongs to target artist (or featuring) and eliminates random beats/covers
 */
export function isValidTrackForArtist(
  track: Pick<Track, 'title' | 'artist'>,
  targetArtist: string,
): boolean {
  if (!track || !targetArtist) return false;
  const targetLower = targetArtist.toLowerCase().trim();
  const targetNorm = targetLower.normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '');
  if (!targetNorm) return false;

  const trackTitle = (track.title || '').toLowerCase().trim();
  const rawArtist = (typeof track.artist === 'object' ? track.artist?.name : track.artist || '')
    .toLowerCase()
    .trim();

  // 1. Blatant non-music or third-party remake keywords
  if (
    trackTitle.includes('type beat') ||
    trackTitle.includes('тайп бит') ||
    trackTitle.includes('inspired by') ||
    trackTitle.includes('tutorial') ||
    trackTitle.includes('guitar cover') ||
    trackTitle.includes('drum cover') ||
    trackTitle.includes('piano cover') ||
    trackTitle.includes('cover by') ||
    trackTitle.includes('кавер от') ||
    trackTitle.includes('how to sound like') ||
    trackTitle.includes('reaction') ||
    trackTitle.includes('реакция') ||
    trackTitle.includes('loop 1 hour') ||
    trackTitle.includes('10 hours') ||
    trackTitle.includes('mashup') ||
    trackTitle.includes('vocal preset') ||
    trackTitle.includes('remake')
  ) {
    return false;
  }

  // 2. Direct artist exact match or multi-artist exact match
  const parsedArtists = parseMultiArtists(rawArtist).map((a) =>
    a
      .toLowerCase()
      .normalize('NFKC')
      .replace(/[^\p{L}\p{N}]/gu, ''),
  );
  if (parsedArtists.includes(targetNorm)) {
    return true;
  }

  // 3. Featured in title exact match (e.g. "Song (feat. ThxSoMch)", "Song ft. ThxSoMch")
  const titleParsed = extractAllArtists('', trackTitle).map((a) =>
    a
      .toLowerCase()
      .normalize('NFKC')
      .replace(/[^\p{L}\p{N}]/gu, ''),
  );
  if (titleParsed.includes(targetNorm)) {
    return true;
  }

  // 4. Track title starts with "Artist - Song" (exact artist prefix before delimiter)
  const dashMatch = trackTitle.match(/^([^-–—]+)\s*[-–—]\s*(.+)$/);
  if (dashMatch) {
    const prefixNorm = dashMatch[1]
      .toLowerCase()
      .normalize('NFKC')
      .replace(/[^\p{L}\p{N}]/gu, '');
    if (prefixNorm === targetNorm) {
      return true;
    }
    const prefixParsed = parseMultiArtists(dashMatch[1]).map((a) =>
      a
        .toLowerCase()
        .normalize('NFKC')
        .replace(/[^\p{L}\p{N}]/gu, ''),
    );
    if (prefixParsed.includes(targetNorm)) {
      return true;
    }
  }

  return false;
}
