import type { Track, WaveMood } from '../types/index.ts';
import { createWaveShowMatcher, readWaveArtistKeys } from '../utils/waveIdentity.ts';
import { waveMusicProfile } from '../utils/waveMusicProfile.ts';

const day = 86400000;
export type Feature = { bpm: number; energy: number; seconds: number };
type Rating = {
  value: number;
  at: number;
  skips: number;
  lastPlay?: number;
  period?: number;
  repeats?: number;
};
export type RecordData = {
  recordingId?: string;
  features?: Feature;
  until?: number;
  blocked?: WaveMood[];
  ratings?: Partial<Record<WaveMood, Rating>>;
};

export const listeningPeriod = (stamp: number) => Math.floor(new Date(stamp).getHours() / 6);

// Keep transitions a tie-breaker. Tempo estimates can be off by a factor of two.
function transitionCost(a?: Feature, b?: Feature) {
  if (!a || !b || !(a.seconds >= 12 && b.seconds >= 12)) return 0;
  const octaves = a.bpm > 0 && b.bpm > 0 ? Math.log2(a.bpm / b.bpm) : 0;
  return Math.min(1, Math.abs(a.energy - b.energy) + Math.abs(octaves - Math.round(octaves)));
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
    ? (r.value - r.skips * 0.65) * Math.pow(0.5, Math.max(0, now - r.at) / (14 * day))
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
) {
  const list = slots.map((index) => queue[index]);
  if (list.length < 2) return list;
  const period = listeningPeriod(now);
  const history = previous.slice(-5);
  const context = new Set(history);
  for (const index of slots)
    for (let i = Math.max(0, index - 5); i <= Math.min(queue.length - 1, index + 1); i++)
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
      return [
        track,
        {
          artists: artists[i],
          features: row.features,
          styles: profile.styles,
          score: score(row, mood, profile.energy, now, period),
          repeat: age === undefined ? 0 : age < 5 ? 7 : 2 * (1 - age / 40),
        },
      ];
    }),
  );
  const chosen = new Map<number, Track>();
  for (const [i, slot] of slots.entries()) {
    const nearby = new Map<string, number>();
    for (let gap = 5; gap > 0; gap--) {
      const index = slot - gap;
      const track =
        index < 0 ? history[history.length + index] : (chosen.get(index) ?? queue[index]);
      if (track)
        for (const artist of details.get(track)!.artists)
          nearby.set(artist, gap === 1 ? 12 : 6 - gap);
    }
    const last = chosen.get(slot - 1) ?? queue[slot - 1] ?? history[history.length - 1];
    const before = last && details.get(last);
    const after = slots[i + 1] === slot + 1 ? undefined : details.get(queue[slot + 1]);
    if (after) for (const artist of after.artists) nearby.set(artist, 12);
    let best = i,
      high = -Infinity;
    for (let j = i; j < Math.min(i + 16, list.length); j++) {
      const t = list[j];
      if (t.waveModeGroup !== list[i].waveModeGroup) continue;
      const candidate = details.get(t)!;
      let fatigue = 0;
      for (const artist of candidate.artists) fatigue = Math.max(fatigue, nearby.get(artist) || 0);
      let styleBonus = 0;
      if (before && mood !== 'discover')
        for (const style of candidate.styles)
          if (before.styles.has(style)) {
            styleBonus = mood === 'mix' ? 0.18 : 0.38;
            break;
          }
      const rank =
        candidate.score +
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
    // Move only within the group's slots, retaining the worker's relative order.
    const winner = list[best];
    for (let j = best - 1; j >= i; j--)
      if (list[j].waveModeGroup === winner.waveModeGroup) {
        list[best] = list[j];
        best = j;
      }
    list[i] = winner;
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
  return list;
}
