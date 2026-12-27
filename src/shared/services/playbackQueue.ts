import type { Track } from '../types/index.ts';
import { PlaybackLookahead } from '../utils/playbackQueueOrder.ts';
import { selectPlayerQueue } from '../utils/playerQueueSelection.ts';
import { queueEntryKey } from '../utils/queueEntry.ts';
import {
  availableQueueIndex,
  isYouTubeItemDisabled,
  isYouTubePlaybackDisabled,
} from './youtubeAvailability.ts';
import type { PlaybackEngineDependencies } from './playbackBindings.ts';
import type { PreparedAudio } from './preparedAudio.ts';

type QueueBindings = Pick<
  PlaybackEngineDependencies,
  | 'queueRef'
  | 'queueIndexRef'
  | 'repeatModeRef'
  | 'isShuffleRef'
  | 'shuffleCycleRef'
  | 'isWaveActiveRef'
  | 'isWaveStartingRef'
  | 'sleepTimerModeRef'
  | 'roomFollowerRef'
  | 'setQueue'
  | 'setQueueIndex'
  | 'fetchMoreWaveTracks'
  | 'setIsWaveActive'
  | 'stopWave'
>;

interface QueueOwner {
  bindings: () => QueueBindings;
  current: () => Track | null;
  request: () => number;
  intent: () => number;
  prepared: Pick<PreparedAudio, 'prepare' | 'clear'>;
  prefetch: (track: Track) => void;
}

