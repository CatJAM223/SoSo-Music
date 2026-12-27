import type { AutocompleteSuggestion, Track } from '../types/index.ts';
import { waveMusicProfile } from './waveMusicProfile.ts';

const clean = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim();
export type CatalogTaste = {
  seeds?: readonly Track[];
  artists?: readonly string[];
  disliked?: ReadonlySet<string>;
};

function affinity({ seeds = [], artists = [] }: CatalogTaste) {
  const credits = new Map<string, number>(),
    styles = new Map<string, number>();
  const ids = new Set<string>();
  const add = (map: Map<string, number>, key: string, w: number) => {
    if (key) map.set(key, (map.get(key) ?? 0) + w);
  };
  for (const name of artists) add(credits, clean(name), 1);
  for (const track of seeds) {
    const key = String(track.id);
    if (ids.has(key)) continue;
    ids.add(key);
    const weight = track.waveSeedWeight ?? 1;
    add(credits, clean(track.artist.name), weight);
    const tags = waveMusicProfile(track).styles;
    for (const tag of tags) add(styles, tag, weight / Math.sqrt(tags.size));
  }
  const scale = Math.max(1, ...styles.values());
  return (name: string, track?: Track) => {
    const artist = credits.get(clean(name)) ?? 0;
    let style = 0;
    if (track)
      for (const key of waveMusicProfile(track).styles)
        style = Math.max(style, (styles.get(key) ?? 0) / scale);
    return artist / (artist + 2) + style * 0.6;
  };
}

/** Keep the provider rank as a prior. Repeated artists have diminishing value. */
export function rankCatalog(
  tracks: readonly Track[],
  taste: CatalogTaste,
  limit: number,
  perArtist = Infinity,
) {
  const match = affinity(taste);
  const pool = tracks
    .filter((t) => !taste.disliked?.has(String(t.id)))
    .map((track, i) => ({
      track,
      artist: clean(track.artist.name),
      score: match(track.artist.name, track) + 1 / Math.sqrt(i + 2),
    }));
  const selected: Track[] = [];
  const counts = new Map<string, number>();
  while (pool.length && selected.length < limit) {
    let best = -1,
      high = -Infinity;
    for (const [i, row] of pool.entries()) {
      const count = counts.get(row.artist) ?? 0;
      if (count >= perArtist) continue;
      const value = row.score - 1.6 * count;
      if (value > high) {
        high = value;
        best = i;
      }
    }
    if (best < 0) break;
    const [winner] = pool.splice(best, 1);
    selected.push(winner.track);
    counts.set(winner.artist, 1 + (counts.get(winner.artist) ?? 0));
  }
  return selected;
}

/** Rank individual results across types. A literal title match outweighs familiarity. */
export function rankSuggestions(
  query: string,
  rows: readonly AutocompleteSuggestion[],
  taste: CatalogTaste = {},
  local?: ReadonlySet<AutocompleteSuggestion>,
) {
  const q = clean(query);
  const match = affinity(taste);
  const words = q.split(' ');
  const ranks = new Map<string, number>();
  return rows
    .map((item) => {
      const title = clean(item.title);
      const artist = item.type === 'artist' ? '' : clean(item.artist ?? '');
      const bucket = local ? (local.has(item) ? 'local' : 'catalog') : item.type;
      const rank = ranks.get(bucket) ?? 0;
      ranks.set(bucket, rank + 1);
      const full = artist + ' ' + title;
      const coverage = words.filter((w) => full.includes(w)).length / words.length;
      const exact = title === q || full === q || title + ' ' + artist === q;
      const relevance = exact ? 6 : title.startsWith(q) ? 3 : title.includes(q) ? 2 : 0;
      const personal = taste.disliked?.has(String(item.id))
        ? -1
        : match(artist || title, item.track);
      const score =
        relevance +
        coverage * 2 +
        personal +
        1 / Math.sqrt(1 + rank) +
        (local?.has(item) ? 0.35 : 0) -
        (item.type === 'track' && !item.track ? 2 : 0);
      return { item, score };
    })
    .sort((a, b) => b.score - a.score)
    .map((row) => row.item);
}
