import { use, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import init, { PlayerView } from '../../../build/karaoke/player.js';
import wasm from '../../../build/karaoke/player_bg.wasm?url';
import { platformBridge } from '../bridge/platformBridge';
import { useAudioControls, useAudioProgress, useAudioState } from '../context/AudioContext';
import { useWindowVisible } from '../hooks/useWindowVisible';
import { useLocale } from '../i18n/useLocale';
import { t } from '../i18n/locale';
import { resolveTrackCover } from '../utils/formatters';
import { TrackVideo } from './TrackVideo';
import { useGuitarPanel } from './useGuitarPanel';

const ready = init({ module_or_path: wasm });
export function NowPlayingPanel({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const locale = useLocale();
  return isOpen ? <PlayerHost key={locale} onClose={onClose} /> : null;
}

// Adapt the global audio context and the two independent React panels to the Rust view.
function PlayerHost({ onClose }: { onClose: () => void }) {
  use(ready);
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<PlayerView | null>(null);
  const [slots, setSlots] = useState<{ clip: HTMLElement; guitar: HTMLElement }>();
  const controls = useAudioControls();
  const { currentTrack: track, isPlaying, queue } = useAudioState();
  const { currentTime, duration } = useAudioProgress();
  const visible = useWindowVisible();
  const [showGuitar, setShowGuitar] = useState(false);
  const guitar = useGuitarPanel(showGuitar);
  const latest = useRef({ controls, onClose });
  useLayoutEffect(() => {
    latest.current = { controls, onClose };
  });
  useLayoutEffect(() => {
    const player = new PlayerView(
      host.current!,
      () => latest.current.controls.getPlaybackTime(),
      (action: string, time: number) => {
        const { controls, onClose } = latest.current;
        switch (action) {
          case 'prev':
            return controls.prevTrack();
          case 'next':
            return controls.nextTrack();
          case 'toggle':
            return controls.togglePlay();
          case 'seek':
            return controls.seek(time);
          case 'close':
            return onClose();
          case 'guitar':
            return setShowGuitar(true);
          case 'lyrics':
            return setShowGuitar(false);
        }
      },
      t,
    );
    view.current = player;
    setSlots({ clip: player.slot('clip'), guitar: player.slot('guitar') });
    return () => {
      view.current = null;
      player.free();
    };
  }, []);
  const artist = typeof track?.artist === 'object' ? track.artist?.name : track?.artist;
  const seconds = track?.duration || duration;
  const cover = resolveTrackCover(track);
  useLayoutEffect(() => {
    view.current?.cover(cover ?? '');
  }, [cover]);
  useLayoutEffect(() => {
    view.current?.track(track?.title ?? '', artist ?? '', seconds, platformBridge.getLyrics);
  }, [track?.id, track?.title, artist, seconds]);
  useLayoutEffect(() => {
    view.current?.guitar(showGuitar, guitar.available, guitar.tab);
  }, [showGuitar, guitar.available, guitar.tab]);
  useLayoutEffect(() => {
    view.current?.update(duration, isPlaying, visible, queue.length > 0);
  }, [currentTime, duration, isPlaying, visible, queue.length, track?.id]);
  return (
    <>
      <div ref={host} />
      {slots && createPortal(<TrackVideo visible={!showGuitar} />, slots.clip)}
      {slots && createPortal(guitar.panel, slots.guitar)}
    </>
  );
}
