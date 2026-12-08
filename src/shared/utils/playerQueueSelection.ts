import { runQueuePolicy } from '../compute/queuePolicy.ts';
import type { Track } from '../types/index.ts';
import {
  applyQueueEntryChanges,
  createQueueEntry,
  newQueueEntryId,
  queueEntryInput,
  readQueueEntryId,
  type QueueEntryChanges,
} from './queueEntry.ts';

interface QueueSelection {
  queue: Track[];
  index: number;
  resetShuffle: boolean;
}

/** Apply the core's selection to the original track objects and their display metadata. */
export function selectPlayerQueue(
  queue: Track[],
  currentIndex: number,
  track: Track,
  newQueue?: Track[],
  restoringPosition = false,
): QueueSelection {
  const { changes, index, resetShuffle } = runQueuePolicy<{
    changes: QueueEntryChanges;
    index: number | null;
    resetShuffle: boolean;
  }>({
    op: 'select',
    queue: queue.map(queueEntryInput),
    replacement: newQueue?.map(queueEntryInput),
    track: queueEntryInput(track),
    restore:
      restoringPosition && Number.isSafeInteger(currentIndex) && currentIndex >= 0
        ? currentIndex
        : undefined,
    nonce: newQueueEntryId(),
  });
  const entries = applyQueueEntryChanges(newQueue ?? queue, changes);
  if (index === null)
    return { queue: [...entries, createQueueEntry(track)], index: entries.length, resetShuffle };

  const selected = entries[index];
  if (selected === track) return { queue: entries, index, resetShuffle };
  const updated = entries.slice();
  updated[index] = { ...selected, ...track, queueEntryId: readQueueEntryId(selected)! };
  return { queue: updated, index, resetShuffle };
}
