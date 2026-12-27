import type { LibraryDatabase as Database } from './libraryDatabase.ts';
import type { Track } from '../../../shared/types/index.ts';
import { providerTrackRef, providerRecordingKey } from '../../../shared/types/musicDomain.ts';

/** Provider aliases are durable; metadata alone never merges search results. */
export class RecordingCatalog<TDatabase extends Database = Database> {
  protected database: () => TDatabase | null;
  constructor(database: () => TDatabase | null) {
    this.database = database;
  }
  /** Reuse one prepared lookup for a synchronous batch of library rows. */
  withIds<T extends Pick<Track, 'id' | 'source'>>(
    length: number,
    getTrack: (index: number) => T,
    visit: (index: number, id: string, fallback: string, aliases?: string[]) => void,
    includeAliases = false,
  ): void {
    if (!length) return;
    const statement = this.database()?.prepare(
      `SELECT p.recording_id ${
        includeAliases
          ? `,
         (SELECT json_group_array(a.legacy_id) FROM provider_tracks AS a
          WHERE a.recording_id=p.recording_id AND a.legacy_id<>p.legacy_id)`
          : ''
      }
       FROM json_each(?) AS input
       LEFT JOIN provider_tracks AS p
         ON p.provider=json_extract(input.value, '$[0]')
        AND p.provider_id=json_extract(input.value, '$[1]')
       ORDER BY input.key`,
    );
    try {
      const batchSize = 256;
      for (let start = 0; start < length; start += batchSize) {
        const refs = Array.from({ length: Math.min(batchSize, length - start) }, (_, offset) =>
          providerTrackRef(getTrack(start + offset)),
        );
        statement?.bind([JSON.stringify(refs.map((ref) => [ref.provider, ref.providerId]))]);
        for (const [offset, ref] of refs.entries()) {
          const fallback = providerRecordingKey(ref);
          const row = statement?.step() ? statement.get() : undefined;
          const aliases = row?.[1];
          visit(
            start + offset,
            row?.[0] ? String(row[0]) : fallback,
            fallback,
            typeof aliases === 'string' && aliases !== '[]' ? JSON.parse(aliases) : undefined,
          );
        }
      }
    } finally {
      statement?.free();
    }
  }

  identify<T extends Track>(tracks: T[], includeAliases = false): T[] {
    const result: T[] = [];
    this.withIds(
      tracks.length,
      (index) => tracks[index],
      (index, recordingId, _, aliases) => {
        const track = { ...tracks[index], recordingId };
        if (aliases) track.recordingAliases = aliases;
        else delete track.recordingAliases;
        result.push(track);
      },
      includeAliases,
    );
    return result;
  }
}
