import { requireRustCompute } from '../compute/rustCore.ts';

export function listeningThreshold(duration: number): number {
  return requireRustCompute().playback_threshold(duration);
}

type Progress = {
  playedSeconds: number;
  startedAtMs?: number;
  dailyProgress: { day: string; throughSeconds: number }[];
};

/** Split only measured media progress, never the gap between saves (which can include pauses). */
export function creditListeningTime(
  session: Progress,
  delta: number,
  rate: number,
  endMs = Date.now(),
) {
  if (!(delta > 0)) return;
  const speed = rate > 0 && Number.isFinite(rate) ? rate : 1;
  let cursor = endMs - (delta * 1000) / speed;
  session.startedAtMs ??= cursor;
  const total = session.playedSeconds + delta;
  while (cursor < endMs) {
    const date = new Date(cursor);
    const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const next = Math.min(endMs, date.setHours(24, 0, 0, 0));
    const throughSeconds = total - ((endMs - next) * speed) / 1000;
    const last = session.dailyProgress[session.dailyProgress.length - 1];
    if (last?.day === day) last.throughSeconds = throughSeconds;
    else session.dailyProgress.push({ day, throughSeconds });
    cursor = next;
  }
  session.playedSeconds = total;
}

/** Count media progress only when it is consistent with elapsed playback time. */
export function playedMediaDelta(
  previousPosition: number,
  currentPosition: number,
  elapsedSeconds: number,
  playbackRate: number,
  isPlaying: boolean,
  isSeeking: boolean,
): number {
  return requireRustCompute().playback_listened(
    previousPosition,
    currentPosition,
    elapsedSeconds,
    playbackRate,
    Number(isPlaying),
    Number(isSeeking),
  );
}
