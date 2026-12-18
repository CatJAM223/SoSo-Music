import type { Artist, ArtistDetails, Track } from '../../../shared/types/index.ts';
import { isValidTrackForArtist } from '../../../shared/services/parsers/soundCloudParser.ts';
import {
  parseDuration,
  extractArtistsFromRuns,
} from '../../../shared/services/parsers/youtubeMusicParser.ts';
import { catalogItems, type YouTubeCatalogClient } from './youtubeCatalogClient.ts';
interface ArtistSearch {
  searchArtists(name: string, limit: number): Promise<{ data: Artist[] }>;
  search(name: string, limit: number): Promise<{ data: Track[] }>;
}
interface DiscographySource {
  getArtist(id: string | number, name?: string): Promise<ArtistDetails | null>;
  search(name: string, limit: number): Promise<{ data: Track[] }>;
  getAlbumTracks(id?: string | number, title?: string, artist?: string): Promise<Track[]>;
}
export async function fetchArtist(
  client: YouTubeCatalogClient,
  source: ArtistSearch,
  idOrName: string | number,
  expectedArtistName?: string,
): Promise<ArtistDetails | null> {
  const rawStr = String(idOrName || '').trim();
  const strippedId = rawStr
    .replace(/^yt_art_/i, '')
    .replace(/^yt_/i, '')
    .replace(/^sc_art_/i, '')
    .replace(/^sc_/i, '')
    .trim();

  let artistBrowseId: string | null = null;
  if (strippedId.startsWith('UC') && strippedId.length >= 20) {
    artistBrowseId = strippedId;
  } else if (rawStr.startsWith('UC') && rawStr.length >= 20) {
    artistBrowseId = rawStr;
  }

  const cleanName = (
    expectedArtistName ||
    (artistBrowseId ? '' : strippedId.replace(/_/g, ' ').trim()) ||
    rawStr
  ).trim();

  const numericName = /^\d+$/.test(cleanName);
  // A numeric ID can be a SoundCloud user ID, but an explicit artist name can be numeric.
  if (!artistBrowseId && (!cleanName || (!expectedArtistName && numericName))) {
    return null;
  }

  try {
    const clientContext = client.context;

    let fallbackCover = '';
    let topTracks: Track[] = [];

    // 1. If we don't have browse ID, search specifically for the artist using PARAMS.ARTISTS
    if (!artistBrowseId) {
      const foundArtists = await source.searchArtists(cleanName, 3);
      if (foundArtists?.data && foundArtists.data.length > 0) {
        const cleanLower = cleanName.toLowerCase();
        const exact = foundArtists.data.find(
          (a) =>
            a.name.toLowerCase() === cleanLower ||
            (!numericName && isValidTrackForArtist({ title: '', artist: a } as Track, cleanName)),
        );
        if (exact?.id) {
          const bId = String(exact.id)
            .replace(/^yt_art_/, '')
            .trim();
          if (bId.startsWith('UC')) {
            artistBrowseId = bId;
            fallbackCover = exact.picture_big || exact.picture_medium || exact.picture || '';
          }
        }
      }
    }

    if (numericName && !artistBrowseId) return null;

    // 1b. If still not found, check generic search card as secondary fallback
    if (!artistBrowseId) {
      const genericJson = await client.postInnertube('/youtubei/v1/search', {
        context: clientContext,
        query: cleanName,
      });

      if (genericJson) {
        const sections =
          genericJson?.contents?.tabbedSearchResultsRenderer?.tabs?.[0]?.tabRenderer?.content
            ?.sectionListRenderer?.contents || [];

        for (const s of sections) {
          if (s.musicCardShelfRenderer) {
            const card = s.musicCardShelfRenderer;
            const cardBrowseId =
              card.title?.runs?.[0]?.navigationEndpoint?.browseEndpoint?.browseId ||
              card.onTap?.browseEndpoint?.browseId;
            if (cardBrowseId && cardBrowseId.startsWith('UC')) {
              artistBrowseId = cardBrowseId;
            }
            const thumbs = card.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
            if (thumbs.length > 0) {
              fallbackCover = thumbs.slice(-1)[0]?.url || '';
            }
          }
        }
      }
    }

    // 2. If artist browse ID is found, fetch the full official artist page
    if (artistBrowseId) {
      const artistPage = await client.postInnertube('/youtubei/v1/browse', {
        context: clientContext,
        browseId: artistBrowseId,
      });

      const header =
        artistPage?.header?.musicImmersiveHeaderRenderer ||
        artistPage?.header?.musicVisualHeaderRenderer ||
        artistPage?.header?.musicHeaderRenderer;

      const resolvedArtistName = header?.title?.runs?.[0]?.text || cleanName;
      const headerThumbs =
        header?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails ||
        header?.foregroundThumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails ||
        [];
      const artistPicture = headerThumbs.slice(-1)[0]?.url || fallbackCover;

      const albums: any[] = [];
      const catalogTracks: Track[] = [];
      const seenAlbumIds = new Set<string>();

      const tabs =
        artistPage?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content
          ?.sectionListRenderer?.contents || [];

      for (const sec of tabs) {
        const shelf = sec.musicShelfRenderer || sec.musicCarouselShelfRenderer;
        if (!shelf) continue;

        const shelfTitle = (
          shelf.header?.musicCarouselShelfBasicHeaderRenderer?.title?.runs?.[0]?.text ||
          shelf.header?.musicShelfBasicHeaderRenderer?.title?.runs?.[0]?.text ||
          shelf.title?.runs?.[0]?.text ||
          ''
        ).toLowerCase();

        let items = shelf.contents || [];
        const header = shelf.header?.musicCarouselShelfBasicHeaderRenderer;
        const more =
          header?.moreContentButton?.buttonRenderer?.navigationEndpoint?.browseEndpoint ||
          header?.title?.runs?.find((run: any) => run.navigationEndpoint?.browseEndpoint)
            ?.navigationEndpoint?.browseEndpoint;

        const isAlbumOrRelease =
          shelfTitle.includes('альбом') ||
          shelfTitle.includes('сингл') ||
          shelfTitle.includes('album') ||
          shelfTitle.includes('single') ||
          shelfTitle.includes('ep') ||
          shelfTitle.includes('релиз') ||
          shelfTitle.includes('release');

        const isSongShelf =
          shelfTitle.includes('трек') ||
          shelfTitle.includes('песн') ||
          shelfTitle.includes('song') ||
          shelfTitle.includes('track') ||
          shelfTitle.includes('popular') ||
          shelfTitle.includes('лучш');

        const isVideoShelf = shelfTitle.includes('video') || shelfTitle.includes('видео');
        if ((isAlbumOrRelease || isVideoShelf) && more?.browseId) {
          const expanded = await catalogItems(client, {
            browseId: more.browseId,
            ...(more.params ? { params: more.params } : {}),
          });
          if (expanded.length) items = expanded;
        }
        // Top songs and official videos belong to this artist; recommendations do not.
        if (
          isSongShelf ||
          isVideoShelf ||
          (!isAlbumOrRelease &&
            topTracks.length === 0 &&
            !shelfTitle.includes('похож') &&
            !shelfTitle.includes('video') &&
            !shelfTitle.includes('видео'))
        ) {
          let songItems = items;

          const bottom = shelf.bottomEndpoint?.browseEndpoint;
          if (
            bottom?.browseId &&
            (bottom.browseId.startsWith('VL') || bottom.browseId.startsWith('OLAK5uy_'))
          ) {
            const expanded = await catalogItems(client, {
              browseId: bottom.browseId,
              ...(bottom.params ? { params: bottom.params } : {}),
            });
            if (expanded.length) songItems = expanded;
          }

          for (const it of songItems) {
            const r = it.musicResponsiveListItemRenderer || it.musicTwoRowItemRenderer;
            if (!r) continue;

            const title = (
              r.title?.runs ||
              r.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs ||
              []
            )
              .map((x: any) => x.text)
              .join('')
              .trim();
            const videoId =
              r.playlistItemData?.videoId ||
              r.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer
                ?.playNavigationEndpoint?.watchEndpoint?.videoId ||
              r.navigationEndpoint?.watchEndpoint?.videoId;

            if (!title || !videoId) continue;

            const thumbs =
              r.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails ||
              r.thumbnailRenderer?.musicThumbnailRenderer?.thumbnail?.thumbnails ||
              [];
            const rawThumb = thumbs.slice(-1)[0]?.url || '';
            const hdCover = rawThumb
              ? rawThumb.replace(/=w\d+-h\d+[^?&]*/, '=w544-h544-l90-rj')
              : `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

            let durSec = 180;
            const fixedCol = r.fixedColumns?.[0]?.musicResponsiveListItemFixedColumnRenderer?.text;
            const fixedText = fixedCol?.runs?.[0]?.text || fixedCol?.simpleText;
            if (fixedText) {
              durSec = parseDuration(fixedText);
            } else if (Array.isArray(r.flexColumns)) {
              for (let colIdx = r.flexColumns.length - 1; colIdx >= 0; colIdx--) {
                const runs =
                  r.flexColumns[colIdx]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs ||
                  [];
                for (let j = runs.length - 1; j >= 0; j--) {
                  const run = runs[j];
                  const t = String(run?.text || '').trim();
                  if (/^\d+:\d+(:\d+)?$/.test(t)) {
                    durSec = parseDuration(t);
                    break;
                  }
                }
                if (durSec !== 180) break;
              }
            }

            if (durSec > 0 && durSec !== 180) {
              client.rememberDuration(videoId, durSec);
            }

            // Extract real album name from flexColumns
            let albumTitle = 'Single';
            let albumBrowseId = videoId;
            if (Array.isArray(r.flexColumns)) {
              for (let i = 1; i < r.flexColumns.length; i++) {
                const runs =
                  r.flexColumns[i]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || [];
                for (const run of runs) {
                  const bId = run.navigationEndpoint?.browseEndpoint?.browseId;
                  if (
                    bId &&
                    (bId.startsWith('MPREb_') ||
                      bId.startsWith('FEmusic_library_privately_owned_release_detail'))
                  ) {
                    albumTitle = run.text;
                    albumBrowseId = bId;
                    break;
                  }
                }
                if (albumTitle !== 'Single') break;
              }
              if (albumTitle === 'Single' && r.flexColumns.length >= 3) {
                for (let i = 2; i < r.flexColumns.length; i++) {
                  const text =
                    r.flexColumns[
                      i
                    ]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]?.text?.trim();
                  if (
                    text &&
                    !/^\d+[\s,.\d]*\s*(прослуш|просмотр|views|plays|млн|тыс)/i.test(text) &&
                    !/^\d+:\d+/.test(text)
                  ) {
                    albumTitle = text;
                    break;
                  }
                }
              }
            }

            const artistRuns =
              r.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs ||
              r.subtitle?.runs ||
              [];
            const { artistName: extractedArtist, artistBrowseId: extractedBrowseId } =
              extractArtistsFromRuns(artistRuns);
            let trackArtistName = resolvedArtistName;
            if (extractedArtist && extractedArtist !== 'Unknown Artist') {
              if (
                extractedArtist.toLowerCase().startsWith('feat') ||
                extractedArtist.toLowerCase().startsWith('ft') ||
                extractedArtist.toLowerCase().startsWith('при уч')
              ) {
                trackArtistName = `${resolvedArtistName} ${extractedArtist}`;
              } else {
                trackArtistName = extractedArtist;
              }
            }

            const track: Track = {
              id: `yt_${videoId}`,
              title,
              title_short: title,
              duration: durSec,
              preview: `https://www.youtube.com/watch?v=${videoId}`,
              artist: {
                id: `yt_art_${extractedBrowseId || artistBrowseId}`,
                name: trackArtistName,
                picture_medium: artistPicture,
                source: 'youtube',
              },
              album: {
                id: `yt_alb_${albumBrowseId}`,
                title: albumTitle,
                cover: hdCover,
                cover_small: hdCover,
                cover_medium: hdCover,
                cover_big: hdCover,
                cover_xl: hdCover,
              },
              cover_url: hdCover,
              resolvedStreamUrl: '',
              source: 'youtube',
            };
            const credited = artistRuns.some(
              (run: any) => run.navigationEndpoint?.browseEndpoint?.browseId === artistBrowseId,
            );
            if (credited || isValidTrackForArtist(track, resolvedArtistName)) {
              catalogTracks.push(track);
              if (!isVideoShelf) topTracks.push(track);
            }
          }
        }

        // Albums and Singles shelves
        if (isAlbumOrRelease) {
          for (const it of items) {
            const r = it.musicTwoRowItemRenderer || it.musicResponsiveListItemRenderer;
            if (!r) continue;

            const albumTitle = (
              r.title?.runs ||
              r.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs ||
              []
            )
              .map((x: any) => x.text)
              .join('')
              .trim();
            const browseId =
              r.navigationEndpoint?.browseEndpoint?.browseId ||
              r.title?.runs?.[0]?.navigationEndpoint?.browseEndpoint?.browseId ||
              r.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]
                ?.navigationEndpoint?.browseEndpoint?.browseId;

            if (!albumTitle || !browseId || seenAlbumIds.has(browseId)) continue;
            seenAlbumIds.add(browseId);

            const thumbs =
              r.thumbnailRenderer?.musicThumbnailRenderer?.thumbnail?.thumbnails ||
              r.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails ||
              [];
            const rawThumb = thumbs.slice(-1)[0]?.url || '';
            const hdCover = rawThumb
              ? rawThumb.replace(/=w\d+-h\d+[^?&]*/, '=w544-h544-l90-rj')
              : artistPicture;

            const subText = (
              r.subtitle?.runs ||
              r.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs ||
              []
            )
              .map((x: any) => x.text)
              .join(' • ');
            const yearMatch = subText.match(/\b(19\d\d|20\d\d)\b/);
            const releaseDate = yearMatch ? yearMatch[1] : '';

            albums.push({
              id: `yt_alb_${browseId}`,
              title: albumTitle,
              cover: hdCover,
              cover_medium: hdCover,
              cover_big: hdCover,
              cover_xl: hdCover,
              release_date: releaseDate,
              record_type:
                shelfTitle.includes('сингл') || shelfTitle.includes('single') ? 'single' : 'album',
              track_count: 0,
              artist_name: resolvedArtistName,
              artist: {
                id: `yt_art_${artistBrowseId}`,
                name: resolvedArtistName,
                picture_url: artistPicture,
              },
              source: 'youtube',
            });
          }
        }
      }

      return {
        artist: {
          id: `yt_art_${artistBrowseId}`,
          name: resolvedArtistName,
          picture: artistPicture,
          picture_medium: artistPicture,
          picture_big: artistPicture,
          picture_xl: artistPicture,
          nb_album: albums.length,
          nb_fan: 0,
          source: 'youtube',
        },
        topTracks: (topTracks.length ? topTracks : catalogTracks).slice(0, 30),
        catalogTracks: [
          ...new Map(catalogTracks.map((track) => [String(track.id), track])).values(),
        ],
        albums,
      };
    }

    // 3. Fallback to search results if browse endpoint was not reachable
    const searchRes = await source.search(cleanName, 30);
    const tracks = (searchRes.data || []).filter((track) =>
      isValidTrackForArtist(track, cleanName),
    );
    if (tracks.length === 0) return null;

    const firstTrack = tracks[0];
    const cover =
      firstTrack.album?.cover_big ||
      firstTrack.album?.cover_medium ||
      firstTrack.album?.cover ||
      '';

    return {
      artist: {
        id: `yt_art_${cleanName.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '_')}`,
        name: firstTrack.artist?.name || cleanName,
        picture: cover,
        picture_medium: cover,
        picture_big: cover,
        picture_xl: cover,
        source: 'youtube',
      },
      topTracks: tracks.slice(0, 20).map((t) => ({ ...t, source: 'youtube' })),
      albums: [],
    };
  } catch (e) {
    console.warn('[YouTubeMusicService] getArtist error:', e);
    return null;
  }
}
/**
 * Get all tracks for an artist (top tracks + tracks from all albums)
 */
