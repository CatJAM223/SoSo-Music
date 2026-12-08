import { runJsonCompute } from '../compute/jsonCompute.ts';

// Keep recording-specific timings separate, including versions with identical durations.
// The namespace also refreshes timings cached before explicit pause markers were parsed.
export function createLyricsCacheKey(title: string, artist: string, duration?: number): string {
  const durationSeconds =
    Number.isFinite(duration) && Number(duration) > 0 ? Math.round(Number(duration)) : null;
  return JSON.stringify([
    'lyrics-v3',
    artist.trim().toLowerCase(),
    title.trim().toLowerCase(),
    durationSeconds,
  ]);
}

export function getLyricsTitleMatchScore(candidateTitle: string, targetTitle: string): number {
  return runJsonCompute('lyrics', {
    op: 'title_score',
    candidate: candidateTitle,
    target: targetTitle,
  });
}
