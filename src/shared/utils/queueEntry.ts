import { decodeQueueId, encodeQueueId, runQueuePolicy } from '../compute/queuePolicy.ts';

export type QueueItem = { id: string | number; queueEntryId?: string };
export type QueueEntryChanges = [index: number, entry: string][];
type QueueEdit =
  | { action: 'insert' | 'remove'; at?: number }
  | { action: 'play_next' }
  | { action: 'move'; from: number; to: number };
type QueueEditPlan = { index: number; cursor: number };
let serial = 0;

export function planQueueEdit(
  length: number,
  cursor: number,
  edit: { action: 'insert'; at?: number } | { action: 'play_next' },
): QueueEditPlan;
export function planQueueEdit(
  length: number,
  cursor: number,
  edit: QueueEdit,
): QueueEditPlan | null;
export function planQueueEdit(
  length: number,
  cursor: number,
  edit: QueueEdit,
): QueueEditPlan | null {
  const integer = (index?: number) => (Number.isSafeInteger(index) ? index : undefined);
  const action = edit.action;
  const positions =
    action === 'move'
      ? { from: integer(edit.from), to: integer(edit.to) }
      : action === 'play_next'
        ? {}
        : { at: integer(edit.at) };
  return runQueuePolicy<QueueEditPlan | null>({ op: 'edit', length, cursor, action, ...positions });
}

export function readQueueEntryId(item: object | undefined): string | undefined {
  const value = (item as { queueEntryId?: unknown } | undefined)?.queueEntryId;
  return typeof value === 'string' && value.length > 0 && value.length <= 384 ? value : undefined;
}

/** Recording IDs belong to providers/cache; entry IDs belong to one queue occurrence. */
export function queueEntryKey(item: QueueItem | undefined): string | undefined {
  return item ? (readQueueEntryId(item) ?? String(item.id)) : undefined;
}

export function newQueueEntryId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  return uuid
    ? 'qe:' + uuid
    : 'qe:' +
        Date.now().toString(36) +
        ':' +
        (++serial).toString(36) +
        ':' +
        Math.random().toString(36).slice(2);
}

export function createQueueEntry<T extends QueueItem>(track: T): T & { queueEntryId: string } {
  return { ...track, queueEntryId: newQueueEntryId() };
}

export function queueEntryInput(item: QueueItem | null | undefined) {
  const entry = readQueueEntryId(item ?? undefined);
  return { id: encodeQueueId(String(item?.id)), entry: entry && encodeQueueId(entry) };
}

export function applyQueueEntryChanges<T extends QueueItem>(
  queue: readonly T[],
  changes: QueueEntryChanges,
): T[] {
  if (!changes.length) return queue as T[];
  const result = queue.slice();
  for (const [index, entry] of changes) {
    result[index] = { ...queue[index], queueEntryId: decodeQueueId(entry) };
  }
  return result;
}

/** Apply Rust's occurrence assignments without serializing stream or display metadata. */
export function ensureQueueEntries<T extends QueueItem>(
  queue: readonly T[],
  previous: readonly QueueItem[] = [],
): T[] {
  if (queue.length === 0) return queue as T[];
  return applyQueueEntryChanges(
    queue,
    runQueuePolicy<QueueEntryChanges>({
      op: 'ensure',
      queue: queue.map(queueEntryInput),
      previous: previous === queue ? [] : previous.map(queueEntryInput),
      nonce: newQueueEntryId(),
    }),
  );
}
