import { recordingKey } from '../types/musicDomain.ts';
import { normalizePlaybackOrigin, tasteEvidenceKey } from '../utils/tastePolicy.ts';
import { waveMusicProfile } from '../utils/waveMusicProfile.ts';
import type { Track, WaveMood } from '../types/index.ts';
import { waveMemoryTrack } from './waveMemory.ts';
import { readWaveArtistKeys } from '../utils/waveIdentity.ts';
import { openWaveModel } from '../compute/jsonCompute.ts';

export const WAVE_PREFERENCES_KEY = 'soso:wave-preferences:v1';
export const WAVE_SESSION_IDLE_MS = 30 * 60 * 1000;
type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;
type StoredAnchor = {
  track?: Track;
  score?: unknown;
  positives?: unknown;
  explicit?: unknown;
  at?: unknown;
};
type Metrics = {
  observations: number;
  earlySkips: number;
  successfulListens: number;
  liked: number;
  discoveries: number;
};

function prepareAnchor(value: unknown, origin: unknown) {
  const clean = waveMemoryTrack(value);
  if (!clean) return null;
  const track = { ...clean, queueOrigin: normalizePlaybackOrigin(origin) };
  const recording = recordingKey(track);
  return { track, recording, evidence: JSON.stringify([recording, track.queueOrigin]) };
}

function readStoredPreferences(storage?: StorageLike) {
  try {
    const raw = storage?.getItem(WAVE_PREFERENCES_KEY);
    const saved = raw && raw.length < 256000 ? JSON.parse(raw) : null;
    if (saved?.version !== 1 || !Array.isArray(saved.anchors)) return {};
    return {
      anchors: saved.anchors.map((item?: StoredAnchor) => {
        const input = prepareAnchor(item?.track, item?.track?.queueOrigin);
        return (
          input && {
            ...input,
            restoreKey: tasteEvidenceKey(input.track),
            score: item?.score,
            positives: item?.positives,
            explicit: item?.explicit,
            at: item?.at,
          }
        );
      }),
      metrics: saved.metrics,
    };
  } catch {
    /* Corrupt storage must not affect playback. */
    return {};
  }
}

/** Persist the core's existing v1 preference format through browser storage. */
export function createWavePreferences(storage?: StorageLike, now: () => number = Date.now) {
  if (!storage) {
    try {
      storage = globalThis.localStorage;
    } catch {
      /* Session-only fallback. */
    }
  }
  const model = openWaveModel('wave_preferences', {
    ...readStoredPreferences(storage),
    now: now(),
    idleMs: WAVE_SESSION_IDLE_MS,
  });
  return {
    touchSession() {
      return model<boolean>('touch', { now: now() });
    },
    clearObservations() {
      model('clear');
    },
    learnedTracks(eligible: (track: Track) => boolean = () => true): Track[] {
      const stamp = now();
      const candidates = model<Track[]>('candidates', { now: stamp });
      const artists = readWaveArtistKeys(candidates);
      const metadata = candidates.map((track, i) =>
        eligible(track)
          ? {
              artist: artists[i][0] || '',
              styles: [...waveMusicProfile(track).styles],
            }
          : null,
      );
      return model<Track[]>('learned', { metadata, now: stamp });
    },
    record(
      value: Track,
      reaction: number,
      novel: boolean | number,
      kind: 'listen' | 'like' | 'dislike' = 'listen',
      mood: WaveMood = 'default',
    ) {
      const snapshot = model<object | null>('record', {
        anchor: prepareAnchor(value, value.queueOrigin),
        reaction,
        novelty: Number(novel),
        kind,
        mood,
        now: now(),
      });
      if (!snapshot) return;
      try {
        storage?.setItem(WAVE_PREFERENCES_KEY, JSON.stringify(snapshot));
      } catch {
        /* Full/disabled storage retains in-memory learning. */
      }
    },
    discoveryAdjustment(mood: WaveMood = 'default'): number {
      return model<number>('adjustment', { mood });
    },
    metrics(): Readonly<Metrics> {
      return model<Metrics>('metrics');
    },
  };
}
