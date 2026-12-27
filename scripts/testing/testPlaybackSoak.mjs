import { runAudioBrowserFixture } from './runAudioBrowserFixture.mjs';

// An isolated headless browser, local audio and a disposable profile. No accelerated clock.
const minutes = Number(process.env.SOSO_SOAK_MINUTES ?? 480);
if (!Number.isInteger(minutes) || minutes < 2 || minutes > 480)
  throw Error('SOSO_SOAK_MINUTES must be an integer from 2 to 480');
await runAudioBrowserFixture(
  'playback-soak',
  'playbackSoakRenderer.ts',
  'runPlaybackSoak',
  (minutes + Math.ceil(minutes / 8)) * 60000,
  [minutes * 60],
);