export async function getArtistAllTracks(
  source: DiscographySource,
  idOrName: string | number,
  artistName?: string,
): Promise<Track[]> {
  const cleanName = (artistName || String(idOrName))
    .replace(/^yt_art_/i, '')
    .replace(/^yt_/i, '')
    .replace(/^sc_art_/i, '')
    .replace(/^sc_/i, '')
    .replace(/_/g, ' ')
    .trim();

  try {
    const details = await source.getArtist(idOrName, artistName);
    if (!details) {
      const searchRes = await source.search(cleanName, 50);
      return (searchRes.data || [])
        .filter((track) => isValidTrackForArtist(track, cleanName))
        .map((t) => ({ ...t, source: 'youtube' }));
    }

    const allTracks: Track[] = [...(details.catalogTracks || details.topTracks || [])];
    const seenVideoIds = new Set<string>();

    allTracks.forEach((t) => {
      const vid = String(t.id).replace(/^yt_/, '');
      seenVideoIds.add(vid);
    });

    // Fetch every discovered release in batches of three; retain provider order.
    if (details.albums && details.albums.length > 0) {
      const targetAlbums = details.albums;
      for (let i = 0; i < targetAlbums.length; i += 3) {
        const batch = targetAlbums.slice(i, i + 3);
        const albumResults = await Promise.allSettled(
          batch.map((alb) => source.getAlbumTracks(alb.id, alb.title, details.artist.name)),
        );

        for (const res of albumResults) {
          if (res.status === 'fulfilled' && res.value?.length > 0) {
            for (const trk of res.value) {
              const vid = String(trk.id).replace(/^yt_/, '');
              const existingIdx = allTracks.findIndex(
                (t) => String(t.id).replace(/^yt_/, '') === vid,
              );
              if (existingIdx !== -1) {
                const existing = allTracks[existingIdx];
                if (
                  (!existing.duration || existing.duration === 180) &&
                  trk.duration &&
                  trk.duration !== 180
                ) {
                  existing.duration = trk.duration;
                }
                if (
                  (!existing.album?.title || existing.album.title === 'Single') &&
                  trk.album?.title &&
                  trk.album.title !== 'Single'
                ) {
                  existing.album = trk.album;
                }
                if (details.topTracks) {
                  const topMatch = details.topTracks.find(
                    (t) => String(t.id).replace(/^yt_/, '') === vid,
                  );
                  if (topMatch) {
                    if (
                      (!topMatch.duration || topMatch.duration === 180) &&
                      trk.duration &&
                      trk.duration !== 180
                    ) {
                      topMatch.duration = trk.duration;
                    }
                    if (
                      (!topMatch.album?.title || topMatch.album.title === 'Single') &&
                      trk.album?.title &&
                      trk.album.title !== 'Single'
                    ) {
                      topMatch.album = trk.album;
                    }
                  }
                }
              } else {
                seenVideoIds.add(vid);
                allTracks.push(trk);
              }
            }
          }
        }
      }
    }

    return allTracks;
  } catch (e) {
    console.warn('[YouTubeMusicService] getArtistAllTracks error:', e);
    return [];
  }
}
