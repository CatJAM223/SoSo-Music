import type { Track, WaveMood } from '../types/index.ts';
import { WAVE_ARTIST_KEY_LIMIT, WAVE_HIDDEN_ARTIST_LIMIT } from '../utils/waveHistoryLimits.ts';
import { normalizeWaveArtist } from '../utils/waveIdentity.ts';

interface WaveModeSession {
  artistFeedback: Map<string, number>;
  positiveTracks: Track[];
  skippedTracks: Track[];
}

/** Short-lived station reactions are separate from the shared, lasting taste profile. */
export function createWaveSessionState() {
  const modes = new Map<WaveMood, WaveModeSession>();
  let hiddenArtists: ReadonlyArray<{ key: string; name: string }> = [];
  let hiddenKeys: string[] = [];
  const updateHidden = (artists: typeof hiddenArtists) => {
    hiddenArtists = artists;
    hiddenKeys = artists.map(({ key }) => key);
  };
  return {
    forMode(mood: WaveMood): WaveModeSession {
      let session = modes.get(mood);
      if (!session) {
        session = { artistFeedback: new Map(), positiveTracks: [], skippedTracks: [] };
        modes.set(mood, session);
      }
      return session;
    },
    clearFeedback() {
      modes.clear();
    },
    clear() {
      modes.clear();
      if (hiddenKeys.length) updateHidden([]);
    },
    hiddenArtists: () => hiddenArtists,
    hiddenKeys: () => hiddenKeys,
    hideArtist(name: string) {
      const key = normalizeWaveArtist(name);
      if (
        !key ||
        key.length > WAVE_ARTIST_KEY_LIMIT ||
        hiddenKeys.length >= WAVE_HIDDEN_ARTIST_LIMIT ||
        hiddenKeys.includes(key)
      )
        return undefined;
      const entry = { key, name };
      updateHidden([...hiddenArtists, entry]);
      return entry;
    },
    unhideArtist(key: string) {
      if (!hiddenKeys.includes(key)) return false;
      updateHidden(hiddenArtists.filter((artist) => artist.key !== key));
      return true;
    },
    clearHiddenArtists() {
      if (hiddenKeys.length) updateHidden([]);
    },
  };
}
