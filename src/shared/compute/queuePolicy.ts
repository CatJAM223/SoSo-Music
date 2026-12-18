import { runJsonCompute } from './jsonCompute.ts';

type Entry = { id: string; entry?: string };
export type QueueEntryChanges = [index: number, entry: string][];
export type QueueEditPlan = { index: number; cursor: number };
export type QueueEdit =
  | { action: 'insert' | 'remove'; at?: number }
  | { action: 'play_next' }
  | { action: 'move'; from: number; to: number };

type ShuffleResults = {
  visit: null;
  has_next: boolean;
  upcoming: number[];
  prioritize: null;
  move: null;
  reshuffle: null;
  next: number | null;
  previous: number | null;
};
export type ShuffleAction = keyof ShuffleResults;

type SamplingRequest = { randomNeeded: number };
function withSamples<T extends object>(request: object, random: () => number): T {
  const first = runJsonCompute<T | SamplingRequest>('queue_policy', request);
  if (!('randomNeeded' in first)) return first;
  const reply = runJsonCompute<T | SamplingRequest>('queue_policy', {
    ...request,
    random: Array.from({ length: first.randomNeeded }, () => random()),
  });
  if ('randomNeeded' in reply) throw Error('Rust shuffle rejected the random samples');
  return reply;
}

// Keep Rust packet names, response types and the random-sample handshake at the boundary.
export const queuePolicy = {
  ensure(queue: Entry[], previous: Entry[], nonce: string) {
    return runJsonCompute<QueueEntryChanges>('queue_policy', {
      op: 'ensure',
      queue,
      previous,
      nonce,
    });
  },
  select(input: {
    queue: Entry[];
    replacement?: Entry[];
    track: Entry;
    restore?: number;
    nonce: string;
  }) {
    return runJsonCompute<{
      changes: QueueEntryChanges;
      index: number | null;
      resetShuffle: boolean;
    }>('queue_policy', { op: 'select', ...input });
  },
  sessionWindow(input: { queue: Entry[]; track: Entry; cursor?: number }) {
    return runJsonCompute<{
      start: number;
      end: number;
      selected: number | null;
      inserted: number | null;
      limit: number;
    }>('queue_policy', { op: 'session_window', ...input });
  },
  edit(length: number, cursor: number, edit: QueueEdit) {
    const integer = (index?: number) => (Number.isSafeInteger(index) ? index : undefined);
    const positions =
      edit.action === 'move'
        ? { from: integer(edit.from), to: integer(edit.to) }
        : edit.action === 'play_next'
          ? {}
          : { at: integer(edit.at) };
    return runJsonCompute<QueueEditPlan | null>('queue_policy', {
      op: 'edit',
      length,
      cursor,
      action: edit.action,
      ...positions,
    });
  },
  shuffledTail(length: number, current: number) {
    return withSamples<{ indices: number[] }>({ op: 'shuffle_tail', length, current }, Math.random)
      .indices;
  },
  shuffle<A extends ShuffleAction>(
    input: {
      action: A;
      state: unknown;
      keys: (string | undefined)[];
      current?: string;
      repeat: boolean;
      from?: string;
      to?: string;
    },
    random: () => number,
  ) {
    return withSamples<{ state: unknown; result: ShuffleResults[A] }>(
      { op: 'shuffle', ...input },
      random,
    );
  },
};

// Persisted JavaScript IDs can contain lone UTF-16 surrogates. Escape these
// without merging them with real replacement characters in the Rust packet.
export function encodeQueueId(value: string): string {
  return /[\uD800-\uDFFF]/u.test(value) || value.startsWith('\0')
    ? '\0' + JSON.stringify(value)
    : value;
}

export function decodeQueueId(value: string): string {
  return value.startsWith('\0') ? JSON.parse(value.slice(1)) : value;
}
