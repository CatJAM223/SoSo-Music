import type { LoudnessStats } from '../compute/audioCore.ts';
import { runJsonCompute } from '../compute/jsonCompute.ts';
import { requireRustCompute } from '../compute/rustCore.ts';

export const normalizationGain = (db: number): number =>
  requireRustCompute().loudness_multiplier(db);

export function recordingKey(track: { id: string | number; source?: string }): string {
  const id = String(track.id || '');
  return id && id.length < 120
    ? (track.source || (id.startsWith('yt_') ? 'youtube' : 'soundcloud')) + ':' + id
    : '';
}
export interface RecordingAnalysis {
  previous: Pick<LoudnessStats, 'samples' | 'blocks' | 'gainDb'> | null;
  profileDb: number | null;
}

export function analyzeRecordingLoudness(
  stats: LoudnessStats,
  analysis: RecordingAnalysis | null,
  duration: number,
  appliedDb: number,
  ended = false,
): { analysis: RecordingAnalysis; persistDb: number | null; liveDb: number | null } {
  return runJsonCompute('loudness_profile', {
    op: 'analyze',
    stats,
    analysis,
    duration: Number.isFinite(duration) ? duration : null,
    appliedDb,
    ended,
  });
}

type Profile = { db: number; at: number; validated: boolean };
type Rows = [string, Profile][];

export class LoudnessProfiles {
  static readonly STORAGE_KEY = 'soso_recording_loudness_v3';
  private rows: Rows = [];
  private readonly storage?: Pick<Storage, 'getItem' | 'setItem'>;
  private readonly now: () => number;

  constructor(storage?: Pick<Storage, 'getItem' | 'setItem'>, now = () => Date.now()) {
    this.storage = storage;
    this.now = now;
    let raw: string | null | undefined;
    try {
      raw = storage?.getItem(LoudnessProfiles.STORAGE_KEY);
    } catch {
      return;
    }
    if (raw)
      this.rows = runJsonCompute<Rows>('loudness_profile', { op: 'restore', raw, now: now() });
  }

  get(key: string): number | null {
    return this.lookup(key)?.db ?? null;
  }

  lookup(key: string): Profile | null {
    return runJsonCompute('loudness_profile', {
      op: 'read',
      rows: this.rows,
      key,
      now: this.now(),
    });
  }

  set(key: string, db: number, { provisional = false } = {}): number | null {
    const updated = runJsonCompute<Rows | null>('loudness_profile', {
      op: 'write',
      rows: this.rows,
      key,
      db: Number.isFinite(db) ? db : null,
      now: this.now(),
      provisional,
    });
    if (!updated) return null;
    this.rows = updated;
    try {
      this.storage?.setItem(LoudnessProfiles.STORAGE_KEY, JSON.stringify(updated));
    } catch {}
    return updated[updated.length - 1][1].db;
  }
}
