import type { Genre, Track } from '../types/index.ts';

type SoundCloudChart = 'hip-hop' | 'electronic' | 'pop' | 'rock' | 'r-b' | 'folk';

interface GenreSearchConfig {
  name: string;
  photo: string;
  soundCloudSlug?: string;
  /** Published Music Charts playlist; its scope may be broader than this genre. */
  soundCloudChart?: SoundCloudChart;
  queries: string[];
  tags: string[];
}

const GENRE_SEARCH: Record<string, GenreSearchConfig> = {
  '1': {
    name: 'Phonk & Drift',
    photo: '1511671782779-c97d3d27a1d4',
    queries: ['phonk', 'drift phonk'],
    tags: ['phonk', 'drift phonk', 'cowbell'],
  },
  '2': {
    name: 'Hip-Hop & Rap',
    photo: '1509198397868-475647b2a1e5',
    soundCloudSlug: 'hiphoprap',
    soundCloudChart: 'hip-hop',
    queries: ['hip hop', 'rap'],
    tags: ['hip hop', 'hip-hop', 'rap'],
  },
  '3': {
    name: 'Русский Рэп & Хип-Хоп',
    photo: '1571266028243-3716f02d2d2e',
    queries: ['русский рэп', 'russian rap'],
    tags: ['русский рэп', 'russian rap', 'russian hip hop', 'рэп на русском'],
  },
  '4': {
    name: 'Hyperpop & Glitchcore',
    photo: '1508700115892-45ecd05ae2ad',
    queries: ['hyperpop', 'glitchcore'],
    tags: ['hyperpop', 'glitchcore', 'glitch core'],
  },
  '5': {
    name: 'Dance & EDM',
    photo: '1470225620780-dba8ba36b745',
    soundCloudSlug: 'danceedm',
    soundCloudChart: 'electronic',
    queries: ['edm', 'dance'],
    tags: ['edm', 'dance', 'electronic dance'],
  },
  '6': {
    name: 'Поп-музыка',
    photo: '1514525253161-7a46d19cd819',
    soundCloudSlug: 'pop',
    soundCloudChart: 'pop',
    queries: ['pop music'],
    tags: ['pop', 'pop music'],
  },
  '7': {
    name: 'Русская Поп-музыка',
    photo: '1516450360452-9312f5e86fc7',
    queries: ['русская поп музыка', 'russian pop'],
    tags: ['русская поп', 'russian pop', 'русская поп-музыка'],
  },
  '8': {
    name: 'Рок & Альтернатива',
    photo: '1498038432885-c6f3f1b912ee',
    soundCloudSlug: 'alternativerock',
    soundCloudChart: 'rock',
    queries: ['alternative rock'],
    tags: ['alternative rock', 'alt rock', 'alternative rock music'],
  },
  '9': {
    name: 'Русский Рок',
    photo: '1464375117522-1311d6a5b81f',
    queries: ['русский рок', 'russian rock'],
    tags: ['русский рок', 'russian rock', 'русский альтернативный рок'],
  },
  '10': {
    name: 'Метал & Кор',
    photo: '1511671782779-c97d3d27a1d4',
    soundCloudSlug: 'metal',
    soundCloudChart: 'rock',
    queries: ['metal', 'metalcore'],
    tags: ['metal', 'metalcore', 'heavy metal'],
  },
  '11': {
    name: 'Lo-Fi Beats & Chill',
    photo: '1518609878373-06d740f60d8b',
    queries: ['lofi', 'lo fi beats'],
    tags: ['lofi', 'lo-fi', 'lo fi', 'chillhop'],
  },
  '12': {
    name: 'House & Deep House',
    photo: '1516450360452-9312f5e86fc7',
    soundCloudSlug: 'deephouse',
    soundCloudChart: 'electronic',
    queries: ['deep house'],
    tags: ['deep house', 'deephouse'],
  },
  '13': {
    name: 'Techno & Rave',
    photo: '1509198397868-475647b2a1e5',
    soundCloudSlug: 'techno',
    soundCloudChart: 'electronic',
    queries: ['techno'],
    tags: ['techno'],
  },
  '14': {
    name: 'Synthwave & 80s',
    photo: '1508700115892-45ecd05ae2ad',
    queries: ['synthwave', 'retrowave'],
    tags: ['synthwave', 'retrowave', 'synth wave'],
  },
  '15': {
    name: 'Инди & Пост-панк',
    photo: '1511671782779-c97d3d27a1d4',
    soundCloudSlug: 'indie',
    soundCloudChart: 'rock',
    queries: ['indie rock', 'post punk'],
    tags: ['indie rock', 'post punk', 'post-punk', 'инди рок'],
  },
  '16': {
    name: 'Russian Doomer & Тоска',
    photo: '1571266028243-3716f02d2d2e',
    queries: ['russian doomer', 'русский пост панк'],
    tags: ['russian doomer', 'doomer', 'русский пост панк', 'пост-панк'],
  },
  '17': {
    name: 'R&B & Soul',
    photo: '1445985543468-39086c88ff67',
    soundCloudSlug: 'rbsoul',
    soundCloudChart: 'r-b',
    queries: ['r&b', 'soul'],
    tags: ['r&b', 'rnb', 'soul', 'rhythm and blues'],
  },
  '18': {
    name: 'Trap & Drill',
    photo: '1514525253161-7a46d19cd819',
    soundCloudSlug: 'trap',
    soundCloudChart: 'hip-hop',
    queries: ['trap', 'drill rap'],
    tags: ['trap', 'drill'],
  },
  '19': {
    name: 'K-Pop & Asian Pop',
    photo: '1508700115892-45ecd05ae2ad',
    queries: ['kpop', 'k-pop'],
    tags: ['kpop', 'k-pop', 'korean pop'],
  },
  '20': {
    name: 'Drum & Bass / Jungle',
    photo: '1470225620780-dba8ba36b745',
    soundCloudSlug: 'drumbass',
    soundCloudChart: 'electronic',
    queries: ['drum and bass', 'jungle'],
    tags: ['drum and bass', 'drum & bass', 'dnb', 'jungle'],
  },
  '21': {
    name: 'Cyberpunk & Midtempo',
    photo: '1518609878373-06d740f60d8b',
    queries: ['cyberpunk music', 'midtempo'],
    tags: ['cyberpunk', 'midtempo'],
  },
  '22': {
    name: 'Акустика & Инди-фолк',
    photo: '1498038432885-c6f3f1b912ee',
    soundCloudSlug: 'folksingersongwriter',
    soundCloudChart: 'folk',
    queries: ['indie folk', 'acoustic folk'],
    tags: ['indie folk', 'folk', 'acoustic'],
  },
  '23': {
    name: 'Dubstep & Bass Drop',
    photo: '1470225620780-dba8ba36b745',
    soundCloudSlug: 'dubstep',
    soundCloudChart: 'electronic',
    queries: ['dubstep'],
    tags: ['dubstep'],
  },
  '24': {
    name: 'Jazz & Smooth Blues',
    photo: '1511671782779-c97d3d27a1d4',
    soundCloudSlug: 'jazzblues',
    queries: ['jazz', 'blues'],
    tags: ['jazz', 'blues'],
  },
  '25': {
    name: 'Неоклассика & Piano',
    photo: '1518609878373-06d740f60d8b',
    soundCloudSlug: 'classical',
    queries: ['neoclassical piano', 'modern classical'],
    tags: ['neoclassical', 'neo classical', 'classical piano'],
  },
  '26': {
    name: 'Reggae & Dub Roots',
    photo: '1509198397868-475647b2a1e5',
    soundCloudSlug: 'reggae',
    queries: ['reggae', 'dub roots'],
    tags: ['reggae', 'dub'],
  },
  '27': {
    name: 'Hardstyle & Rawstyle',
    photo: '1470225620780-dba8ba36b745',
    queries: ['hardstyle', 'rawstyle'],
    tags: ['hardstyle', 'rawstyle'],
  },
  '28': {
    name: 'Punk Rock & Поп-панк',
    photo: '1498038432885-c6f3f1b912ee',
    queries: ['punk rock', 'pop punk'],
    tags: ['punk rock', 'pop punk', 'punk'],
  },
  '29': {
    name: 'Witch House & Darkwave',
    photo: '1518609878373-06d740f60d8b',
    queries: ['witch house', 'darkwave'],
    tags: ['witch house', 'darkwave'],
  },
  '30': {
    name: 'Cloud Rap & Sad Trap',
    photo: '1514525253161-7a46d19cd819',
    queries: ['cloud rap', 'sad trap'],
    tags: ['cloud rap', 'emo rap', 'sad rap'],
  },
  '31': {
    name: 'Shoegaze & Dream Pop',
    photo: '1511671782779-c97d3d27a1d4',
    queries: ['shoegaze', 'dream pop'],
    tags: ['shoegaze', 'dream pop'],
  },
  '32': {
    name: 'Eurodance 90s',
    photo: '1516450360452-9312f5e86fc7',
    queries: ['eurodance', '90s dance'],
    tags: ['eurodance', '90s dance'],
  },
};

export function listGenres(): Genre[] {
  return Object.entries(GENRE_SEARCH).map(([id, { name, photo }]) => {
    const url = 'https://images.unsplash.com/photo-' + photo;
    return {
      id: Number(id),
      name,
      picture_medium: url + '?w=500&q=80',
      picture_big: url + '?w=800&q=80',
    };
  });
}

export function getGenreSearchConfig(id: number | string): GenreSearchConfig | undefined {
  return Object.prototype.hasOwnProperty.call(GENRE_SEARCH, id)
    ? GENRE_SEARCH[String(id)]
    : undefined;
}

function normalizeTag(value: string): string {
  return value
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/** Only match explicit SoundCloud genre/tag metadata, never a title or artist name. */
export function trackHasGenreTag(track: Track, genreId: number | string): boolean {
  const config = getGenreSearchConfig(genreId);
  if (!config) return false;

  const metadata = [track.genre || '', ...(track.tags || [])].map(normalizeTag).filter(Boolean);
  return config.tags.some((tag) => {
    const normalized = normalizeTag(tag);
    return metadata.some(
      (value) => value === normalized || ` ${value} `.includes(` ${normalized} `),
    );
  });
}
