import { inheritStartupBudget, remainingStartupBudget } from '../utils/playbackStartupBudget.ts';

export type PlaybackTasks = ReturnType<typeof createPlaybackTaskScope>;

/** A pause can cancel a play attempt without aborting the current media source. */
export function createPlaybackTaskScope() {
  const requestIdRef = { current: 0 };
  let controller = new AbortController();
  let loadId = 0;
  let recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  function cancelScheduledRecovery() {
    if (recoveryTimer !== null) clearTimeout(recoveryTimer);
    recoveryTimer = null;
  }
  function invalidate() {
    requestIdRef.current++;
    loadId++;
    controller.abort();
    controller = new AbortController();
    cancelScheduledRecovery();
  }
  function begin(retry: boolean, startTime: number) {
    tasks.pending = true;
    tasks.needsResolve = false;
    const previous = controller.signal;
    invalidate();
    if (retry) inheritStartupBudget(previous, controller.signal);
    remainingStartupBudget(controller.signal, startTime);
    return requestIdRef.current;
  }
  function scheduleRecovery(requestId: number, recover: () => void) {
    cancelScheduledRecovery();
    recoveryTimer = setTimeout(() => {
      recoveryTimer = null;
      if (requestId === requestIdRef.current) recover();
    }, 300);
  }
  function pause(cancelPending: boolean) {
    tasks.intent++;
    if (cancelPending && tasks.pending) {
      tasks.needsResolve = true;
      tasks.pending = false;
      invalidate();
    } else {
      // Keep the loaded source or the request reserved by the snippet controller.
      loadId++;
      cancelScheduledRecovery();
    }
  }
  const tasks = {
    pause,
    requestIdRef,
    get requestId() {
      return requestIdRef.current;
    },
    get signal() {
      return controller.signal;
    },
    get loadId() {
      return loadId;
    },
    nextLoad: () => ++loadId,
    begin,
    invalidate,
    cancelScheduledRecovery,
    scheduleRecovery,
    intent: 0,
    pending: false,
    needsResolve: false,
    prepareOnly: false,
  };
  return tasks;
}
