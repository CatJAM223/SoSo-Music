import { requireRustCompute } from '../compute/rustCore.ts';
import type { Track } from '../types/index.ts';
import type { ShuffleCycle } from './shuffleCycle.ts';

type Plan = {
  index: number;
  currentId: Track['id'] | undefined;
  shuffle: ShuffleCycle | undefined;
  wrap: boolean;
  youtubeDisabled: boolean;
  indices: number[];
};

/** Queue edits publish a new array. A paused player must not retain an old library. */
export class PlaybackLookahead {
  private plans = new WeakMap<Track[], Plan>();
  private last?: { request: number; id: Track['id']; bucket: number };

  reset() {
    this.plans = new WeakMap();
    this.last = undefined;
  }

  indices(
    queue: Track[],
    index: number,
    currentId: Track['id'] | undefined,
    shuffle: ShuffleCycle | undefined,
    wrap: boolean,
    youtubeDisabled: boolean,
    disabled: (track: Track, youtubeDisabled: boolean) => boolean,
  ) {
    const plan = this.plans.get(queue);
    if (
      plan &&
      plan.index === index &&
      plan.currentId === currentId &&
      plan.shuffle === shuffle &&
      plan.wrap === wrap &&
      plan.youtubeDisabled === youtubeDisabled
    )
      return plan.indices;
    const order = shuffle?.upcoming(queue, currentId, wrap);
    const indices = prefetchQueueIndices(
      queue.length,
      index,
      order,
      wrap,
      (candidate) => !disabled(queue[candidate], youtubeDisabled),
    );
    this.plans = new WeakMap([
      [queue, { index, currentId, shuffle, wrap, youtubeDisabled, indices }],
    ]);
    return indices;
  }

  shouldPrefetch(id: Track['id'], request: number, now: number) {
    const bucket = Math.floor(now / 15000);
    if (this.last?.request === request && this.last.id === id && this.last.bucket === bucket)
      return false;
    this.last = { request, id, bucket };
    return true;
  }
}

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
