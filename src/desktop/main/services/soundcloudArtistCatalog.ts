import type { Track, Artist, ArtistDetails, Album } from '../../../shared/types/index.ts';
import type {
  SoundCloudPage,
  SoundCloudUser,
  SoundCloudPlaylist,
  SoundCloudTrack,
} from '../../../shared/types/soundcloud.ts';
import { streamWait, assertStreamResolveActive } from './streamResolveContext.ts';
import { fixMojibake } from '../../../shared/utils/formatters.ts';
import { normalizeText } from '../../../shared/utils/artistParser.ts';
import {
  transformSCTracks,
  transformSCTrack,
  isValidTrackForArtist,
  toSoundCloudHdCover,
  extractPlaylistCover,
  fetchSoundCloudPlaylistTrackDetails,
} from '../../../shared/services/parsers/soundCloudParser.ts';

interface CatalogClient {
  fetch<T>(endpoint: string): Promise<T | null>;
  key(): Promise<string>;
  artist(id: string | number, name: string): Promise<ArtistDetails | null>;
}
type AlbumInfo = { id: string | number; title: string; cover: string };
function applyAlbum(track: Track, albums: ReadonlyMap<string | number, AlbumInfo>) {
  if (track.album?.title && track.album.title !== 'Single') return;
  const rawId = String(track.id).replace(/^sc_/i, '');
  const album = albums.get(track.id) ?? albums.get(rawId) ?? albums.get(Number(rawId));
  if (!album) return;
  track.album = {
    id: album.id,
    title: album.title,
    cover: album.cover || track.album?.cover,
    cover_medium: album.cover || track.album?.cover_medium,
    cover_big: album.cover || track.album?.cover_big,
    cover_xl: album.cover || track.album?.cover_xl,
  };
}
export async function fetchSoundCloudArtist(
  client: CatalogClient,
  idOrName: string | number,
  expectedArtistName?: string,
): Promise<ArtistDetails | null> {
  if (!idOrName) return null;
  const query = String(idOrName).trim();
  const cleanUserQuery = query
    .replace(/^sc_art_/i, '')
    .replace(/^sc_/i, '')
    .trim();
  const numericName = /^\d+$/.test(query) && query === expectedArtistName?.trim();

  try {
    const clientId = await client.key();
    let userData: SoundCloudUser | null = null;

    if (/^\d+$/.test(cleanUserQuery) && !numericName) {
      userData = await client.fetch<SoundCloudUser>(
        `https://api-v2.soundcloud.com/users/${cleanUserQuery}?client_id=${clientId}`,
      );
      // If numeric user ID belongs to a third-party uploader/reposter rather than the expected artist,
      // discard it and search for the real artist by name.
      if (userData && expectedArtistName) {
        const fetchedUsername = userData.username || '';
        const normFetched = normalizeText(fetchedUsername);
        const normExpected = normalizeText(expectedArtistName);
        if (
          normFetched !== normExpected &&
          !isValidTrackForArtist(
            { title: '', artist: { name: fetchedUsername } },
            expectedArtistName,
          )
        ) {
          console.debug(
            `[SoundCloudService] Numeric user ${cleanUserQuery} ("${fetchedUsername}") does not match expected artist "${expectedArtistName}". Falling back to search.`,
          );
          userData = null;
        }
      }
    }

    if (!userData) {
      const searchQuery = (expectedArtistName || cleanUserQuery).trim();
      const searchJson = await client.fetch<SoundCloudPage<SoundCloudUser>>(
        `https://api-v2.soundcloud.com/search/users?q=${encodeURIComponent(searchQuery)}&client_id=${clientId}&limit=10`,
      );
      const users = (searchJson?.collection || []).filter((user) => {
        const name = fixMojibake(user.username || '');
        return numericName
          ? name.trim() === searchQuery
          : isValidTrackForArtist({ title: '', artist: { name } }, searchQuery);
      });
      if (users.length > 0) {
        const cleanLower = searchQuery.toLowerCase().trim();
        users.sort((a, b) => {
          const aExact = a.username?.toLowerCase().trim() === cleanLower ? 1 : 0;
          const bExact = b.username?.toLowerCase().trim() === cleanLower ? 1 : 0;
          if (aExact !== bExact) return bExact - aExact;
          const aScore =
            (a.followers_count || 0) + ((a.track_count || 0) + (a.playlist_count || 0)) * 50;
          const bScore =
            (b.followers_count || 0) + ((b.track_count || 0) + (b.playlist_count || 0)) * 50;
          return bScore - aScore;
        });
        userData = users[0];
      }
    }

    if (!userData || !userData.id) return null;

    const rawAvatar = userData.avatar_url || '';
    const hdAvatar = toSoundCloudHdCover(rawAvatar);

    const artist: Artist = {
      id: `sc_art_${userData.id}`,
      name: userData.username,
      picture: hdAvatar || rawAvatar,
      picture_medium: hdAvatar || rawAvatar,
      picture_big: hdAvatar || rawAvatar,
      picture_xl: hdAvatar || rawAvatar,
      nb_album: userData.playlist_count || 0,
      nb_fan: userData.followers_count || 0,
      source: 'soundcloud',
    };

    // Fetch tracks, toptracks, albums, playlists, and related artists (from GooseOb/music_plr)
    const [tracksRes, topTracksRes, albumsRes, playlistsRes, playlistsNoAlbumsRes, relatedRes] =
      await Promise.allSettled([
        client.fetch<SoundCloudPage<SoundCloudTrack>>(
          `https://api-v2.soundcloud.com/users/${userData.id}/tracks?client_id=${clientId}&limit=50`,
        ),
        client.fetch<SoundCloudPage<SoundCloudTrack>>(
          `https://api-v2.soundcloud.com/users/${userData.id}/toptracks?client_id=${clientId}&limit=50`,
        ),
        fetchCollectionPages(
          client,
          `https://api-v2.soundcloud.com/users/${userData.id}/albums?client_id=${clientId}&limit=50`,
        ),
        fetchCollectionPages(
          client,
          `https://api-v2.soundcloud.com/users/${userData.id}/playlists?client_id=${clientId}&limit=50`,
        ),
        fetchCollectionPages(
          client,
          `https://api-v2.soundcloud.com/users/${userData.id}/playlists_without_albums?client_id=${clientId}&limit=50`,
        ),
        client.fetch<SoundCloudPage<SoundCloudUser>>(
          `https://api-v2.soundcloud.com/users/${userData.id}/relatedartists?client_id=${clientId}&limit=10`,
        ),
      ]);

    const rawTopTracks =
      topTracksRes.status === 'fulfilled' ? topTracksRes.value?.collection || [] : [];
    const rawNormalTracks =
      tracksRes.status === 'fulfilled' ? tracksRes.value?.collection || [] : [];
    // Prioritize actual top tracks, falling back to chronological tracks
    const rawTracks = rawTopTracks.length > 0 ? rawTopTracks : rawNormalTracks;
    const rawAlbums = albumsRes.status === 'fulfilled' ? albumsRes.value?.collection || [] : [];
    const rawPlaylists =
      playlistsRes.status === 'fulfilled' ? playlistsRes.value?.collection || [] : [];
    const rawPlaylistsNoAlbums =
      playlistsNoAlbumsRes.status === 'fulfilled'
        ? playlistsNoAlbumsRes.value?.collection || []
        : [];

    const allRawCollections = [...rawAlbums, ...rawPlaylists, ...rawPlaylistsNoAlbums];
    const seenAlbumIds = new Set<string | number>();
    const albums: Album[] = [];
    const trackIdToAlbumMap = new Map<string | number, AlbumInfo>();

    for (const p of allRawCollections) {
      if (!p || !p.id || seenAlbumIds.has(p.id)) continue;

      // Skip reposted playlists of other users
      const isOwner = !p.user_id || p.user_id === userData.id || p.user?.id === userData.id;
      if (!isOwner) continue;

      seenAlbumIds.add(p.id);

      const cover = extractPlaylistCover(p, hdAvatar || rawAvatar);
      const albumTitle = fixMojibake(p.title || '') || 'Album';

      const trkCount = p.track_count || (p.tracks ? p.tracks.length : 0);
      const rawSetType = (p.set_type || '').toLowerCase();
      let recordType: 'album' | 'ep' | 'single' | 'compilation' = 'album';
      if (rawSetType === 'ep' || (trkCount >= 2 && trkCount <= 5)) {
        recordType = 'ep';
      } else if (rawSetType === 'single' || trkCount === 1) {
        recordType = 'single';
      } else if (rawSetType === 'compilation') {
        recordType = 'compilation';
      } else if (rawSetType === 'album' || p.is_album) {
        recordType = 'album';
      }

      albums.push({
        id: p.id,
        title: albumTitle,
        cover: cover,
        cover_medium: cover,
        cover_big: cover,
        cover_xl: cover,
        release_date: p.release_date || p.created_at,
        record_type: recordType,
        track_count: trkCount,
        artist: {
          id: artist.id,
          name: artist.name,
        },
      });

      // Map tracks inside this album (both number and string keys)
      for (const trk of p.tracks || []) {
        if (trk?.id) {
          trackIdToAlbumMap.set(trk.id, { id: p.id, title: albumTitle, cover });
          trackIdToAlbumMap.set(String(trk.id), { id: p.id, title: albumTitle, cover });
        }
      }
    }

    // Sort albums newest first
    albums.sort((a, b) => {
      const dateA = a.release_date ? new Date(a.release_date).getTime() : 0;
      const dateB = b.release_date ? new Date(b.release_date).getTime() : 0;
      return dateB - dateA;
    });

    const topTracks = transformSCTracks(rawTracks);
    for (const track of topTracks) applyAlbum(track, trackIdToAlbumMap);

    const similarArtists: {
      id: string | number;
      name: string;
      picture?: string;
      stat?: string;
    }[] = [];
    if (relatedRes.status === 'fulfilled' && Array.isArray(relatedRes.value?.collection)) {
      for (const rel of relatedRes.value.collection) {
        if (!rel || !rel.username) continue;
        similarArtists.push({
          id: `sc_art_${rel.id}`,
          name: rel.username,
          picture: toSoundCloudHdCover(rel.avatar_url),
          stat: rel.followers_count ? `${rel.followers_count} подписчиков` : undefined,
        });
      }
    }

    return {
      artist,
      topTracks,
      albums,
      similarArtists: similarArtists.slice(0, 10),
    };
  } catch (e) {
    console.error('[SoundCloudService] getArtist error:', e);
    return null;
  }
}

