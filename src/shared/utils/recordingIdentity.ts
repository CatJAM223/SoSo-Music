import { runJsonCompute } from '../compute/jsonCompute.ts';
type RecordingMetadata = { title?: string; artist?: { name?: string } | string; duration?: number };

export function canonicalRecordingKeys(tracks: readonly RecordingMetadata[]): (string | null)[] {
  return runJsonCompute<([string, string] | null)[]>('library_policy', {
    op: 'recording_keys',
    tracks: tracks.map(({ title, artist }) => ({
      title,
      artist: typeof artist === 'string' ? artist : artist?.name,
    })),
  }).map((key) => (key ? JSON.stringify(key) : null));
}

function matchFlags(wanted: RecordingMetadata, candidate: RecordingMetadata): number {
  const metadata = ({ title, artist, duration }: RecordingMetadata) => ({
    title,
    artist,
    duration,
  });
  return runJsonCompute('library_policy', {
    op: 'recording_identity',
    wanted: metadata(wanted),
    candidate: metadata(candidate),
  });
}
/** Provider replacement may tolerate uploader credits and small duration differences. */
export function matchesImportedRecording(
  wanted: RecordingMetadata,
  candidate: RecordingMetadata,
): boolean {
  return (matchFlags(wanted, candidate) & 1) !== 0;
}
/** Persistent aliases require complete, exact credits/version title and a <=2 second duration gap. */
export function matchesCanonicalRecording(
  wanted: RecordingMetadata,
  candidate: RecordingMetadata,
): boolean {
  return (matchFlags(wanted, candidate) & 2) !== 0;
}
