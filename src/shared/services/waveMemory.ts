import { openWaveModel } from '../compute/jsonCompute.ts';
import { encodeQueueId } from '../compute/queuePolicy.ts';
import { waveMusicMetadata } from '../utils/waveMusicProfile.ts';
import type { Track } from '../types/index.ts';
import { normalizeWaveSeed } from '../utils/waveRecommendations.ts';
import { WAVE_HISTORY_LIMIT, WAVE_HISTORY_TTL_MS } from '../utils/waveHistoryLimits.ts';

export const WAVE_MEMORY_KEY = 'soso:wave-memory:v1';
// Remember proposals between daily visits without treating unheard songs as played.
export const WAVE_OFFERED_TTL = 24 * 60 * 60 * 1000;
interface Entry {
  track: Track;
  at: number;
  seconds?: number;
}
interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** No artwork, signed streams, or audio bytes are needed to remember a recording. */
export function waveMemoryTrack(value: unknown): Track | null {
  const track = normalizeWaveSeed(value);
  if (!track || !track.title.trim() || !track.artist.name.trim() || String(track.id).length > 128)
    return null;
  return {
    id: track.id,
    ...(track.recordingId ? { recordingId: track.recordingId } : {}),
    title: track.title.slice(0, 500),
    artist: { name: track.artist.name.slice(0, 500) },
    album: { title: '' },
    duration: track.duration,
    source: track.source,
    preview: '',
    ...waveMusicMetadata(track),
  };
}

/** Exposure is a soft hint; only real listening excludes a song across app restarts. */
export function createWaveMemory(storage?: StorageLike, now: () => number = Date.now) {
  if (!storage) {
    try {
      storage = globalThis.localStorage;
    } catch {
      /* Memory-only fallback. */
    }
  }
  const offerLimit = 80;
  const prepare = (value: unknown) => {
    const track = waveMemoryTrack(value);
    return track && { track, id: encodeQueueId(String(track.id)) };
  };
  const load = () => {
    try {
      const saved = JSON.parse(storage?.getItem(WAVE_MEMORY_KEY) || 'null');
      if (saved?.version !== 1) return {};
      const read = (rows: unknown, limit: number) =>
        Array.isArray(rows)
          ? rows.slice(-limit).map((entry: Entry) => {
              const track = prepare(entry?.track);
              return track && { ...track, at: entry.at, seconds: entry.seconds };
            })
          : [];
      return {
        played: read(saved.played, WAVE_HISTORY_LIMIT),
        offered: read(saved.offered, offerLimit),
        openings: read(saved.openings, 40),
      };
    } catch {
      /* A broken cache must not stop playback. */
      return {};
    }
  };
  const model = openWaveModel('wave_memory', {
    ...load(),
    now: now(),
    playedLimit: WAVE_HISTORY_LIMIT,
    offeredLimit: offerLimit,
    offerTtl: WAVE_OFFERED_TTL,
    historyTtl: WAVE_HISTORY_TTL_MS,
  });
  const save = (snapshot: object) => {
    try {
      storage?.setItem(WAVE_MEMORY_KEY, JSON.stringify(snapshot));
    } catch {
      /* Full/disabled storage still retains this session. */
    }
  };
  return {
    playedTracks() {
      return model<Track[]>('played', { now: now() });
    },
    offeredTracks() {
      return model<Track[]>('offered', { now: now() });
    },
    openingTracks() {
      return model<Track[]>('openings', { now: now() });
    },
    rotationTracks() {
      const stamp = now();
      const offered = model<Track[]>('offered', { now: stamp });
      const cooled = model<Track[]>('cooled', { now: stamp });
      // Keep space for previously heard recordings even after several full refills.
      const byId = new Map<string, Track>();
      for (const track of [...offered, ...cooled.slice(-40)]) {
        byId.delete(String(track.id));
        byId.set(String(track.id), track);
      }
      return [...byId.values()].slice(-offerLimit);
    },
    recordPlayback(value: Track, seconds: number, force = false): boolean {
      const snapshot = model<object | null>('record', {
        entry: prepare(value),
        duration: value.duration,
        seconds,
        force,
        now: now(),
      });
      if (!snapshot) return false;
      save(snapshot);
      return true;
    },
    recordOffered(tracks: readonly Track[], opening = false) {
      save(model<object>('offer', { opening, tracks: tracks.map(prepare), now: now() }));
    },
  };
}
