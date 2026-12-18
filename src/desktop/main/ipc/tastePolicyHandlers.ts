import type { LibraryTasteService } from '../services/libraryTaste.ts';
import { likedTrackToTrack } from '../../../shared/utils/libraryTrack.ts';
import { waveTasteSnapshot } from '../services/waveTasteSnapshot.ts';
import { waveFamiliarArtists } from '../../../shared/utils/waveRecommendations.ts';
import type { DesktopCommandSender, DesktopCommandRegistry } from './desktopCommand.ts';
import type { LibraryServiceReader } from '../db/index.ts';
import { assertMainWindowSender } from './mainWindowHandlers.ts';

export function registerTasteProfileHandler(
  ipc: DesktopCommandRegistry,
  main: DesktopCommandSender,
  db: LibraryServiceReader,
  taste?: LibraryTasteService,
): void {
  ipc.handle('tastePolicy:profile', (event, smart, compactWave) => {
    assertMainWindowSender(event, main);
    const { revision, likes, artists, waveSeeds } = waveTasteSnapshot(db);
    if (compactWave === true) {
      // The player needs the bounded seed list and artist names, never the entire
      // library's artwork and metadata. Preserve the full profile for older callers.
      return {
        revision,
        waveSeeds,
        familiarNames: waveFamiliarArtists(likes, artists),
        likes: [],
        artists: [],
      };
    }
    if (smart === true && taste) {
      const enriched = taste.enrichCached(likes.map(likedTrackToTrack));
      return {
        revision,
        artists: [],
        likes: likes.map((row, i) => ({
          ...row,
          tags: enriched[i].tags,
          waveMetadataScope: enriched[i].waveMetadataScope,
        })),
      };
    }
    return { revision, likes, artists, waveSeeds };
  });
}
