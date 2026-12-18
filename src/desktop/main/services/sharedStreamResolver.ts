import type { StreamResolveOptions } from '../../../shared/types/index.ts';
import { getYouTubeAudioAccessError } from '../../../shared/utils/youtubeAudioAccessError.ts';
import { BoundedMap } from '../../../shared/utils/boundedCache.ts';
import { runStreamResolve } from './streamResolveContext.ts';
type Lease = { recovery: boolean };
type Entry = {
  controller: AbortController;
  options: StreamResolveOptions;
  owners: Set<Lease>;
  promise: Promise<string>;
  settled: boolean;
};
/** One transport owner per equivalent recording/options; consumers own detachable leases. */
export class SharedStreamResolver {
  private pending = new Map<string, Entry>();
  private generation = 0;
  private unavailable = new BoundedMap<string, number>(
    256,
    (until) => until,
    () => Date.now(),
  );
  invalidate(): void {
    this.generation++;
    this.unavailable.clear();
  }
  resolve(
    track: any,
    options: StreamResolveOptions,
    signal: AbortSignal | undefined,
    task: (track: any, options: StreamResolveOptions) => Promise<string>,
  ): Promise<string> {
    signal?.throwIfAborted();
    const generation = this.generation;
    const recording = track?.id == null ? null : JSON.stringify([track.source, String(track.id)]);
    if (recording && options.prefetch && this.unavailable.get(recording))
      return Promise.resolve('');
    const artist = typeof track?.artist === 'object' ? track.artist?.name : track?.artist;
    const key = JSON.stringify([
      this.generation,
      track?.source || '',
      track?.id ?? null,
      track?.preview || '',
      track?.title || '',
      artist || '',
      track?.duration || 0,
      !!track?.forDownload,
      !!options.allowAccountFallback,
      !!options.forceRefresh,
      !!options.preferAlternateFormat,
      options.excludeItag || 0,
    ]);
    let entry = this.pending.get(key);
    if (!entry) {
      const controller = new AbortController();
      entry = {
        controller,
        options: { ...options },
        owners: new Set(),
        settled: false,
        promise: Promise.resolve(''),
      };
      const current = entry;
      this.pending.set(key, current);
      current.promise = Promise.resolve().then(async () => {
        // A network failure, cancellation or obsolete session says nothing about
        // availability. Only throttle background work, never a click or download.
        const remember = (url: string) => {
          if (!recording || controller.signal.aborted || generation !== this.generation) return;
          if (url) this.unavailable.delete(recording);
          else if (!options.preferAlternateFormat)
            this.unavailable.set(recording, Date.now() + 5 * 60_000);
        };
        try {
          const url = await runStreamResolve(controller.signal, () =>
            task({ ...track }, current.options),
          );
          remember(url);
          return url;
        } catch (error) {
          if (getYouTubeAudioAccessError(error)) remember('');
          throw error;
        }
      });
      // Cleanup is identity guarded: an abandoned entry cannot delete a replacement.
      const settle = () => {
        current.settled = true;
        if (this.pending.get(key) === current) this.pending.delete(key);
      };
      void current.promise.then(settle, settle);
    }
    const current = entry,
      lease = { recovery: !!options.allowSessionRecovery };
    current.owners.add(lease);
    const promote = () => {
      current.options.allowSessionRecovery = [...current.owners].some((owner) => owner.recovery);
    };
    promote();
    return new Promise<string>((resolve, reject) => {
      let finished = false;
      const release = () => {
        signal?.removeEventListener('abort', abort);
        current.owners.delete(lease);
        promote();
        if (!current.settled && !current.owners.size) {
          if (this.pending.get(key) === current) this.pending.delete(key);
          current.controller.abort();
        }
      };
      const finish = (value: unknown, failed: boolean) => {
        if (finished) return;
        finished = true;
        release();
        if (failed) reject(value);
        else resolve(value as string);
      };
      const abort = () => finish(signal?.reason, true);
      signal?.addEventListener('abort', abort, { once: true });
      current.promise.then(
        (value) => (signal?.aborted ? abort() : finish(value, false)),
        (error) => (signal?.aborted ? abort() : finish(error, true)),
      );
      if (signal?.aborted) abort();
    });
  }
}
export const sharedStreamResolver = new SharedStreamResolver();
