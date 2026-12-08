import { requireRustCompute } from '../compute/rustCore.ts';

/** Ask Rust for each candidate lazily so unneeded rows are never read from the host. */
export function prefetchQueueIndices(
  length: number,
  current: number,
  shuffle: readonly number[] | undefined,
  wrap: boolean,
  isPlayable: (index: number) => boolean,
): number[] {
  const { queue_prefetch: candidate } = requireRustCompute();
  const accepted: number[] = [];
  for (let offset = 0; offset < (shuffle?.length ?? length); offset++) {
    const index = candidate(
      length,
      current,
      offset + 1,
      Number(wrap),
      Number(shuffle !== undefined),
      shuffle?.[offset] ?? NaN,
      accepted[0] ?? -1,
      accepted.length,
    );
    if (index === -2) break;
    if (index !== -1 && isPlayable(index)) accepted.push(index);
  }
  return accepted;
}
