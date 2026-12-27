import type { Track, WaveMood } from '../types/index.ts';
import { WAVE_ARTIST_KEY_LIMIT, WAVE_HIDDEN_ARTIST_LIMIT } from '../utils/waveHistoryLimits.ts';
import { normalizeWaveArtist } from '../utils/waveIdentity.ts';

interface WaveModeSession {
  artistFeedback: Map<string, number>;
  positiveTracks: Track[];
  skippedTracks: Track[];
  briefSkips: Set<string>;
}

// Keep rapid navigation as a refresh signal. Only repeated evidence from
// the same recording and mode should change a listener's taste profile.
export function acceptWaveReaction(
  session: WaveModeSession,
  id: string,
  seconds: number,
  reaction: number,
) {
  if (reaction >= 0 || seconds >= 2) {
    if (reaction > 0) session.briefSkips.delete(id);
    return reaction;
  }
  if (session.briefSkips.has(id)) return reaction;
  session.briefSkips.add(id);
  if (session.briefSkips.size > 40)
    session.briefSkips.delete(session.briefSkips.values().next().value!);
  return 0;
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
        session = {
          artistFeedback: new Map(),
          positiveTracks: [],
          skippedTracks: [],
          briefSkips: new Set(),
        };
        modes.set(mood, session);
      }
      return session;
    },
    removePositive(matches: (track: Track) => boolean) {
      for (const session of modes.values()) {
        session.positiveTracks = session.positiveTracks.filter((track) => !matches(track));
      }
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
