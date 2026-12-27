// Reference for the Rust migration. Keep the provider-to-track transformation unchanged here.
import {
  isSoundCloudRestrictedTrack,
  isFullSoundCloudTranscoding,
} from '../../src/shared/utils/soundcloudPlayback.ts';
import { isArtistMatch, normalizeText } from '../../src/shared/utils/artistParser.ts';
import { fixMojibake, isMojibake } from '../../src/shared/utils/formatters.ts';
import { toSoundCloudHdCover } from '../../src/shared/services/parsers/soundCloudParser.ts';

function parseSoundCloudTags(tagList) {
  if (typeof tagList !== 'string' || !tagList.trim()) return [];
  const tags = [];
  const pattern = /"([^"]+)"|'([^']+)'|(\S+)/g;
  for (const match of tagList.matchAll(pattern)) {
    const tag = (match[1] || match[2] || match[3] || '').trim();
    if (tag) tags.push(tag);
  }
  return tags;
}

export function transformSCTrack(item) {
  if (!item || !item.id || !item.title) return null;

  if (isSoundCloudRestrictedTrack(item)) return null;
  const transcodings = Array.isArray(item.media?.transcodings) ? item.media.transcodings : [];
  const fullDuration = Math.max(Number(item.full_duration) || 0, Number(item.duration) || 0);
  const supported = transcodings.filter((format) =>
    isFullSoundCloudTranscoding(format, fullDuration),
  );
  const unsupportedOnly = transcodings.length > 0 && supported.length === 0;
  const validTranscoding =
    supported.find((format) => format.format.protocol === 'progressive') || supported[0];

  const durationSec = Math.round((item.duration || 0) / 1000);
  if (durationSec <= 0) return null;

  // Clean author & title
  let artistName = fixMojibake(item.publisher_metadata?.artist?.trim() || '');
  let trackTitle = fixMojibake(item.title?.trim() || 'Untitled Track');

  // Clean ripper and file extension artifacts from track title (e.g. "- YouTube.M4A", ".mp3", "(YouTube.m4a)")
  trackTitle = trackTitle
    .replace(
      /\s*[\(\[](?:youtube|yt|audio|video)?\s*\.?(?:m4a|mp3|wav|flac|aac|ogg|opus|webm|mp4)[\)\]]/gi,
      '',
    )
    .replace(
      /\s*[-–—_]?\s*(?:(?:official\s+)?(?:video|audio|music\s+video|lyric\s+video|visualizer)?\s*[-–—_]?\s*)?(?:youtube|yt|soundcloud|vk|y2mate|ssyoutube)?\.(?:m4a|mp3|wav|flac|aac|ogg|opus|webm|mp4)\b/gi,
      '',
    )
    .replace(/\s*[-–—]\s*(?:YouTube|SoundCloud|VK)$/i, '')
    .replace(/\.(?:m4a|mp3|wav|flac|aac|ogg|opus|webm|mp4)$/i, '')
    .trim();

  // If title has "Artist - Track" format, parse artist and track title accurately
  if (trackTitle.includes(' - ')) {
    const parts = trackTitle.split(' - ');
    if (parts.length >= 2) {
      const afterHyphen = parts.slice(1).join(' - ').trim();
      const isSuffixOnly =
        /^(remix|vip|edit|acoustic|mix|cover|slowed|sped up|reverb|instrumental)\b/i.test(
          afterHyphen,
        );
      const isRipperSuffix =
        /^(?:youtube|yt|audio|video|track|official\s*(?:video|audio)?)\.?(?:m4a|mp3|wav|flac|aac|ogg|opus|webm|mp4)?$/i.test(
          afterHyphen,
        ) ||
        /^\.(?:m4a|mp3|wav|flac|aac|ogg|opus|webm|mp4)$/i.test(afterHyphen) ||
        /^(?:m4a|mp3|wav|flac|aac|ogg|opus|webm|mp4)$/i.test(afterHyphen);

      if (isRipperSuffix) {
        trackTitle = fixMojibake(parts[0].trim());
      } else if (!isSuffixOnly) {
        if (!artistName || isMojibake(artistName)) {
          artistName = fixMojibake(parts[0].trim());
        }
        trackTitle = fixMojibake(afterHyphen);
      }
    }
  }

  const uploaderUsername = fixMojibake(item.user?.username || '').trim();

  if (!artistName || isMojibake(artistName)) {
    artistName = uploaderUsername || 'Unknown Artist';
  }

  artistName = fixMojibake(artistName);

  // Verify whether the SoundCloud uploader is actually the artist
  // (prevents third-party reposter channels from masquerading as the artist)
  const isUploaderTheArtist = Boolean(
    uploaderUsername &&
    artistName &&
    (normalizeText(uploaderUsername) === normalizeText(artistName) ||
      isArtistMatch(
        { user: { username: uploaderUsername }, artist: uploaderUsername },
        artistName,
      )),
  );

  // Convert thumbnail to HD 500x500
  const rawArtwork = item.artwork_url || (isUploaderTheArtist ? item.user?.avatar_url : '') || '';
  const hdArtwork = toSoundCloudHdCover(rawArtwork);
  const finalCover = hdArtwork || rawArtwork || '';

  const rawAlbumTitle =
    item.publisher_metadata?.album_title || item.publisher_metadata?.release_title || 'Single';
  const albumTitle = fixMojibake(rawAlbumTitle);

  return {
    id: item.id,
    title: trackTitle,
    duration: durationSec,
    preview: validTranscoding?.url || '',
    artist: {
      id:
        isUploaderTheArtist && item.user?.id
          ? `sc_art_${item.user.id}`
          : `sc_art_${artistName.toLowerCase().replace(/\s+/g, '_')}`,
      name: artistName,
      picture_medium: isUploaderTheArtist ? item.user?.avatar_url || '' : '',
      source: 'soundcloud',
    },
    album: {
      id: `sc_track_album_${item.id}`,
      title: albumTitle,
      cover: finalCover,
      cover_small: rawArtwork,
      cover_medium: finalCover,
      cover_big: finalCover,
      cover_xl: finalCover,
    },
    cover_url: finalCover,
    genre: typeof item.genre === 'string' ? fixMojibake(item.genre) : '',
    tags: parseSoundCloudTags(item.tag_list),
    resolvedStreamUrl: '', // Resolved instantly when played
    ...(unsupportedOnly ? { playbackUnavailable: true } : {}),
    source: 'soundcloud',
  };
}
