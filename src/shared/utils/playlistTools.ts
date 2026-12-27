import type { Track } from '../types/index.ts';
import { canonicalRecordingKeys } from './recordingIdentity.ts';
import { waveMusicProfile } from './waveMusicProfile.ts';
import { personalWave } from '../services/wavePersonal.ts';

export function duplicateTracks(tracks: Track[]) {
  const keys = canonicalRecordingKeys(tracks);
  const buckets = new Map<string, Track[]>();
  tracks.forEach((track, i) => {
    const key = keys[i];
    if (!key || !(track.duration > 0) || !['soundcloud', 'youtube'].includes(track.source || ''))
      return;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key)!.push(track);
  });
  return [...buckets.values()].flatMap((list) =>
    list.filter((t) =>
      list.some((other) => other.source !== t.source && Math.abs(t.duration - other.duration) <= 2),
    ),
  );
}
export function moveTracks(rows: Track[], ids: Set<string>, target: string) {
  if (ids.has(target)) return rows;
  const moving = rows.filter((t) => ids.has(String(t.id)));
  const rest = rows.filter((t) => !ids.has(String(t.id)));
  const end = rest.findIndex((t) => String(t.id) === target);
  const from = rows.findIndex((t) => ids.has(String(t.id)));
  if (from < 0 || end < 0) return rows;
  rest.splice(end + (from < rows.findIndex((t) => String(t.id) === target) ? 1 : 0), 0, ...moving);
  return rest;
}
export function smartMood(track: Track) {
  const f = personalWave.read(track).features;
  if (f) return f.energy >= 0.55 ? 1 : f.energy < 0.38 ? -1 : 0;
  const energy = waveMusicProfile(track).energy;
  return Math.abs(energy) === 1 ? energy : 0;
}
