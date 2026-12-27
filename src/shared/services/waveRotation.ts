import type { Track, WaveMood } from '../types/index.ts';
import { createWaveShowMatcher, readWaveArtistKeys } from '../utils/waveIdentity.ts';
import { waveMusicProfile } from '../utils/waveMusicProfile.ts';
import type { StyleBias } from './waveListeningBias.ts';
import type { BeatFeatures } from '../compute/beatFeatures.ts';

const day = 86400000;
export type Feature = Pick<
  NonNullable<ReturnType<BeatFeatures['read']>>,
  'bpm' | 'energy' | 'seconds'
> &
  Partial<NonNullable<ReturnType<BeatFeatures['read']>>>;
type Rating = {
  value: number;
  at: number;
  skips: number;
  lastPlay?: number;
  period?: number;
  repeats?: number;
};
export type RecordData = {
  evidence?: {
    revision: number;
    at: number;
    lastPlay?: number;
    styles: string[];
    plays: number[];
    count: number;
    explicit: boolean;
  };
  recordingId?: string;
  features?: Feature;
  until?: number;
  blocked?: WaveMood[];
  ratings?: Partial<Record<WaveMood, Rating>>;
};

export const listeningPeriod = (stamp: number) => Math.floor(new Date(stamp).getHours() / 6);

// Keep transitions a tie-breaker. Tempo estimates can be off by a factor of two.
export function transitionCost(a?: Feature, b?: Feature) {
  if (!a || !b || !(a.seconds >= 12 && b.seconds >= 12)) return 0;
  const octaves = a.bpm > 0 && b.bpm > 0 ? Math.log2(a.bpm / b.bpm) : 0;
  let cost = Math.abs(a.energy - b.energy) * 1.5 + Math.abs(octaves - Math.round(octaves));
  for (const key of [
    'bass',
    'brightness',
    'rhythm',
    'mid',
    'treble',
    'dynamicRangeDb',
    'instrumentalHint',
  ] as const) {
    const x = a[key],
      y = b[key];
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x + y)) continue;
    cost +=
      Math.min(1, Math.abs(x - y) / (key === 'dynamicRangeDb' ? 24 : 1)) *
      (key === 'instrumentalHint' ? 0.1 : 0.35);
  }
  return Number.isFinite(cost) ? Math.min(2, cost) : 0;
}

function listeningScore(row: RecordData, mood: WaveMood, now: number) {
  const e = row.evidence;
  if (!e) return 0;
  const plays = Array.isArray(e.plays) ? e.plays.filter((t) => now >= t && now - t < 7 * day) : [];
  const fatigue = plays.slice(2).reduce((sum, t) => sum + 1 - (now - t) / (7 * day), 0);
  const age = (now - (e.lastPlay ?? e.at)) / day;
  const oldFavourite =
    mood !== 'discover' && age >= 30 && age <= 365 && e.count >= 3 && !row.ratings?.[mood]?.skips;
  return (
    (oldFavourite ? 1.2 : 0) +
    (e.explicit ? 0.65 * Math.pow(0.5, Math.max(0, now - e.at) / (60 * day)) : 0) -
    Math.min(4, fatigue * 1.35)
  );
}

