import { personalWave } from './wavePersonal';
import type { Track } from '../types';

// Passive tap on the playing element. No microphone access or additional media requests.
export function measureTrack(
  audio: HTMLAudioElement & { captureStream?: () => MediaStream },
  track: Track,
) {
  if (!audio.captureStream || (personalWave.read(track).features?.seconds || 0) >= 36) return;
  let context: AudioContext | undefined,
    stream: MediaStream | undefined,
    node: AudioWorkletNode | undefined;
  let disposed = false;
  const close = () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(limit);
    window.removeEventListener('pagehide', close);
    personalWave.flush();
    if (node) {
      node.port.onmessage = null;
      node.disconnect();
      node.port.close();
    }
    stream?.getTracks().forEach((t) => t.stop());
    void context?.close().catch(() => {});
  };
  const limit = setTimeout(close, 45000);
  window.addEventListener('pagehide', close);
  void (async () => {
    context = new AudioContext({ sampleRate: 48000 });
    await context.audioWorklet.addModule(
      new URL('compute/soso-normalization.js', document.baseURI).href,
    );
    if (disposed || audio.paused || !audio.captureStream) return close();
    stream = audio.captureStream();
    const source = context.createMediaStreamSource(stream);
    node = new AudioWorkletNode(context, 'soso-rhythm', {
      channelCount: 1,
      channelCountMode: 'explicit',
      outputChannelCount: [1],
    });
    node.port.onmessage = ({ data }) => {
      if (disposed || !Number.isFinite(data?.energy)) return;
      // Intermediate estimates stay available in memory until cleanup or user feedback.
      personalWave.measure(track, data);
      if (data.seconds >= 36) close();
    };
    node.onprocessorerror = close;
    source.connect(node);
    node.connect(context.destination);
    await context.resume();
  })().catch(close);
  return close;
}
