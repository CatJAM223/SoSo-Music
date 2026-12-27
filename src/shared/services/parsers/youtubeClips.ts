import { isTitleMatch } from '../../utils/artistParser.ts';
import { isValidYouTubeVideoId } from './youtubeMusicParser.ts';

const negativeKeywords = [
  'караоке',
  'karaoke',
  'minus',
  'минус',
  'минусовка',
  'instrumental',
  'инструментал',
  'guitar tab',
  'табы',
  'аккорды',
  'chords',
  'разбор',
  'tutorial',
  'как играть',
  'cover',
  'кавер',
  'reaction',
  'реакция',
  'remix',
  'ремикс',
  'bass boosted',
  'slowed',
  'reverb',
  '10 hours',
  '1 час',
  '10 часов',
  'hour loop',
  'speed up',
  'audio',
  'аудио',
  'lyric',
  'lyrics',
  'текст песни',
  'слова песни',
  'live',
  'концерт',
  'живой звук',
  'выступление',
  'acoustic version',
];

export function clipTitle(title: string): string {
  return (title || '').replace(/\([^)]*\)|\[[^\]]*\]/g, '').trim();
}

function words(value: string) {
  return (
    ' ' +
    value
      .toLocaleLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim() +
    ' '
  );
}

function matchesSong(target: string) {
  const title = words(target);
  const excluded = negativeKeywords.map(words).filter((phrase) => !title.includes(phrase));
  return (candidate: string) => {
    const normalized = words(candidate);
    return (
      !excluded.some((phrase) => normalized.includes(phrase)) && isTitleMatch(candidate, target)
    );
  };
}

// A malformed shelf or row must not discard the other search results.
function field(value: unknown, ...path: (string | number)[]): unknown {
  for (const key of path) {
    if (!value || typeof value !== 'object') return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}
function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function selectDataApiClip(response: unknown, artist: string, title: string): string | null {
  const matches = matchesSong(title);
  const artistName = artist.toLowerCase();
  let selected: string | null = null;
  let best = -1;
  for (const item of list(field(response, 'items'))) {
    const id = field(item, 'id', 'videoId');
    const name = text(field(item, 'snippet', 'title')).toLowerCase();
    if (!isValidYouTubeVideoId(id) || !matches(name)) continue;
    const channel = text(field(item, 'snippet', 'channelTitle')).toLowerCase();
    // Data API results lack the official music video flag from YouTube Music.
    if (
      !/\bofficial\b|\bmusic video\b|клип/.test(name) &&
      !/\bvevo\b|\bofficial\b|\brecords\b/.test(channel)
    )
      continue;

    let score = artistName && channel.includes(artistName) ? 50 : 0;
    if (/vevo|official|records/.test(channel)) score += 30;
    if (/official music video|official video/.test(name)) score += 40;
    else if (/клип|music video/.test(name)) score += 25;
    else if (name.includes('official')) score += 15;
    if (score > best) {
      selected = id;
      best = score;
    }
  }
  return selected;
}

function verifiedArtist(row: unknown): boolean {
  return (
    list(field(row, 'ownerBadges')).some((badge) => {
      const renderer = field(badge, 'metadataBadgeRenderer');
      const style = field(renderer, 'style');
      const icon = field(renderer, 'icon', 'iconType');
      return (
        style === 'BADGE_STYLE_TYPE_VERIFIED_ARTIST' ||
        style === 'BADGE_STYLE_TYPE_VERIFIED' ||
        icon === 'OFFICIAL_ARTIST_BADGE' ||
        icon === 'CHECK_CIRCLE_THIN' ||
        icon === 'CHECK_CIRCLE_FILLED'
      );
    }) ||
    list(field(row, 'badges')).some((badge) => {
      const label =
        text(
          field(
            badge,
            'musicInlineBadgeRenderer',
            'accessibilityData',
            'accessibilityData',
            'label',
          ),
        ) || text(field(badge, 'badgeRenderer', 'label'));
      return /official|подтвержден|артист/i.test(label);
    })
  );
}

function column(row: unknown, index: number) {
  return list(
    field(row, 'flexColumns', index, 'musicResponsiveListItemFlexColumnRenderer', 'text', 'runs'),
  );
}

export function selectMusicClip(response: unknown, artist: string, title: string): string | null {
  const matches = matchesSong(title);
  const artistName = artist.toLowerCase();
  const normalizedTitle = title.toLowerCase().replace(/[^a-z0-9а-яё]/g, '');
  const shelves = list(
    field(
      response,
      'contents',
      'tabbedSearchResultsRenderer',
      'tabs',
      0,
      'tabRenderer',
      'content',
      'sectionListRenderer',
      'contents',
    ),
  );
  let selected: string | null = null;
  let best = -1;
  for (const shelf of shelves) {
    for (const item of list(field(shelf, 'musicShelfRenderer', 'contents'))) {
      const row = field(item, 'musicResponsiveListItemRenderer');
      const heading = column(row, 0)[0];
      const endpoint =
        field(heading, 'navigationEndpoint', 'watchEndpoint') ||
        field(
          row,
          'overlay',
          'musicItemThumbnailOverlayRenderer',
          'content',
          'musicPlayButtonRenderer',
          'playNavigationEndpoint',
          'watchEndpoint',
        ) ||
        field(row, 'navigationEndpoint', 'watchEndpoint');
      const id =
        field(row, 'playlistItemData', 'videoId') ||
        field(endpoint, 'videoId') ||
        field(row, 'videoId') ||
        field(row, 'doubleTapCommand', 'watchEndpoint', 'videoId');
      if (!isValidYouTubeVideoId(id)) continue;
      const type = field(
        endpoint,
        'watchEndpointMusicSupportedConfigs',
        'watchEndpointMusicConfig',
        'musicVideoType',
      );
      if (type === 'MUSIC_VIDEO_TYPE_ATV') continue;
      const name = (
        text(field(heading, 'text')) || text(field(row, 'title', 'runs', 0, 'text'))
      ).toLowerCase();
      if (!matches(name)) continue;

      const official = type === 'MUSIC_VIDEO_TYPE_OMV';
      const verified = verifiedArtist(row);
      const channel = column(row, 1)
        .map((run) => text(field(run, 'text')))
        .join(' ')
        .toLowerCase();
      const sameArtist = artistName && channel.includes(artistName);
      const explicit = /official|клип|music video/.test(name);
      if (!official && !(sameArtist && (verified || explicit))) continue;

      let score = official ? 100 : 0;
      if (verified) score += 40;
      if (sameArtist) score += 30;
      if (explicit) score += 20;
      if (name.includes('клип')) score += 10;
      if (name.includes('video')) score += 5;
      const normalized = name.replace(/[^a-z0-9а-яё]/g, '');
      if (normalized === normalizedTitle) score += 25;
      else if (normalized.includes(normalizedTitle)) score += 10;

      if (score > best) {
        best = score;
        selected = id;
      }
    }
  }
  return selected;
}