export function createPlaybackQueue(owner: QueueOwner) {
  const lookahead = new PlaybackLookahead();
  const key = () => queueEntryKey(owner.current() ?? undefined);
  function order() {
    const deps = owner.bindings();
    const wave = deps.isWaveActiveRef.current;
    return {
      queue: deps.queueRef.current,
      index: deps.queueIndexRef.current,
      wave,
      shuffle: !wave && deps.isShuffleRef.current ? deps.shuffleCycleRef.current : undefined,
      wrap: !wave && deps.repeatModeRef.current === 'all',
    };
  }

  function setSource(track: Track, newQueue: Track[] | undefined, fromWave: boolean) {
    const { isWaveActiveRef, isWaveStartingRef, queueRef, setIsWaveActive, stopWave } =
      owner.bindings();
    const withinWave =
      isWaveActiveRef.current &&
      !isWaveStartingRef.current &&
      !newQueue &&
      queueRef.current.some((t) => String(t.id) === String(track.id));
    const active = fromWave || withinWave;
    if (!active) stopWave();
    setIsWaveActive(active);
    isWaveActiveRef.current = active;
  }

  function select(track: Track, newQueue: Track[] | undefined, restoring: boolean) {
    const {
      queueRef,
      queueIndexRef,
      shuffleCycleRef,
      setQueue,
      setQueueIndex,
      isWaveActiveRef,
      isWaveStartingRef,
      fetchMoreWaveTracks,
    } = owner.bindings();
    const selection = selectPlayerQueue(
      queueRef.current,
      queueIndexRef.current,
      track,
      newQueue,
      restoring,
    );
    if (selection.resetShuffle) shuffleCycleRef.current.reset();
    let { queue, index } = selection;
    // Keep 30 previous songs for backward navigation in an unbounded wave.
    if (
      isWaveActiveRef.current &&
      !isWaveStartingRef.current &&
      index >= 60 &&
      index < queue.length
    ) {
      queue = queue.slice(index - 30);
      index = 30;
    }
    if (queue !== queueRef.current || newQueue) {
      queueRef.current = queue;
      setQueue(queue);
    }
    queueIndexRef.current = Math.max(0, index);
    setQueueIndex(queueIndexRef.current);
    const selected = queue[index] ?? track;
    if (!isWaveActiveRef.current) shuffleCycleRef.current.visit(queue, queueEntryKey(selected));
    else if (queue.length - index <= 5) void fetchMoreWaveTracks();
    return selected;
  }

  function prefetchUpcoming(includeLookahead = false) {
    const { queue, index, wave, shuffle, wrap } = order();
    const deps = owner.bindings();
    if (
      (!wave && deps.repeatModeRef.current === 'one') ||
      deps.sleepTimerModeRef.current === 'end_of_track'
    ) {
      owner.prepared.clear();
      return;
    }
    const indices = lookahead.indices(
      queue,
      index,
      key(),
      shuffle,
      wrap,
      isYouTubePlaybackDisabled(),
      isYouTubeItemDisabled,
    );
    const next = queue[indices[0]];
    if (next) void owner.prepared.prepare(next);
    else owner.prepared.clear();
    const second = queue[indices[1]];
    if (
      includeLookahead &&
      second &&
      lookahead.shouldPrefetch(second.id, owner.request(), Date.now())
    )
      owner.prefetch(second);
  }

  function hasNext() {
    const { queue, index, shuffle, wrap } = order();
    return shuffle ? shuffle.hasNext(queue, key(), wrap) : index + 1 < queue.length || wrap;
  }

  function canSkipUnavailable() {
    if (owner.bindings().roomFollowerRef?.current) return false;
    const { queue, index, wave, shuffle, wrap } = order();
    if (wave) return true;
    if (queue.length < 2) return false;
    if (shuffle)
      return shuffle.upcoming(queue, key(), wrap).some((i) => !isYouTubeItemDisabled(queue[i]));
    const next = availableQueueIndex(queue, index + 1, 1, wrap);
    return next >= 0 && next !== index;
  }

  // Never advance the shuffle cycle during a lookahead or a failed-track eligibility check.
  function adjacent(direction: 1 | -1) {
    const { queue, index, shuffle, wrap } = order();
    if (shuffle) {
      const current = key();
      for (let attempt = 0; attempt < queue.length; attempt++) {
        const candidate =
          direction === 1 ? shuffle.next(queue, current, wrap) : shuffle.previous(queue, current);
        if (candidate < 0) break;
        if (!isYouTubeItemDisabled(queue[candidate])) return candidate;
      }
      return -1;
    }
    const start = direction === -1 && !wrap ? Math.max(0, index - 1) : index + direction;
    return availableQueueIndex(queue, start, direction, wrap);
  }

  function previous() {
    const { queue } = order();
    const index = adjacent(-1);
    if (!queue[index]) return;
    owner.bindings().setQueueIndex(index);
    return queue[index];
  }

  async function next(actions: {
    play: (track: Track, fromWave: boolean) => void;
    stop: () => void;
    loading: () => void;
    unavailable: () => void;
  }) {
    const { queue, index, wave } = order();
    if (!queue.length) return actions.stop();
    if (wave && index >= queue.length - 1) {
      const request = owner.request(),
        intent = owner.intent(),
        current = key();
      actions.loading();
      await owner.bindings().fetchMoreWaveTracks();
      // Read the latest bindings after the await. A new selection, pause or wave owns its own queue.
      const latest = order();
      if (
        request !== owner.request() ||
        intent !== owner.intent() ||
        !latest.wave ||
        owner.bindings().isWaveStartingRef.current ||
        latest.index !== index ||
        current !== key()
      )
        return;
      const position = availableQueueIndex(latest.queue, index + 1, 1, false);
      if (position < 0) return actions.unavailable();
      owner.bindings().setQueueIndex(position);
      actions.play(latest.queue[position], true);
      return;
    }
    const position = adjacent(1);
    if (position < 0) return actions.stop();
    if (wave && queue.length - position <= 6) void owner.bindings().fetchMoreWaveTracks();
    owner.bindings().setQueueIndex(position);
    actions.play(queue[position], wave);
  }

  function updateDuration(track: Track, duration: number) {
    owner
      .bindings()
      .setQueue((items) =>
        items.map((item) => (String(item.id) === String(track.id) ? { ...item, duration } : item)),
      );
  }
  return {
    select,
    setSource,
    hasNext,
    canSkipUnavailable,
    next,
    previous,
    updateDuration,
    prefetchUpcoming,
    resetLookahead: () => lookahead.reset(),
  };
}
