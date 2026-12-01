import test from 'node:test';
import assert from 'node:assert/strict';
import { prefetchQueueIndices } from '../src/shared/utils/playbackQueueOrder.ts';
import { createQueueEntry } from '../src/shared/utils/queueEntry.ts';
import { mergeWaveUpcoming } from '../src/shared/utils/waveQueue.ts';

test('Production prefetch wraps only after reaching the end and excludes the current song', () => {
  assert.deepEqual(
    prefetchQueueIndices(5, 3, undefined, false, () => true),
    [4],
  );
  assert.deepEqual(
    prefetchQueueIndices(5, 3, undefined, true, () => true),
    [4, 0],
  );
  assert.deepEqual(
    prefetchQueueIndices(1, 0, undefined, true, () => true),
    [],
  );
  assert.deepEqual(
    prefetchQueueIndices(0, -1, undefined, false, () => true),
    [],
  );
});

test('Changing Wave continuation preserves distinct manual occurrences of the same recording', () => {
  const first = createQueueEntry({ id: 'one', queueEntryRole: 'manual' });
  const automatic = createQueueEntry({ id: 'one', queueEntryRole: 'wave' });
  const second = createQueueEntry({ id: 'one', queueEntryRole: 'manual' });
  const legacy = createQueueEntry({ id: 'unknown' });
  const newTrack = createQueueEntry({ id: 'two', queueEntryRole: 'wave' });
  assert.deepEqual(mergeWaveUpcoming([first, automatic, second, legacy], [newTrack]), [
    first,
    newTrack,
    second,
    legacy,
  ]);
  assert.notEqual(first.queueEntryId, second.queueEntryId);
});

test('Prefetch follows prepared shuffle, skips disabled entries and stops after two candidates', () => {
  assert.deepEqual(
    prefetchQueueIndices(6, 0, [4, 3, 1, 5, 2], false, (i) => i !== 4),
    [3, 1],
  );
  let visits = 0;
  assert.deepEqual(
    prefetchQueueIndices(100000, 0, undefined, false, () => {
      visits++;
      return true;
    }),
    [1, 2],
  );
  assert.equal(visits, 2, 'ordinary playback must not allocate or inspect the whole playlist');
  assert.deepEqual(
    prefetchQueueIndices(4, 3, undefined, true, () => true),
    [0, 1],
  );
  assert.deepEqual(
    prefetchQueueIndices(4, 3, undefined, false, () => true),
    [],
  );
  assert.deepEqual(
    prefetchQueueIndices(1, 0, undefined, true, () => true),
    [],
  );
  assert.deepEqual(
    prefetchQueueIndices(4, 0, undefined, true, () => false),
    [],
  );
});
