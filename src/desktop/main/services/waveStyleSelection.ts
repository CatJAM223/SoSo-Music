import type { Track, WaveMood } from '../../../shared/types/index.ts';
import { waveMusicProfile, WAVE_STYLES } from '../../../shared/utils/waveMusicProfile.ts';
import { getGenreSearchConfig, listGenres } from '../../../shared/utils/genreSearch.ts';

const vocabulary = new Map(WAVE_STYLES.map((style) => [style, waveMusicProfile({ genre: style })]));
// Only real catalog tags and recognized classifications become search terms.
// Taxonomy overlap is a weak prior when the listener has no co-listening data.
const tags = listGenres().map(
  ({ id }) => waveMusicProfile({ tags: getGenreSearchConfig(id)?.tags }).styles,
);
function relation(a: string, b: string) {
  if (a === b) return 1;
  const small = a.length < b.length ? a : b,
    large = small === a ? b : a;
  if ((' ' + large + ' ').includes(' ' + small + ' ')) return small.length / large.length;
  return tags.some((set) => set.has(a) && set.has(b)) ? 0.35 : 0;
}

export function selectStyles(
  mood: WaveMood,
  genres: readonly string[],
  seeds: readonly Track[],
  bias: readonly [string, number][] = [],
  exposed: readonly Track[] = [],
  random = Math.random,
) {
  const direction = mood === 'energy' ? 1 : mood === 'chill' ? -1 : 0;
  const weights = new Map<string, number>();
  const add = (style: string, value: number) => {
    if (vocabulary.has(style)) weights.set(style, (weights.get(style) ?? 0) + value);
  };
  const adjustment = new Map(bias);
  // The listening bias already includes library share. Retain a weak prior as reactions fade.
  genres.forEach((g, i) => add(g, (adjustment.has(g) ? 0.1 : 1) / (i + 1)));
  const profiles = seeds.map((track) => ({
    styles: waveMusicProfile(track).styles,
    weight: track.waveSeedWeight ?? 1,
  }));
  for (const row of profiles)
    for (const key of row.styles) add(key, row.weight / Math.sqrt(row.styles.size));
  for (const [key, value] of bias) if (value > 0) add(key, value);
  const seen = new Map<string, number>();
  for (const t of exposed)
    for (const key of waveMusicProfile(t).styles) seen.set(key, 1 + (seen.get(key) ?? 0));
  const max = Math.max(1, ...weights.values());
  const styles = new Set(weights.keys());
  const nearby = new Set<string>();
  const ranked = Array.from(vocabulary, ([key, profile]) => {
    const strength = (weights.get(key) ?? 0) / max;
    let proximity = 0;
    for (const [other, w] of weights)
      if (other !== key) proximity = Math.max(proximity, (relation(key, other) * w) / max);
    // Multiple tags on a listener's recordings link otherwise independent styles.
    let paired = 0,
      support = 0;
    for (const row of profiles)
      if (row.styles.has(key)) {
        support += row.weight;
        for (const other of row.styles)
          if (other !== key) paired += (row.weight * (weights.get(other) ?? 0)) / max;
      }
    proximity += paired / (1 + support);
    if (!styles.has(key) && proximity > 0) nearby.add(key);
    const reaction = adjustment.get(key) ?? 0;
    const fit = direction * profile.energy;
    const interest =
      (mood === 'discover' ? 0.45 : 1) * strength +
      proximity +
      (mood === 'discover' && nearby.has(key) ? 0.6 : 0);
    const score = interest + reaction * 1.6 - 0.3 * Math.log1p(seen.get(key) ?? 0) + random() * 0.1;
    return { key, score, fit, related: interest > 0 };
  }).sort((a, b) => b.score - a.score);
  const eligible = ranked.filter((x) => !direction || x.fit > 0);
  // Cold starts sample distinct musical directions before close variants.
  if (!styles.size) {
    const selected: string[] = [];
    for (let i = 0; i < Math.min(8, eligible.length); i++) {
      let best = i,
        high = -Infinity;
      for (let j = i; j < eligible.length; j++) {
        const row = eligible[j];
        const score = row.score - Math.max(0, ...selected.map((key) => relation(row.key, key)));
        if (score > high) {
          best = j;
          high = score;
        }
      }
      eligible.splice(i, 0, ...eligible.splice(best, 1));
      selected.push(eligible[i].key);
    }
  }
  const familiar = eligible.filter((x) => styles.has(x.key));
  const related = eligible.filter((x) => x.related);
  const anchors = ranked.filter((x) => styles.has(x.key));
  // Explore when the best personal option scores below unfamiliar candidates.
  // Decay or subsequent positive feedback can restore its rank immediately.
  const focus = direction || mood === 'default' ? familiar : related;
  const preferred = focus.length ? focus : related;
  const base = preferred.length && preferred[0].score >= 0 ? preferred : eligible;
  const ordered = base.map((x) => x.key);
  const focused = direction && !related.length && anchors.length && anchors[0].score >= 0;
  const queries = focused
    ? anchors.slice(0, 2).map((x) => (direction > 0 ? 'energetic ' : 'chill ') + x.key)
    : !direction && !styles.size
      ? []
      : ordered.slice(0, 2);
  const reserve = eligible.filter((x) => !queries.includes(x.key)).map((x) => x.key);
  return { styles, nearby, queries, ordered, reserve, preferred: familiar.map((x) => x.key) };
}
