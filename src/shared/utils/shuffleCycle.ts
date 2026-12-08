import { encodeQueueId, runQueuePolicy } from '../compute/queuePolicy.ts';
import { queueEntryKey, queueEntryInput, type QueueItem } from './queueEntry.ts';

export function sameShuffleCollection(a: readonly QueueItem[], b: readonly QueueItem[]): boolean {
  return runQueuePolicy<boolean>({
    op: 'same_collection',
    a: a.map(queueEntryInput),
    b: b.map(queueEntryInput),
  });
}

type Action =
  'visit' | 'has_next' | 'upcoming' | 'prioritize' | 'move' | 'reshuffle' | 'next' | 'previous';
type QueueKey = string | number | undefined;
type ShuffleResult<T> = { state: unknown; result: T } | { randomNeeded: number };
const wireKey = (id: QueueKey) => (id == null ? undefined : encodeQueueId(String(id)));

/** Keep an immutable Rust state snapshot so queue undo can restore it independently. */
export class ShuffleCycle {
  private snapshot: unknown;

  static shuffledTail<T>(queue: readonly T[], current: number): T[] | undefined {
    const request = { op: 'shuffle_tail', length: queue.length, current };
    const plan = runQueuePolicy<{ indices: number[] } | { randomNeeded: number }>(request);
    if ('indices' in plan) return;
    const { indices } = runQueuePolicy<{ indices: number[] }>({
      ...request,
      random: Array.from({ length: plan.randomNeeded }, () => Math.random()),
    });
    return [
      ...queue.slice(0, queue.length - indices.length),
      ...indices.map((index) => queue[index]),
    ];
  }

  copy(): ShuffleCycle {
    const cycle = new ShuffleCycle();
    cycle.snapshot = this.snapshot;
    return cycle;
  }

  reset(): void {
    this.snapshot = undefined;
  }

  private command<T>(
    action: Action,
    queue: readonly QueueItem[] = [],
    current?: QueueKey,
    repeat = false,
    random = Math.random,
    from?: QueueKey,
    to?: QueueKey,
  ): T {
    const request = {
      op: 'shuffle',
      state: this.snapshot,
      action,
      keys: queue.map((item) => wireKey(queueEntryKey(item))),
      current: wireKey(current),
      repeat,
      from: wireKey(from),
      to: wireKey(to),
    };
    let response = runQueuePolicy<ShuffleResult<T>>(request);
    if ('randomNeeded' in response) {
      response = runQueuePolicy<ShuffleResult<T>>({
        ...request,
        random: Array.from({ length: response.randomNeeded }, () => random()),
      });
    }
    if ('randomNeeded' in response) throw Error('Rust shuffle rejected the random samples');
    this.snapshot = response.state;
    return response.result;
  }

  visit(queue: readonly QueueItem[], id?: QueueKey): void {
    this.command('visit', queue, id);
  }

  hasNext(queue: readonly QueueItem[], currentId: QueueKey, repeatAll: boolean): boolean {
    return this.command('has_next', queue, currentId, repeatAll);
  }

  upcoming(
    queue: readonly QueueItem[],
    currentId: QueueKey,
    repeatAll: boolean,
    random = Math.random,
  ): number[] {
    return this.command('upcoming', queue, currentId, repeatAll, random);
  }

  prioritize(id: string | number): void {
    this.command('prioritize', [], undefined, false, undefined, id);
  }

  moveUpcoming(
    queue: readonly QueueItem[],
    currentId: QueueKey,
    repeatAll: boolean,
    fromId: string | number,
    toId: string | number,
  ): void {
    this.command('move', queue, currentId, repeatAll, undefined, fromId, toId);
  }

  reshuffle(): void {
    this.command('reshuffle');
  }

  next(
    queue: readonly QueueItem[],
    currentId: QueueKey,
    repeatAll: boolean,
    random = Math.random,
  ): number {
    return this.command<number | null>('next', queue, currentId, repeatAll, random) ?? -1;
  }

  previous(queue: readonly QueueItem[], currentId: QueueKey): number {
    return this.command<number | null>('previous', queue, currentId) ?? -1;
  }
}
