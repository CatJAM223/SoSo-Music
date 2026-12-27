import type { Track, WaveMood } from '../types/index.ts';
import { waveMusicProfile } from '../utils/waveMusicProfile.ts';
import { recordingKey } from '../types/musicDomain.ts';
import type { RecordData, Feature } from './waveRotation.ts';

const day = 86400000;
type Signal = { id: string; at: number; styles: string[]; features?: Feature };
export type StyleBias = { styles: Map<string, number>; sound?: Feature };
const labels = (track: Track) => [...waveMusicProfile(track).styles].slice(0, 8);

/** Listening windows keep style counts local. Session reactions expire independently per mood. */
export function createListeningBias(clock: () => number) {
  let library: string[][] = [];
  let recent: Signal[] = [];
  let revision = 0;
  // At most one observation per recording per mode. Repeated clicks cannot
  // multiply a genre penalty. Session signals are never persisted.
  const reactions = new Map<WaveMood, (Signal & { value: number })[]>();
  function reset() {
    recent = [];
    reactions.clear();
  }
  function configure(tracks: readonly Track[], next: number) {
    if (revision !== next) reset();
    revision = next;
    library = tracks.slice(0, 256).map(labels);
  }
  function signal(track: Track, row: RecordData, mood: WaveMood, value: number, played: boolean) {
    const now = clock();
    const s: Signal = {
      id: recordingKey(track),
      at: now,
      styles: labels(track),
      features: row.features,
    };
    const history = (reactions.get(mood) ?? []).filter((t) => t.id !== s.id);
    reactions.set(mood, [...history.slice(-63), { ...s, value }]);
    if (value < 0) return;
    recent = [...recent.filter((t) => t.id !== s.id && now - t.at < 30 * 60000).slice(-11), s];
    const old = row.evidence?.revision === revision ? row.evidence : undefined;
    const plays = (Array.isArray(old?.plays) ? old.plays : []).filter(
      (t) => Number.isFinite(t) && now >= t && now - t < 7 * day,
    );
    if (played) plays.push(now);
    return {
      revision,
      styles: s.styles,
      at: now,
      plays: plays.slice(-10),
      lastPlay: played ? now : old?.lastPlay,
      count: Math.min(100, (old?.count || 0) + Number(played)),
      explicit: old?.explicit === true,
    };
  }
  function profile(rows: Iterable<RecordData>, mood: WaveMood): StyleBias {
    const now = clock(),
      styles = new Map<string, number>();
    const week: string[][] = [];
    for (const { evidence: e } of rows) {
      if (
        !e ||
        e.revision !== revision ||
        !Array.isArray(e.styles) ||
        now < e.at ||
        now - e.at > 7 * day
      )
        continue;
      week.push(e.styles.slice(0, 8));
    }
    const session = recent.filter((t) => now - t.at < 30 * 60000);
    function add(input: string[][], weight: number) {
      const counts = new Map<string, number>();
      for (const row of input) for (const key of row) counts.set(key, (counts.get(key) ?? 0) + 1);
      const max = Math.max(1, ...counts.values());
      for (const [key, n] of counts) styles.set(key, (styles.get(key) ?? 0) + (weight * n) / max);
    }
    add(library, 0.45);
    add(week, 0.3);
    add(
      session.map((t) => t.styles),
      0.25,
    );
    const evidence = new Map<string, { positive: number; negative: number }>();
    for (const entry of reactions.get(mood) ?? []) {
      const elapsed = Math.max(0, now - entry.at);
      const weight =
        (entry.value * Math.pow(0.5, elapsed / (5 * 60000))) / Math.sqrt(entry.styles.length || 1);
      for (const key of entry.styles) {
        const row = evidence.get(key) ?? { positive: 0, negative: 0 };
        if (weight < 0) row.negative -= weight;
        else row.positive += weight;
        evidence.set(key, row);
      }
    }
    for (const [key, { positive, negative }] of evidence) {
      if (!negative) continue;
      const prior = styles.get(key) ?? 0;
      const penalty = (2 * negative) / (1 + positive + negative + prior);
      styles.set(key, prior - penalty);
    }
    return {
      styles,
      sound: session
        .slice()
        .reverse()
        .find((t) => t.features)?.features,
    };
  }
  return { signal, configure, profile, reset, revision: () => revision };
}
