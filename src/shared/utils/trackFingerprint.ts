import { compareRecordings } from '../compute/waveSongMatrix.ts';
import { readSongMetadata, songMetadataMode } from '../compute/songMetadata.ts';
import { cachedWaveText } from '../compute/waveTextCache.ts';

export interface TrackPrint {
  tokens: string[];
  set: Set<string>;
  variants: Set<string>;
  dur: number;
}

export function extractCoreTitle(rawTitle: string): string {
  return cachedWaveText(
    'title',
    rawTitle || '',
    (title) => readSongMetadata(songMetadataMode.title, [{ title }])[0].names[0],
  );
}

export function trackPrint(
  metadata: { tokens: string[]; variants: string[] },
  duration: number,
): TrackPrint {
  const { tokens, variants } = metadata;
  return { tokens, set: new Set(tokens), variants: new Set(variants), dur: Math.round(duration) };
}

export function buildTrackPrintFromTrack(track: any): TrackPrint {
  const title = track?.title || track?.name || '';
  return trackPrint(
    readSongMetadata(songMetadataMode.print, [{ title }])[0],
    Number(track?.duration) || 0,
  );
}

export function areTracksDuplicates(a: TrackPrint, b: TrackPrint): boolean {
  return compareRecordings(a, b);
}
