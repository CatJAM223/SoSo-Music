import { useEffect, useState } from 'react';
import { platformBridge } from '../bridge/platformBridge';
import type { Track } from '../types';
import { BoundedMap } from '../utils/boundedCache';

type Extras = { hasLyrics: boolean; hasChords: boolean };
const recent = new BoundedMap<string, Extras>(200);
const empty = { hasLyrics: false, hasChords: false };

// Player bar indicators. Only the open Rust view requests the text itself.
export function useTrackExtras(track: Track | null) {
  const trackId = track?.id ?? null;
  const title = track?.title ?? '';
  const artist =
    typeof track?.artist === 'object' ? (track.artist?.name ?? '') : String(track?.artist ?? '');
  const duration = track?.duration;
  const key = JSON.stringify([title, artist, duration]);
  const [result, setResult] = useState<{ key: string; data: Extras; isLoading: boolean } | null>(
    null,
  );
  useEffect(() => {
    if (!title || recent.has(key)) return;
    let active = true;
    const timer = setTimeout(() => {
      const data = { ...empty };
      let pending = 2;
      const publish = () => {
        if (!active) return;
        pending--;
        if (!pending) recent.set(key, data);
        setResult({
          key,
          data: { ...data },
          isLoading: pending > 0 && !data.hasLyrics && !data.hasChords,
        });
      };
      void platformBridge
        .hasLyrics(title, artist, duration)
        .then(
          (value) => {
            data.hasLyrics = value;
          },
          () => {},
        )
        .finally(publish);
      void platformBridge
        .getChords({ title, artist })
        .then(
          (value) => {
            data.hasChords = Boolean(value?.rawContent?.trim());
          },
          () => {},
        )
        .finally(publish);
    }, 350);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [key, title, artist, duration]);
  const cached = recent.get(key);
  if (cached) return { ...cached, trackId, isLoading: false };
  if (result?.key === key) return { ...result.data, trackId, isLoading: result.isLoading };
  return { ...empty, trackId, isLoading: Boolean(title) };
}
