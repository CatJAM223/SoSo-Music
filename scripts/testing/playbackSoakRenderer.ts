import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import {
  AudioProvider,
  useAudioState,
  useAudioProgress,
  useAudioControls,
} from '../../src/shared/context/AudioContext';
import { ToastProvider } from '../../src/shared/context/ToastContext';
import { platformBridge } from '../../src/shared/bridge/platformBridge';
import { sineWave } from './audioTransitionRenderer';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runPlaybackSoak(durationSeconds = 8 * 3600) {
  const url = sineWave();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const original = { ...platformBridge };
  let latest:
    | (ReturnType<typeof useAudioState> &
        ReturnType<typeof useAudioProgress> &
        ReturnType<typeof useAudioControls>)
    | undefined;
  let starts = 0,
    renders = 0;
  const Probe = () => {
    latest = { ...useAudioState(), ...useAudioProgress(), ...useAudioControls() };
    renders++;
    return null;
  };
  const queue = Array.from({ length: 10 }, (_, i) => ({
    id: 'sc_soak' + i,
    title: 'Local test ' + i,
    artist: { name: 'Test ' + i },
    album: { title: '' },
    duration: 24,
    source: 'soundcloud' as const,
    preview: '',
  }));
  Object.assign(platformBridge, {
    getFullStreamUrl: async () => url,
    addListeningHistory: async () => {
      starts++;
    },
    recordPlaybackSession: async () => {},
    getTastePolicy: async () => ({ revision: 0, exclusions: [] }),
    getTasteProfile: async () => ({ revision: 0, likes: [], artists: [] }),
  });
  try {
    const audio = createElement(AudioProvider, { children: createElement(Probe) });
    root.render(createElement(ToastProvider, { children: audio }));
    for (let i = 0; i < 200 && !latest; i++) await sleep(25);
    if (!latest) throw Error('Player did not mount');
    latest.setVolume(0);
    latest.setCrossfadeDuration(0);
    latest.setRepeatMode('all');
    latest.playTrack(queue[0], queue);
    const start = performance.now();
    let previous = -1,
      lastMovement = start,
      sample = -1;
    for (;;) {
      await sleep(1000);
      const now = performance.now();
      const seconds = Math.floor((now - start) / 1000);
      const position = latest.getPlaybackTime();
      if (position !== previous) lastMovement = now;
      previous = position;
      if (now - lastMovement > 45000) throw Error('Playback stopped at ' + seconds);
      if (seconds >= 60 && !document.hidden) {
        Object.defineProperty(document, 'hidden', { value: true, configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      }
      if (Math.floor(seconds / 60) !== sample) {
        sample = Math.floor(seconds / 60);
        const heap = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory
          ?.usedJSHeapSize;
        console.log(
          'SOAK_SAMPLE ' +
            JSON.stringify({
              seconds,
              starts,
              position,
              renders,
              heap,
              queue: latest.queue.length,
            }),
        );
      }
      if (seconds >= durationSeconds)
        return {
          ok:
            starts >= Math.ceil((durationSeconds * 1150) / (8 * 3600)) &&
            latest.queue.length === queue.length,
          seconds,
          durationSeconds,
          starts,
          renders,
        };
    }
  } finally {
    root.unmount();
    host.remove();
    URL.revokeObjectURL(url);
    Object.assign(platformBridge, original);
  }
}
