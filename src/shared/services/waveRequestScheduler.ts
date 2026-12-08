import { openWaveModel } from '../compute/jsonCompute.ts';
import { encodeQueueId } from '../compute/queuePolicy.ts';

interface WaveRequest {
  id: number;
  controller: AbortController;
  promise: Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  task: (signal: AbortSignal) => Promise<unknown>;
}

type Admission = { action: 'full' } | { action: 'start' | 'wait' | 'reuse'; id: number };

export function waveAbortError(): DOMException {
  return new DOMException('Wave request cancelled', 'AbortError');
}

/** Keep promises and cancellation signals on the host. Rust owns the shared queue. */
export class WaveRequestScheduler {
  private core?: ReturnType<typeof openWaveModel>;
  private jobs = new Map<number, WaveRequest>();
  private concurrency: number;
  private maxPending: number;

  constructor(concurrency = 4, maxPending = 96) {
    if (!Number.isInteger(concurrency) || concurrency < 1)
      throw new Error('Invalid wave concurrency');
    if (!Number.isInteger(maxPending) || maxPending < 0)
      throw new Error('Invalid wave queue capacity');
    this.concurrency = concurrency;
    this.maxPending = maxPending;
  }

  createBatch(signal?: AbortSignal) {
    const results = new Map<string, Promise<unknown>>();
    const owned = new Map<WaveRequest, (reason: unknown) => void>();
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      signal?.removeEventListener('abort', dispose);
      for (const [entry, reject] of owned) {
        reject(waveAbortError());
        this.release(entry);
      }
      owned.clear();
    };
    signal?.addEventListener('abort', dispose, { once: true });
    if (signal?.aborted) dispose();

    const request = <T>(key: string, task: (signal: AbortSignal) => Promise<T>): Promise<T> => {
      if (disposed) return Promise.reject(waveAbortError());
      const previous = results.get(key);
      if (previous) return previous as Promise<T>;
      const entry = this.schedule(key, task);
      const reply = entry
        ? new Promise<T>((resolve, reject) => {
            owned.set(entry, reject);
            void entry.promise
              .then((value) => resolve(value as T), reject)
              .finally(() => {
                owned.delete(entry);
              });
          })
        : Promise.reject<T>(new Error('Wave request queue is full'));
      results.set(key, reply);
      return reply;
    };
    return Object.assign(request, { dispose });
  }

  private schedule(key: string, task: WaveRequest['task']): WaveRequest | undefined {
    this.core ??= openWaveModel('wave_scheduler', {
      concurrency: this.concurrency,
      capacity: this.maxPending,
    });
    const admission = this.core<Admission>('request', { key: encodeQueueId(key) });
    if (admission.action === 'full') return;
    if (admission.action === 'reuse') return this.jobs.get(admission.id)!;

    let resolve!: WaveRequest['resolve'];
    let reject!: WaveRequest['reject'];
    const promise = new Promise<unknown>((ok, fail) => {
      resolve = ok;
      reject = fail;
    });
    const entry: WaveRequest = {
      id: admission.id,
      controller: new AbortController(),
      promise,
      resolve,
      reject,
      task,
    };
    this.jobs.set(entry.id, entry);
    if (admission.action === 'start') this.start(entry);
    return entry;
  }

  private release(entry: WaveRequest): void {
    const action = this.core!<'abort' | 'discard' | null>('release', { id: entry.id });
    if (action) entry.controller.abort();
    if (action === 'discard') {
      this.jobs.delete(entry.id);
      entry.reject(waveAbortError());
    }
  }

  private start(entry: WaveRequest): void {
    void Promise.resolve()
      .then(() => {
        entry.controller.signal.throwIfAborted();
        return entry.task(entry.controller.signal);
      })
      .then(
        (value) => this.finish(entry, value),
        (error) => this.finish(entry, error, true),
      );
  }

  private finish(entry: WaveRequest, value: unknown, failed = false): void {
    const next = this.core!<number | null>('finish', { id: entry.id });
    this.jobs.delete(entry.id);
    if (failed) entry.reject(value);
    else entry.resolve(value);
    if (next !== null) this.start(this.jobs.get(next)!);
  }
}

/** Keep provider and page size separate; whitespace/case do not create extra network work. */
export function waveRequestKey(provider: string, query: string, limit: number): string {
  return JSON.stringify([provider, query.trim().replace(/\s+/g, ' ').toLocaleLowerCase(), limit]);
}
