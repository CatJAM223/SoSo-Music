import { encodeQueueId, queuePolicy, type ShuffleAction } from '../compute/queuePolicy.ts';
import { queueEntryKey, type QueueItem } from './queueEntry.ts';

type QueueKey = string | number | undefined;
const wireKey = (id: QueueKey) => (id == null ? undefined : encodeQueueId(String(id)));

/** Keep an immutable Rust state snapshot so queue undo can restore it independently. */
export class ShuffleCycle {
  private snapshot: unknown;

  static shuffledTail<T>(queue: readonly T[], current: number): T[] | undefined {
    const indices = queuePolicy.shuffledTail(queue.length, current);
    if (!indices.length) return;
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

  private command<A extends ShuffleAction>(
    action: A,
    queue: readonly QueueItem[] = [],
    current?: QueueKey,
    repeat = false,
    random = Math.random,
    from?: QueueKey,
    to?: QueueKey,
  ) {
    const response = queuePolicy.shuffle(
      {
        state: this.snapshot,
        action,
        keys: queue.map((item) => wireKey(queueEntryKey(item))),
        current: wireKey(current),
        repeat,
        from: wireKey(from),
        to: wireKey(to),
      },
      random,
    );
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
    return this.command('next', queue, currentId, repeatAll, random) ?? -1;
  }

  previous(queue: readonly QueueItem[], currentId: QueueKey): number {
    return this.command('previous', queue, currentId) ?? -1;
  }
}
