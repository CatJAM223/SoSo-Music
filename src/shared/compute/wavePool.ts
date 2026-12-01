import { decisionPacket, encodeSongs, numericNames } from './songPacket.ts';
import { runRustCompute } from './rustCore.ts';
import type { WaveSongIdentity } from '../utils/waveIdentity.ts';

interface WavePoolRow {
  song: WaveSongIdentity;
  id: string;
  recording: string;
  group?: number;
  recordingGroup?: number;
  source: string;
  exactOffer?: number;
  score: number;
}

export function waveLastOffer(
  candidate: WaveSongIdentity,
  offered: readonly WaveSongIdentity[],
  exact: number,
): number {
  const { bytes, tail } = decisionPacket(encodeSongs([candidate], [], offered), 4);
  tail.setUint32(0, exact + 1, true);
  const result = runRustCompute('wave_offers', bytes);
  if (result.length !== 4) throw Error('Invalid Rust wave exposure length');
  const position = new DataView(result.buffer).getUint32(0, true);
  if (position > offered.length) throw Error('Invalid Rust wave exposure position');
  return position - 1;
}

export function rankWavePool(
  rows: readonly WavePoolRow[],
  groups: readonly WaveSongIdentity[],
  heard: readonly WaveSongIdentity[],
  offered: readonly WaveSongIdentity[],
  limit: number,
  oldestFirst: boolean,
  balanceSources: boolean,
) {
  const songs = encodeSongs([...groups, ...rows.map((row) => row.song)], heard, offered);
  const { bytes, tail } = decisionPacket(songs, 12 + rows.length * 32);
  const names = numericNames();
  tail.setUint32(0, groups.length, true);
  tail.setUint32(4, Math.min(rows.length, Math.max(0, Math.ceil(limit))), true);
  tail.setUint32(8, Number(oldestFirst) | (Number(balanceSources) << 1), true);
  rows.forEach((row, index) => {
    const offset = 12 + index * 32;
    tail.setUint32(offset, names.id(row.id), true);
    tail.setUint32(offset + 4, row.recording ? names.id(row.recording) + 1 : 0, true);
    tail.setUint32(offset + 8, (row.group ?? -1) + 1, true);
    tail.setUint32(offset + 12, (row.recordingGroup ?? -1) + 1, true);
    tail.setUint32(offset + 16, names.id(row.source), true);
    tail.setUint32(offset + 20, (row.exactOffer ?? -1) + 1, true);
    tail.setFloat64(offset + 24, Number.isFinite(row.score) ? row.score : 0, true);
  });
  const result = runRustCompute('wave_pool', bytes);
  if (result.length < 4 || (result.length - 4) % 12) throw Error('Invalid Rust wave pool length');
  const output = new DataView(result.buffer, result.byteOffset, result.length);
  const ranked = output.getUint32(0, true);
  if (ranked > rows.length || (result.length - 4) / 12 > ranked)
    throw Error('Invalid Rust wave pool result count');
  let nextGroup = groups.length;
  const updates = Array.from({ length: (result.length - 4) / 12 }, (_, index) => {
    const offset = 4 + index * 12;
    const row = output.getUint32(offset, true);
    const group = output.getUint32(offset + 4, true);
    const insert = output.getUint32(offset + 8, true);
    if (row >= rows.length || insert > 1 || group > nextGroup || (group === nextGroup && !insert))
      throw Error('Invalid Rust wave pool update');
    if (group === nextGroup) nextGroup++;
    return { row, group, insert: !!insert };
  });
  return { ranked, updates };
}
