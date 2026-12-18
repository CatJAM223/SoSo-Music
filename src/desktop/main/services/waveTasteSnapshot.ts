import type { LibraryServiceReader } from '../db/index.ts';
import { buildWaveTasteSeeds } from '../../../shared/utils/waveTaste.ts';
import { shuffled } from '../../../shared/utils/concurrentTasks.ts';
import type { TastePolicySnapshot } from '../../../shared/types/tastePolicy.ts';
import { createTasteTrackExclusionMatcher } from '../../../shared/utils/tastePolicy.ts';

function read(db: LibraryServiceReader, policy: TastePolicySnapshot) {
  const excluded = createTasteTrackExclusionMatcher(policy);
  const likes = db.getTasteLikedTracks();
  const disliked = db.getDislikedTrackIds();
  const history = db
    .getWaveTasteTracks(30)
    .filter((track) => !excluded(track))
    .map((track) => ({ ...track, artist: { name: track.artist } }));
  const artists = [
    ...db.getFollowedArtists(),
    ...db.getScrobbledTopArtists(30).filter((artist) => artist.score > 0),
  ];
  return {
    revision: policy.revision,
    likes,
    artists,
    disliked,
    waveSeeds: buildWaveTasteSeeds(
      shuffled(likes),
      [],
      history,
      db.getPlaylistWaveTracks().filter((track) => !excluded(track)),
      disliked,
    ),
  };
}
type Snapshot = ReturnType<typeof read>;
const cache = new WeakMap<
  LibraryServiceReader,
  { revision: number; at: number; value: Snapshot }
>();
/** Invalidate on every database mutation; recency weights also refresh during idle sessions. */
export function waveTasteSnapshot(
  db: LibraryServiceReader,
  policy = db.getTastePolicy(),
): Snapshot {
  const revision = db.getChangeRevision?.();
  const previous = cache.get(db);
  if (
    revision !== undefined &&
    previous?.revision === revision &&
    previous.value.revision === policy.revision &&
    Date.now() - previous.at < 30_000
  )
    return previous.value;
  const value = read(db, policy);
  if (revision !== undefined) cache.set(db, { revision, at: Date.now(), value });
  return value;
}