/**
 * Get all tracks for an artist on SoundCloud with album resolution
 */
export async function fetchSoundCloudDiscography(
  client: CatalogClient,
  artistId: string | number,
  artistName: string,
): Promise<Track[]> {
  const tracksMap = new Map<string, Track>();
  const cleanUserId = String(artistId)
    .replace(/^sc_art_/i, '')
    .replace(/^sc_/i, '')
    .trim();

  let numericUserId = /^\d+$/.test(cleanUserId) ? cleanUserId : null;
  if (!numericUserId) {
    try {
      const artistDetails = await client.artist(artistId, artistName);
      if (artistDetails?.artist?.id) {
        const resolvedId = String(artistDetails.artist.id)
          .replace(/^sc_art_/i, '')
          .replace(/^sc_/i, '')
          .trim();
        if (/^\d+$/.test(resolvedId)) {
          numericUserId = resolvedId;
        }
      }
    } catch (err) {
      console.debug('[SoundCloudService] getArtistAllTracks user resolution error:', err);
    }
  }

  try {
    const clientId = await client.key();
    const promises: Promise<SoundCloudPage<SoundCloudPlaylist> | null>[] = [];

    if (numericUserId) {
      promises.push(
        fetchCollectionPages(
          client,
          `https://api-v2.soundcloud.com/users/${numericUserId}/tracks?client_id=${clientId}&limit=100`,
        ),
      );
      promises.push(
        fetchCollectionPages(
          client,
          `https://api-v2.soundcloud.com/users/${numericUserId}/albums?client_id=${clientId}&limit=50`,
        ),
      );
      promises.push(
        fetchCollectionPages(
          client,
          `https://api-v2.soundcloud.com/users/${numericUserId}/playlists?client_id=${clientId}&limit=50`,
        ),
      );
    }
    if (artistName) {
      promises.push(
        client.fetch<SoundCloudPage<SoundCloudTrack>>(
          `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(artistName)}&client_id=${clientId}&limit=50`,
        ),
      );
    }

    const results = await Promise.allSettled(promises);
    const trackIdToAlbumMap = new Map<string | number, AlbumInfo>();

    const releaseTracks: SoundCloudTrack[] = [];
    // First extract album/playlist track associations
    for (const res of results) {
      if (res.status === 'fulfilled' && Array.isArray(res.value?.collection)) {
        for (const item of res.value.collection) {
          if (
            Array.isArray(item.tracks) &&
            item.tracks.length > 0 &&
            item.title &&
            (!item.user?.id || !numericUserId || String(item.user.id) === numericUserId)
          ) {
            releaseTracks.push(...item.tracks);
            const albumTitle = fixMojibake(item.title);
            const cover = extractPlaylistCover(item, item.user?.avatar_url);
            for (const trk of item.tracks) {
              if (trk?.id) {
                if (!trackIdToAlbumMap.has(trk.id))
                  trackIdToAlbumMap.set(trk.id, { id: item.id, title: albumTitle, cover });
              }
            }
          }
        }
      }
    }

    // Album pages may contain recordings absent from the public user-track feed.
    const full = await fetchSoundCloudPlaylistTrackDetails(releaseTracks, (ids) =>
      client.fetch<SoundCloudTrack[]>(
        `https://api-v2.soundcloud.com/tracks?ids=${ids.join(',')}&client_id=${clientId}`,
      ),
    );
    const hydrated = releaseTracks
      .map((item) => (item?.title ? item : full.get(String(item?.id))))
      .filter((track): track is SoundCloudTrack => !!track);
    results.push({ status: 'fulfilled', value: { collection: hydrated } });

    // Now process all tracks and assign real albums
    for (const res of results) {
      if (res.status === 'fulfilled' && Array.isArray(res.value?.collection)) {
        for (const item of res.value.collection) {
          if (item.kind === 'playlist') continue;
          const transformed = transformSCTrack(item);
          if (
            transformed &&
            transformed.id &&
            !tracksMap.has(String(transformed.id)) &&
            (!artistName ||
              isValidTrackForArtist(transformed, artistName) ||
              (!!numericUserId && String(item.user?.id ?? item.user_id ?? '') === numericUserId))
          ) {
            applyAlbum(transformed, trackIdToAlbumMap);
            tracksMap.set(String(transformed.id), transformed);
          }
        }
      }
    }
  } catch (e) {
    console.error('[SoundCloudService] getArtistAllTracks error:', e);
  }

  return Array.from(tracksMap.values());
}

/** Follow provider pagination without allowing repeated pages or arbitrary relay destinations. */
async function fetchCollectionPages(
  client: CatalogClient,
  endpoint: string,
): Promise<SoundCloudPage<SoundCloudPlaylist>> {
  const initial = new URL(endpoint);
  const pages = new Set<string>();
  const collection: SoundCloudPlaylist[] = [];
  let next = endpoint;
  while (next && pages.size < 100) {
    assertStreamResolveActive();
    const url = new URL(next, initial);
    if (url.origin !== initial.origin || url.pathname !== initial.pathname || pages.has(url.href))
      break;
    pages.add(url.href);
    const response = await streamWait(client.fetch<SoundCloudPage<SoundCloudPlaylist>>(url.href));
    if (!Array.isArray(response?.collection)) break;
    collection.push(...response.collection);
    next = typeof response.next_href === 'string' ? response.next_href : '';
  }
  return { collection };
}
