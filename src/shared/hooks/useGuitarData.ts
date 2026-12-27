import { useEffect, useState } from 'react';
import { platformBridge } from '../bridge/platformBridge';
import type { GuitarChordData, SongsterrTabData, Track } from '../types';

export function useGuitarData({ track }: { track: Track | null }) {
  const [chordsData, setChords] = useState<GuitarChordData | null>(null);
  const [loadingChords, setLoadingChords] = useState(false);
  const [songsterrData, setTabs] = useState<SongsterrTabData | null>(null);
  const id = track?.id;
  const title = track?.title;
  const artist =
    typeof track?.artist === 'object' ? track.artist?.name || '' : String(track?.artist || '');
  useEffect(() => {
    setChords(null);
    setTabs(null);
    setLoadingChords(title !== undefined);
    if (title === undefined) return;
    let active = true;
    const query = { title, artist };
    void platformBridge.getChords(query).then(
      (data) => {
        if (active) {
          setChords(data);
          setLoadingChords(false);
        }
      },
      () => {
        if (active) setLoadingChords(false);
      },
    );
    void platformBridge.getSongsterrTab(query).then(
      (tabs) => {
        if (active) setTabs(tabs);
      },
      () => {
        if (active) setTabs(null);
      },
    );
    return () => {
      active = false;
    };
  }, [id, title, artist]);

  return { chordsData, loadingChords, songsterrData };
}
