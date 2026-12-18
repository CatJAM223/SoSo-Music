import type { Track, WaveMood } from '../types/index.ts';
import { recordingKey } from '../types/musicDomain.ts';
import { waveExclusionKey } from '../utils/waveHistoryLimits.ts';
import { listeningPeriod, orderWaveSlots, type Feature, type RecordData } from './waveRotation.ts';
import { mergeWaveUpcoming } from '../utils/waveQueue.ts';

const day = 86400000;
const key = 'soso:wave:personal:v1';

// Old profiles can have independent rules for two uploads of the same recording.
// Keep explicit exclusions from both and use the latest feedback per mode.
function mergeRules(left: RecordData, right: RecordData): RecordData {
  const ratings = { ...left.ratings };
  for (const mood of Object.keys(right.ratings || {}) as WaveMood[]) {
    const next = right.ratings?.[mood];
    if (next && (!ratings[mood] || next.at > ratings[mood].at)) ratings[mood] = next;
  }
  return {
    ...left,
    until: Math.max(left.until || 0, right.until || 0),
    blocked: [...new Set([...(left.blocked || []), ...(right.blocked || [])])],
    ratings,
  };
}

export function createPersonalWave(
  storage?: Pick<Storage, 'getItem' | 'setItem'>,
  clock = Date.now,
) {
  const entries = new Map<string, RecordData>();
  const byRecording = new Map<string, Set<string>>();
  function remove(id: string) {
    const row = entries.get(id);
    if (!row) return;
    const recording = row.recordingId || recordingKey({ id });
    const ids = byRecording.get(recording);
    ids?.delete(id);
    if (!ids?.size) byRecording.delete(recording);
    entries.delete(id);
  }
  function put(id: string, row: RecordData) {
    const recording = row.recordingId || recordingKey({ id });
    remove(id);
    entries.set(id, row);
    const ids = byRecording.get(recording) || new Set<string>();
    ids.add(id);
    byRecording.set(recording, ids);
  }
  try {
    const rows = JSON.parse(storage?.getItem(key) || '[]');
    if (Array.isArray(rows))
      for (const pair of rows.slice(-2000)) {
        if (
          Array.isArray(pair) &&
          typeof pair[0] === 'string' &&
          !/[\uD800-\uDFFF]/u.test(pair[0]) &&
          pair[1] &&
          typeof pair[1] === 'object' &&
          (!pair[1].blocked || Array.isArray(pair[1].blocked))
        )
          put(pair[0], pair[1]);
      }
  } catch {}
  function linked(track: Track, id: string) {
    const recording = track.recordingId || entries.get(id)?.recordingId || recordingKey(track);
    const ids = new Set(byRecording.get(recording));
    for (const alias of Array.isArray(track.recordingAliases) ? track.recordingAliases : []) {
      const other = waveExclusionKey(alias);
      if (entries.has(other)) ids.add(other);
    }
    ids.delete(id);
    return { recording, ids };
  }
  function read(track: Track): RecordData {
    const id = waveExclusionKey(track.id);
    let row = entries.get(id) || {};
    for (const other of linked(track, id).ids) row = mergeRules(row, entries.get(other)!);
    return row;
  }
  let dirty = false;
  function flush() {
    if (!dirty) return;
    try {
      storage?.setItem(key, JSON.stringify([...entries]));
      dirty = false;
    } catch {}
  }
  function update(track: Track, data: RecordData) {
    const id = waveExclusionKey(track.id);
    const { recording, ids } = linked(track, id);
    // Keep v1 provider keys readable on rollback. Audio measurements belong to the upload.
    for (const other of ids) {
      put(other, {
        ...entries.get(other),
        recordingId: recording,
        until: data.until,
        blocked: data.blocked,
        ratings: data.ratings,
      });
    }
    put(id, { ...data, recordingId: recording === recordingKey({ id }) ? undefined : recording });
    while (entries.size > 2000) {
      // Passive analysis should not evict an older explicit exclusion.
      let victim = entries.keys().next().value!;
      for (const [candidate, row] of entries)
        if (!row.blocked?.length && !(row.until && row.until > clock())) {
          victim = candidate;
          break;
        }
      remove(victim);
    }
    dirty = true;
  }
  function save(track: Track, data: RecordData) {
    update(track, data);
    flush();
  }
  function measure(track: Track, features: Feature) {
    if (!Number.isFinite(features?.energy) || !Number.isFinite(features.seconds)) return;
    const row = read(track);
    if (features.seconds > (row.features?.seconds || 0)) update(track, { ...row, features });
  }
  function allowed(track: Track, mood: WaveMood, row = read(track)) {
    if ((row.until || 0) > clock() || row.blocked?.includes(mood)) return false;
    const energy = row.features?.energy;
    if (
      energy !== undefined &&
      ((mood === 'energy' && energy < 0.44) || (mood === 'chill' && energy > 0.72))
    )
      return false;
    const rating = row.ratings?.[mood];
    return !(rating && rating.skips >= 3 && clock() - rating.at < 14 * day);
  }
  function rate(
    track: Track,
    mood: WaveMood,
    value: number,
    kind: 'play' | 'seek' | 'like' = 'play',
  ) {
    if (!value || !Number.isFinite(value)) return;
    const row = read(track),
      old = row.ratings?.[mood],
      now = clock();
    const age = old ? Math.max(0, now - old.at) : Infinity;
    if (kind === 'seek' && age < 30000) return;
    const replay = kind === 'play' && value > 0 && old?.lastPlay && now - old.lastPlay < 14 * day;
    const listened = kind === 'play' && value > 0;
    const period = listened ? listeningPeriod(now) : old?.period;
    const samePeriod = old?.period === period && now - (old?.lastPlay ?? 0) <= 30 * day;
    const repeats = listened
      ? samePeriod
        ? Math.min(2, (old?.repeats ?? 0) + Number(!old?.lastPlay || now - old.lastPlay >= 1800000))
        : 1
      : old?.repeats;
    const next = {
      value: Math.max(
        -3,
        Math.min(
          3,
          (old?.value || 0) * Math.pow(0.5, age / (14 * day)) + value + (replay ? 0.35 : 0),
        ),
      ),
      skips:
        kind === 'seek'
          ? old?.skips || 0
          : value < 0
            ? 1 + (age < 21 * day ? old?.skips || 0 : 0)
            : 0,
      lastPlay: listened ? now : old?.lastPlay,
      period,
      repeats,
      at: now,
    };
    save(track, { ...row, ratings: { ...row.ratings, [mood]: next } });
  }
  function rotateSlots(
    queue: Track[],
    slots: number[],
    mood: WaveMood,
    previous: Track[] = [],
    openings: Track[] = [],
  ) {
    return orderWaveSlots(read, clock(), queue, slots, mood, previous, openings);
  }
  function rotate(
    input: Track[],
    mood: WaveMood,
    previous: Track[] = [],
    openings: Track[] = [],
    upcoming: Track[] = [],
    preserveUnknown = true,
  ) {
    const candidates = input.filter((track) => allowed(track, mood));
    if (!upcoming.length)
      return rotateSlots(
        candidates,
        candidates.map((_, i) => i),
        mood,
        previous,
        openings,
      );
    const layout = mergeWaveUpcoming(upcoming, candidates, preserveUnknown);
    const generated = new Set(candidates);
    const slots = layout.flatMap((track, i) => (generated.has(track) ? [i] : []));
    return rotateSlots(layout, slots, mood, previous, openings);
  }
  return {
    read,
    save,
    measure,
    flush,
    allowed,
    rate,
    rotate,
    rotateSlots,
    hide(track: Track, days: number) {
      const row = read(track);
      save(track, { ...row, until: days ? clock() + days * day : 0 });
    },
    toggle(track: Track, mood: WaveMood) {
      const row = read(track),
        modes = new Set(row.blocked);
      if (!modes.delete(mood)) modes.add(mood);
      save(track, { ...row, blocked: [...modes] });
    },
  };
}
function local() {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}
export const personalWave = createPersonalWave(local());