function score(
  data: RecordData,
  mood: WaveMood,
  metadataEnergy: number,
  now: number,
  period: number,
) {
  const r = data.ratings?.[mood];
  const affinity = r
    ? (r.value - Math.log1p(r.skips)) * Math.pow(0.5, Math.max(0, now - r.at) / (14 * day))
    : 0;
  const direction = mood === 'energy' ? 1 : mood === 'chill' ? -1 : 0;
  const energy = Number.isFinite(data.features?.energy)
    ? (data.features!.energy - 0.5) * 3
    : metadataEnergy * 0.45;
  // Give a small lift only to proven favourites, never to a recently skipped track.
  if (!r || r.skips || r.value <= 0) return affinity + direction * energy;
  const ageDays = (now - (r.lastPlay ?? r.at)) / day;
  const routine = r.period === period && (r.repeats ?? 0) >= 2 && ageDays <= 30;
  const rediscover = ageDays >= 21 && ageDays <= 180 && r.value >= 0.65 && mood !== 'discover';
  return affinity + direction * energy + (routine ? 0.45 : rediscover ? 0.5 : 0);
}
// Slots are already eligible. Return exactly one song per slot, never replacing
// an existing manual entry, the playing track or an announced recommendation.
export function orderWaveSlots(
  read: (track: Track) => RecordData,
  now: number,
  queue: Track[],
  slots: number[],
  mood: WaveMood,
  previous: Track[] = [],
  openings: Track[] = [],
  bias?: StyleBias,
) {
  const list = slots.map((index) => queue[index]);
  if (list.length < 2) return list;
  const period = listeningPeriod(now);
  const spacing = list.length >= 16 ? 9 : 6;
  const history = previous.slice(-spacing);
  const context = new Set(history);
  for (const index of slots)
    for (let i = Math.max(0, index - spacing); i <= Math.min(queue.length - 1, index + 1); i++)
      context.add(queue[i]);
  const tracks = [...context];
  const artists = readWaveArtistKeys(tracks);
  const recent = openings.slice(-40);
  // Only the first five slots use opening history, with 16 candidates per slot.
  const recentStarts = new Map<Track, number>();
  if (recent.length) {
    const match = createWaveShowMatcher(recent);
    for (const track of list.slice(0, 20)) {
      const position = match(track);
      if (position >= 0) recentStarts.set(track, recent.length - 1 - position);
    }
  }
  const details = new Map(
    tracks.map((track, i) => {
      const row = read(track);
      const profile = waveMusicProfile(track);
      const age = recentStarts.get(track);
      const weights = [...profile.styles].map((style) => bias?.styles.get(style) ?? 0);
      const preference = Math.min(0, ...weights) * 3 + Math.max(0, ...weights) * 2;
      return [
        track,
        {
          artists: artists[i],
          features: row.features,
          styles: profile.styles,
          score:
            score(row, mood, profile.energy, now, period) +
            listeningScore(row, mood, now) +
            preference -
            0.5 * transitionCost(bias?.sound, row.features),
          repeat: age === undefined ? 0 : age < 5 ? 7 : 2 * (1 - age / 40),
        },
      ];
    }),
  );
  const chosen = new Map<number, Track>();
  for (const [i, slot] of slots.entries()) {
    const nearby = new Map<string, number>();
    for (let gap = spacing - 1; gap > 0; gap--) {
      const index = slot - gap;
      const track =
        index < 0 ? history[history.length + index] : (chosen.get(index) ?? queue[index]);
      if (track)
        for (const artist of details.get(track)!.artists)
          nearby.set(artist, gap === 1 ? 16 : spacing - gap + 1);
    }
    const last = chosen.get(slot - 1) ?? queue[slot - 1] ?? history[history.length - 1];
    const before = last && details.get(last);
    const after = slots[i + 1] === slot + 1 ? undefined : details.get(queue[slot + 1]);
    if (after) for (const artist of after.artists) nearby.set(artist, 12);
    let best = i,
      high = -Infinity;
    for (let j = i; j < Math.min(i + 16, list.length); j++) {
      const t = list[j];
      // Preserve mood evidence. Other group changes cost score instead of
      // pinning a genre to a predetermined position.
      const sameGroup = t.waveModeGroup === list[i].waveModeGroup;
      if (
        !sameGroup &&
        (t.waveModeGroup === 'outside' ||
          ((mood === 'energy' || mood === 'chill') && t.waveModeGroup === 'unknown'))
      )
        continue;
      const candidate = details.get(t)!;
      let fatigue = 0;
      if (
        last?.source &&
        last.source === t.source &&
        (chosen.get(slot - 2) ?? queue[slot - 2])?.source === t.source
      )
        fatigue = 2.2;
      for (const artist of candidate.artists) fatigue = Math.max(fatigue, nearby.get(artist) || 0);
      let styleBonus = 0;
      if (before && mood !== 'discover')
        for (const style of candidate.styles)
          if (before.styles.has(style)) {
            styleBonus = mood === 'mix' ? 0.18 : 0.38;
            break;
          }
      const rank =
        candidate.score -
        (sameGroup ? 0 : 1.6) +
        styleBonus -
        transitionCost(before?.features, candidate.features) -
        (i < 5 ? candidate.repeat : 0) -
        (j - i) * 0.32 -
        fatigue;
      if (rank > high) {
        high = rank;
        best = j;
      }
    }
    const [winner] = list.splice(best, 1);
    list.splice(i, 0, winner);
    chosen.set(slot, winner);
  }
  // Greedy ranking can use up all the other artists before the end of a batch.
  // A local swap is safe only when both new positions have distinct neighbours.
  const at = (index: number) =>
    index < 0 ? history[history.length - 1] : (chosen.get(index) ?? queue[index]);
  function clashes(slot: number, track: Track, from?: number) {
    const keys = details.get(track)!.artists;
    const overlaps = (index: number) => {
      const neighbour = at(index === from ? slot : index);
      return neighbour && details.get(neighbour)!.artists.some((key) => keys.includes(key));
    };
    return overlaps(slot - 1) || overlaps(slot + 1);
  }
  repair: for (const [i, slot] of slots.entries()) {
    const current = list[i];
    if (!clashes(slot, current)) continue;
    for (let gap = 1; gap < Math.min(16, list.length); gap++) {
      for (const j of [i + gap, i - gap]) {
        const other = list[j];
        if (!other || current.waveModeGroup !== other.waveModeGroup) continue;
        // Never promote a recent opening over a fresher choice.
        if (recent.length && Math.min(i, j) < 5) {
          const earlier = details.get(list[Math.min(i, j)])!;
          const later = details.get(list[Math.max(i, j)])!;
          if (later.repeat > earlier.repeat) continue;
        }
        if (clashes(slot, other, slots[j]) || clashes(slots[j], current, slot)) continue;
        chosen.set(slot, other);
        chosen.set(slots[j], current);
        list[i] = other;
        list[j] = current;
        continue repair;
      }
    }
  }
  // The worker ranks each batch separately. Spread a reserve through the
  // remaining queue, counting the fixed prefix and never moving manual slots.
  if (list.length >= 4 && list.every((t) => t.waveModeGroup && t.source)) {
    const sources = new Set(list.map((t) => t.source));
    if (sources.size === 2) {
      const source = list[0].source;
      const protectedTracks = queue.slice(Math.max(0, slots[0] - 5), slots[0]);
      const total = [...protectedTracks, ...list];
      const share = total.filter((t) => t.source === source).length / total.length;
      let used = protectedTracks.filter((t) => t.source === source).length;
      const last = protectedTracks.slice(-2);
      for (let i = 0; i < list.length; i++) {
        const preferred = (protectedTracks.length + i + 1) * share - used >= 0.5;
        const repeat =
          share >= 1 / 3 &&
          share <= 2 / 3 &&
          last.length >= 2 &&
          last.every((t) => t.source === list[i].source);
        if (
          (i > 0 || protectedTracks.length) &&
          (repeat || preferred !== (list[i].source === source))
        ) {
          const overlaps = (a: Track, b: Track | undefined) =>
            b && details.get(a)!.artists.some((key) => details.get(b)?.artists.includes(key));
          const previous = slots[i - 1] === slots[i] - 1 ? list[i - 1] : queue[slots[i] - 1];
          for (let j = i + 1; j < Math.min(i + 24, list.length); j++) {
            const other = list[j];
            if (other.source === list[i].source || other.waveModeGroup === 'outside') continue;
            if (i < 5 && details.get(other)!.repeat > details.get(list[i])!.repeat) continue;
            if (slots[j] - slots[i] !== j - i) break;
            const after = slots[j + 1] === slots[j] + 1 ? list[j + 1] : queue[slots[j] + 1];
            if (
              overlaps(other, previous) ||
              overlaps(other, list[i]) ||
              overlaps(list[j - 1], after)
            )
              continue;
            list.splice(i, 0, ...list.splice(j, 1));
            break;
          }
        }
        used += Number(list[i].source === source);
        last.push(list[i]);
        if (last.length > 2) last.shift();
      }
    }
  }
  return list;
}
