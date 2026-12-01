import { decisionPacket, encodeSongs, numericNames } from './songPacket.ts';
import { runRustCompute } from './rustCore.ts';
import type { WaveSongIdentity } from '../utils/waveIdentity.ts';

export interface DailySong {
  id: string;
  recording: string;
  song: WaveSongIdentity;
}

export interface ArtistRejections {
  count: number;
  first: DailySong;
}

export function blockedDailySongs(
  candidates: readonly DailySong[],
  entries: readonly DailySong[],
): Uint8Array {
  const songs = encodeSongs(
    candidates.map((row) => row.song),
    entries.map((row) => row.song),
  );
  const { bytes, tail } = decisionPacket(songs, (candidates.length + entries.length) * 8);
  const ids = numericNames();
  const recordings = numericNames();
  [...candidates, ...entries].forEach((row, index) => {
    tail.setUint32(index * 8, ids.id(row.id), true);
    tail.setUint32(index * 8 + 4, recordings.id(row.recording), true);
  });
  const result = runRustCompute('daily_blocked', bytes);
  if (result.length !== candidates.length || result.some((v) => v > 1))
    throw Error('Invalid Rust daily membership');
  return result;
}

export function updateDailyArtistRejections(
  rows: readonly DailySong[],
  counts: Map<string, ArtistRejections>,
): void {
  const artists = numericNames();
  const current = [...new Set(rows.flatMap((row) => row.song.artists))].filter(
    (artist) => counts.get(artist)?.count !== 2,
  );
  if (!current.length) return;
  const previous = [
    ...new Set(
      current.flatMap((key) => {
        const first = counts.get(key)?.first;
        return first ? [first] : [];
      }),
    ),
  ];
  const all = [...rows, ...previous];
  const positions = new Map(previous.map((row, index) => [row, rows.length + index]));
  const songs = encodeSongs(
    rows.map((row) => row.song),
    previous.map((row) => row.song),
    [],
    artists,
  );
  const { bytes, tail } = decisionPacket(songs, 4 * (all.length * 2 + 1 + current.length * 2));
  const ids = numericNames();
  const recordings = numericNames();
  let offset = 0;
  const write = (value: number) => {
    tail.setUint32(offset, value, true);
    offset += 4;
  };
  for (const row of all) {
    write(ids.id(row.id));
    write(recordings.id(row.recording));
  }
  write(current.length);
  for (const artist of current) {
    const first = counts.get(artist)?.first;
    write(artists.id(artist));
    write(first ? positions.get(first)! : 0xffffffff);
  }
  const result = runRustCompute('daily_artist_update', bytes);
  if (result.length !== current.length * 8) throw Error('Invalid Rust daily artist result');
  const output = new DataView(result.buffer, result.byteOffset, result.length);
  current.forEach((artist, index) => {
    const first = all[output.getUint32(index * 8, true)];
    const count = output.getUint32(index * 8 + 4, true);
    if (!first || count < 1 || count > 2) throw Error('Invalid Rust daily artist counts');
    counts.set(artist, { count, first });
  });
}

export function chooseDailySongs(
  candidates: readonly (DailySong & { retained: boolean; unavailable?: boolean })[],
  artistRejections: ReadonlyMap<string, ArtistRejections>,
): number[] {
  const artists = numericNames();
  const songs = encodeSongs(
    candidates.map((row) => row.song),
    [],
    [],
    artists,
  );
  const weights = [...artists.ids].flatMap(([key, id]) => {
    const weight = artistRejections.get(key);
    return weight ? [id, weight.count] : [];
  });
  const { bytes, tail } = decisionPacket(songs, 4 * (1 + weights.length + candidates.length * 3));
  const ids = numericNames();
  const recordings = numericNames();
  tail.setUint32(0, weights.length / 2, true);
  weights.forEach((value, index) => tail.setUint32((index + 1) * 4, value, true));
  candidates.forEach((row, index) => {
    const offset = (1 + weights.length + index * 3) * 4;
    tail.setUint32(offset, ids.id(row.id), true);
    tail.setUint32(offset + 4, recordings.id(row.recording), true);
    tail.setUint32(offset + 8, Number(row.retained) | (Number(!!row.unavailable) << 1), true);
  });
  const result = runRustCompute('daily_select', bytes);
  if (result.length % 4 || result.length > 20) throw Error('Invalid Rust daily result');
  const output = new DataView(result.buffer, result.byteOffset, result.length);
  const values = Array.from({ length: result.length / 4 }, (_, i) => output.getUint32(i * 4, true));
  if (values.some((i) => i >= candidates.length) || new Set(values).size !== values.length)
    throw Error('Invalid Rust daily indices');
  return values;
}
