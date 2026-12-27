import type { MusicSource, Track, WaveMood } from '../types/index.ts';

export type WaveRequestKind = 'station' | 'mix' | 'mixSource' | 'mood';

interface Opening {
  kind: WaveRequestKind;
  mood: WaveMood;
  seed?: Track;
  source: MusicSource;
  sent: boolean;
  wait?: Promise<void>;
}

/** Each station or mix owns its opening and subsequent refills until superseded. */
export class WaveRequests {
  private generation = 0;
  private active: AbortController | null = null;
  private refill: Promise<void> | null = null;
  private refreshPending = false;
  private opening: Opening | null = null;

  get version() {
    return this.generation;
  }
  get start() {
    return this.opening;
  }
  get busy() {
    return this.active !== null;
  }
  get needsRefresh() {
    return this.refreshPending;
  }

  // Readers can check the current refill between React renders.
  readonly fetching: { readonly current: boolean };
  constructor() {
    const owner = this;
    this.fetching = {
      get current() {
        return owner.refill !== null;
      },
    };
  }

  cancel() {
    const previous = this.active;
    this.generation++;
    this.opening = null;
    this.active = null;
    this.refill = null;
    this.refreshPending = false;
    previous?.abort();
  }

  begin(intent: Opening) {
    this.cancel();
    this.opening = intent;
    const controller = new AbortController();
    this.active = controller;
    return { controller, version: this.generation };
  }

  waitForStart(pending: Promise<void>) {
    const signal = this.active?.signal;
    if (!this.opening || !signal || signal.aborted) return;
    this.opening.wait = new Promise<void>((resolve) => {
      const finish = () => {
        signal.removeEventListener('abort', finish);
        resolve();
      };
      signal.addEventListener('abort', finish, { once: true });
      void pending.then(finish, finish);
    });
  }

  finishStart(intent: Opening) {
    if (this.opening === intent) this.opening = null;
  }

  joinRefill(refresh: boolean) {
    const pending = this.refill;
    if (pending && refresh) {
      this.refreshPending = true;
      this.active?.abort();
    }
    return pending;
  }

  beginBatch() {
    this.refreshPending = false;
    this.active = new AbortController();
    return this.active;
  }

  release(controller: AbortController) {
    if (this.active === controller) this.active = null;
  }

  async trackRefill(request: Promise<void>) {
    this.refill = request;
    try {
      await request;
    } finally {
      if (this.refill === request) {
        this.refill = null;
        this.refreshPending = false;
      }
    }
  }
}
