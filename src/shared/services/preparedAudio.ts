import Hls from 'hls.js';
import { AudioCacheService } from './audioCacheService.ts';
import { createPlayerAudio, releasePlayerAudio } from './createPlayerAudio.ts';
import type { Track } from '../types/index.ts';
import { platformBridge } from '../bridge/platformBridge.ts';
import { isPlayableDirectAudioUrl } from '../utils/audioUrlValidator.ts';
import { resolvePlayerStream } from './playerStreamResolution.ts';
import { recordingKey } from '../types/musicDomain.ts';

type PreparedEntry = {
  id: string;
  audio: HTMLAudioElement;
  hls: Hls | null;
  url: string;
  at: number;
  detach: () => void;
};

const resolvePreparedStream = (track: Track, signal: AbortSignal, refresh = false) =>
  resolvePlayerStream(
    track,
    { prefetch: true, ...(refresh ? { forceRefresh: true } : {}) },
    signal,
    (item, options, operationSignal) =>
      platformBridge.getFullStreamUrl(item, options, operationSignal),
  );

/** One silent, bounded lookahead. Ownership transfers to playback on take(). */
export class PreparedAudio {
  private entry?: PreparedEntry;
  private controller?: AbortController;
  private target = '';
  private rejected = '';
  wasRejected(track: Track) {
    return this.rejected === recordingKey(track);
  }
  clearIfLoading() {
    if (!this.entry || this.entry.audio.readyState < 3) {
      this.clear();
      // A cancellation due to buffering was not a provider rejection.
      this.lastAttempt = { id: '', at: 0 };
    }
  }
  private lastAttempt = { id: '', at: 0 };

  prepare(
    track: Track,
    resolve = resolvePreparedStream,
  ): Promise<PreparedEntry | undefined> | undefined {
    const id = recordingKey(track);
    if (this.target === id) return;
    this.clear();
    if (this.lastAttempt.id === id && Date.now() - this.lastAttempt.at < 15000) return;
    this.lastAttempt = { id, at: Date.now() };
    this.target = id;
    const controller = new AbortController();
    this.controller = controller;
    const refreshing = this.rejected === id;
    return resolve(track, controller.signal, refreshing)
      .then((url) => {
        if (controller.signal.aborted) return;
        if (!url || !isPlayableDirectAudioUrl(url)) {
          this.clear();
          return;
        }
        const audio = createPlayerAudio();
        audio.preload = 'auto';
        audio.autoplay = false;
        const hls =
          AudioCacheService.isHlsUrl(url) && Hls.isSupported()
            ? new Hls({
                enableWorker: true,
                maxBufferLength: 10,
                maxMaxBufferLength: 15,
                maxBufferSize: 4 * 1024 * 1024,
                backBufferLength: 0,
              })
            : null;
        const fail = () => {
          if (this.entry?.audio !== audio) return;
          this.clear();
          if (resolve !== resolvePreparedStream) return;
          this.rejected = id;
          // Retry a rejected prepared source once, without interrupting the audible player.
          if (!refreshing) {
            this.lastAttempt = { id: '', at: 0 };
            void this.prepare(track);
          }
        };
        const hlsError = (_: unknown, data: { fatal: boolean }) => {
          if (data.fatal) fail();
        };
        const timer = setTimeout(
          () => {
            if (this.entry?.audio === audio) this.clear();
          },
          5 * 60 * 1000,
        );
        const detach = () => {
          clearTimeout(timer);
          audio.removeEventListener('error', fail);
          hls?.off(Hls.Events.ERROR, hlsError);
        };
        this.entry = { id, audio, hls, url, at: Date.now(), detach };
        audio.addEventListener('error', fail);
        if (hls) {
          hls.on(Hls.Events.ERROR, hlsError);
          hls.attachMedia(audio);
          hls.loadSource(url);
        } else {
          audio.src = url;
          audio.load();
        }
        return this.entry;
      })
      .catch(() => {
        if (!controller.signal.aborted) this.clear();
        return undefined;
      });
  }

  async prepareReady(track: Track, signal: AbortSignal, resolve = resolvePreparedStream) {
    if (signal.aborted) return false;
    const cancel = () => this.clear();
    signal.addEventListener('abort', cancel, { once: true });
    const timeout = setTimeout(cancel, 30_000);
    try {
      this.lastAttempt = { id: '', at: 0 };
      const load = this.prepare(track, resolve);
      const controller = this.controller;
      const entry = await load;
      if (!entry || !controller || controller.signal.aborted) return false;
      const { audio } = entry;
      if (audio.readyState >= 3 && !audio.error) return true;
      return await new Promise<boolean>((done) => {
        const finish = (ready: boolean) => {
          audio.removeEventListener('canplay', readyToPlay);
          controller.signal.removeEventListener('abort', abandoned);
          done(ready);
        };
        const readyToPlay = () => finish(true);
        const abandoned = () => finish(false);
        audio.addEventListener('canplay', readyToPlay, { once: true });
        controller.signal.addEventListener('abort', abandoned, { once: true });
      });
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', cancel);
    }
  }

  take(track: Track, allowBuffering = false) {
    const entry = this.entry;
    if (entry?.id === recordingKey(track) && entry.audio.error) this.rejected = entry.id;
    if (
      !entry ||
      entry.id !== recordingKey(track) ||
      (!allowBuffering && entry.audio.readyState < 3) ||
      entry.audio.error !== null ||
      entry.audio.ended ||
      Date.now() - entry.at > 5 * 60 * 1000
    ) {
      this.clear();
      return undefined;
    }
    entry.detach();
    this.rejected = '';
    this.entry = undefined;
    this.target = '';
    this.controller = undefined;
    return entry;
  }

  clear(): void {
    this.controller?.abort();
    this.controller = undefined;
    const entry = this.entry;
    this.entry = undefined;
    this.target = '';
    if (entry) {
      entry.detach();
      entry.hls?.destroy();
      entry.audio.pause();
      entry.audio.removeAttribute('src');
      entry.audio.load();
      releasePlayerAudio(entry.audio);
    }
  }
}
