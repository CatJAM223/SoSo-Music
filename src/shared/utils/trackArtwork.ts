import { DEFAULT_COVER_SVG_DATA_URI } from './placeholder.ts';

export type ArtworkSource = {
  id?: unknown;
  track_deezer_id?: unknown;
  deezer_id?: unknown;
  cover_url?: unknown;
  cover?: unknown;
  artwork_url?: unknown;
  album?:
    | string
    | null
    | {
        title?: unknown;
        cover?: unknown;
        cover_medium?: unknown;
        cover_big?: unknown;
        cover_xl?: unknown;
        cover_small?: unknown;
      };
  artist?:
    | string
    | null
    | {
        name?: unknown;
        picture?: unknown;
        picture_medium?: unknown;
        picture_big?: unknown;
        picture_xl?: unknown;
      };
};

const MAX_ARTWORK_CANDIDATES = 10;
const SOUNDCLOUD_ARTWORK = /^https?:\/\/(?:[a-z\d-]+\.)*sndcdn\.com(?::\d+)?\//i;
const SOUNDCLOUD_SIZE = /-(?:t\d+x\d+|large|crop|small|badge)\.(?=[a-z\d]+$)/i;

export function resizeSoundCloudArtwork(url: string, size: 'large' | 't500x500'): string {
  if (!SOUNDCLOUD_ARTWORK.test(url)) return url;
  const end = url.search(/[?#]|$/);
  return url.slice(0, end).replace(SOUNDCLOUD_SIZE, `-${size}.`) + url.slice(end);
}

function artworkUrl(value: unknown): string {
  if (typeof value !== 'string') return '';
  const url = value.trim().replace(/^\/\//, 'https://');
  if (/unsplash\.com/i.test(url)) return '';
  if (SOUNDCLOUD_ARTWORK.test(url)) {
    if (/\/default_avatar(?:[-.]|$)/i.test(url)) return '';
    return url.replace(/^http:/i, 'https:');
  }
  return /^(?:https?:\/\/|data:image\/|blob:|media:\/\/|file:\/\/|\/(?!\/))/.test(url) ? url : '';
}

/** Keep real recording artwork ahead of artist portraits and local placeholders. */
export function trackArtworkCandidates(
  value?: unknown,
  size: 'default' | 'thumbnail' = 'default',
): string[] {
  if (!value || typeof value !== 'object') return [];
  const track = value as ArtworkSource;
  const album = typeof track.album === 'object' ? track.album : undefined,
    artist = typeof track.artist === 'object' ? track.artist : undefined;
  const recording = [
    album?.cover_medium,
    album?.cover_big,
    album?.cover,
    album?.cover_xl,
    album?.cover_small,
    track.cover_url,
    track.cover,
    track.artwork_url,
  ]
    .map(artworkUrl)
    .filter(Boolean);
  const urls = [...recording];
  const video = String(track.id || track.deezer_id || track.track_deezer_id || '').match(
    /^yt_([\w-]{11})$/,
  )?.[1];
  if (video)
    urls.push(
      `https://i.ytimg.com/vi/${video}/hqdefault.jpg`,
      `https://i.ytimg.com/vi/${video}/mqdefault.jpg`,
    );
  urls.push(
    ...[artist?.picture_medium, artist?.picture_big, artist?.picture_xl, artist?.picture]
      .map(artworkUrl)
      .filter(Boolean),
  );
  const sized = [...new Set(urls)].flatMap((url) => {
    if (SOUNDCLOUD_ARTWORK.test(url)) {
      const standard = resizeSoundCloudArtwork(url, 'large');
      const large = resizeSoundCloudArtwork(url, 't500x500');
      return size === 'thumbnail' ? [standard, url, large] : [large, url, standard];
    }
    if (size === 'thumbnail') {
      if (/^https?:\/\/[^/]+\.googleusercontent\.com\//i.test(url))
        return [url.replace(/=w\d+-h\d+[^?&]*/, '=w120-h120-l90-rj')];
      if (/^https?:\/\/i\.ytimg\.com\//i.test(url))
        return [url.replace(/\/(?:hqdefault|mqdefault|maxresdefault)\.jpg/, '/default.jpg')];
    }
    return [url];
  });
  return [...new Set(sized)].slice(0, MAX_ARTWORK_CANDIDATES);
}

/** Each failure advances once; exhausting the list ends at an offline placeholder. */
export function advanceTrackArtwork(
  image: HTMLImageElement,
  track: unknown,
  size: 'default' | 'thumbnail' = 'default',
): void {
  const current = image.getAttribute('src') || image.src;
  if (current === DEFAULT_COVER_SVG_DATA_URI) return;
  const urls = trackArtworkCandidates(track, size),
    index = urls.indexOf(current);
  image.src =
    index >= 0 ? urls[index + 1] || DEFAULT_COVER_SVG_DATA_URI : DEFAULT_COVER_SVG_DATA_URI;
}

/** Taste seeds may carry a bounded remote URL, never inline image data or audio URLs. */
export function waveSeedArtwork(track: unknown): { title: string; cover?: string } {
  const cover = trackArtworkCandidates(track).find(
    (url) => /^https:\/\//.test(url) && url.length <= 2048,
  );
  return { title: '', ...(cover ? { cover } : {}) };
}
