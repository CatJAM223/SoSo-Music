import { assertStreamResolveActive, streamWait } from './streamResolveContext.ts';
import { createStreamResolveError } from '../../../shared/utils/streamResolveError.ts';
import type { Album, Artist, Track } from '../../../shared/types/index.ts';
import {
  parseDuration,
  parseInnerTubeShelfItem,
  extractArtistsFromRuns,
  parseAlbumSearchResults,
} from '../../../shared/services/parsers/youtubeMusicParser.ts';
import type { YouTubeCatalogClient } from './youtubeCatalogClient.ts';
export async function searchTracks(
  client: YouTubeCatalogClient,
  cleanQ: string,
  limit: number,
  signal?: AbortSignal,
) {
  const tracks: Track[] = [];
  let receivedSearchResponse = false;
  let failedSearchResponse = false;
  const seenIds = new Set<string>();
  const officialIds = new Set<string>();

  const parseShelfItems = (shelf: any) => {
    if (!shelf?.contents) return;
    for (const item of shelf.contents) {
      const r = item.musicResponsiveListItemRenderer;
      if (!r) continue;
      const track = parseInnerTubeShelfItem(r);
      if (!track) continue;
      const videoId = String(track.id).replace(/^yt_/, '');
      if (seenIds.has(videoId)) continue;
      seenIds.add(videoId);

      // Priority for official studio audio release (MUSIC_VIDEO_TYPE_ATV)
      const videoType =
        r.navigationEndpoint?.watchEndpoint?.watchEndpointMusicSupportedConfigs
          ?.watchEndpointMusicConfig?.musicVideoType;
      if (videoType === 'MUSIC_VIDEO_TYPE_ATV') officialIds.add(String(track.id));
      tracks.push(track);
      if (tracks.length >= limit) break;
    }
  };

  async function sections(params?: string) {
    const response = await streamWait(
      client.postInnertube(
        '/youtubei/v1/search',
        { context: client.context, query: cleanQ, ...(params ? { params } : {}) },
        signal,
      ),
    );
    receivedSearchResponse ||= !!response?.contents;
    failedSearchResponse ||= !response?.contents;
    return (
      response?.contents?.tabbedSearchResultsRenderer?.tabs?.[0]?.tabRenderer?.content
        ?.sectionListRenderer?.contents ?? []
    );
  }
  function parseSection(s: any) {
    if (s.musicShelfRenderer) {
      parseShelfItems(s.musicShelfRenderer);
    } else if (s.itemSectionRenderer?.contents) {
      for (const c of s.itemSectionRenderer.contents) {
        if (c.musicResponsiveListItemRenderer) {
          parseShelfItems({ contents: [c] });
        } else if (c.musicShelfRenderer) {
          parseShelfItems(c.musicShelfRenderer);
        }
      }
    }
  }
  for (const section of await sections(client.params.SONGS)) parseSection(section);
  if (tracks.length < limit) {
    for (const section of await sections(client.params.VIDEOS)) {
      parseSection(section);
      if (tracks.length >= limit) break;
    }
  }
  // Unfiltered search also has top match cards, useful for sparse results.
  if (tracks.length < 5) {
    for (const s of await sections()) {
      // Top Match Card (musicCardShelfRenderer)
      if (s.musicCardShelfRenderer) {
        const card = s.musicCardShelfRenderer;
        const title = card.title?.runs?.map((r: any) => r.text).join('') || '';
        const videoId = card.title?.runs?.[0]?.navigationEndpoint?.watchEndpoint?.videoId;
        const subtitleRuns = card.subtitle?.runs || [];

        const { artistName: extractedCardArtist } = extractArtistsFromRuns(subtitleRuns);
        let artistName = extractedCardArtist !== 'Unknown Artist' ? extractedCardArtist : '';
        let durationSec = 0;

        for (const run of subtitleRuns) {
          if (/^\d+:\d+(:\d+)?$/.test(String(run.text || '').trim())) {
            durationSec = parseDuration(String(run.text).trim());
            break;
          }
        }

        if (!artistName && subtitleRuns.length >= 3) {
          artistName = subtitleRuns[2]?.text || '';
        }

        const thumbs = card.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
        const rawThumb = thumbs.slice(-1)[0]?.url || '';
        const hdCover = rawThumb
          ? rawThumb.replace(/=w\d+-h\d+[^?&]*/, '=w544-h544-l90-rj')
          : videoId
            ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
            : '';

        if (videoId && !seenIds.has(videoId)) {
          seenIds.add(videoId);
          tracks.unshift({
            id: `yt_${videoId}`,
            title,
            title_short: title,
            duration: durationSec,
            preview: `https://www.youtube.com/watch?v=${videoId}`,
            artist: {
              id: `yt_art_${(artistName || 'Unknown').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '_')}`,
              name: artistName || 'Unknown Artist',
              picture_medium: hdCover,
              source: 'youtube',
            },
            album: {
              id: `yt_alb_${videoId}`,
              title: 'Single',
              cover: hdCover,
              cover_small: hdCover,
              cover_medium: hdCover,
              cover_big: hdCover,
              cover_xl: hdCover,
            },
            cover_url: hdCover,
            resolvedStreamUrl: '',
            source: 'youtube',
          });
        }

        // Also parse items inside card if artist card
        if (card.contents) {
          parseShelfItems({ contents: card.contents });
        }
      }

      parseSection(s);
    }
  }

  tracks.sort(
    (a, b) => Number(officialIds.has(String(b.id))) - Number(officialIds.has(String(a.id))),
  );
  const result = { data: tracks.slice(0, limit), total: tracks.length };
  return {
    result,
    cacheable: receivedSearchResponse && (!failedSearchResponse || result.data.length > 0),
  };
}
/**
 * Fast official artist search on YouTube Music using PARAMS.ARTISTS
 */
export async function searchArtists(
  client: YouTubeCatalogClient,
  query: string,
  limit: number = 6,
  strict = false,
): Promise<{ data: Artist[] }> {
  assertStreamResolveActive();
  if (!query || !query.trim()) return { data: [] };
  const cleanQ = query.trim();

  try {
    const clientContext = client.context;
    const json = await client.postInnertube('/youtubei/v1/search', {
      context: clientContext,
      query: cleanQ,
      params: client.params.ARTISTS,
    });
    if (strict && !json?.contents) throw createStreamResolveError('provider');

    const sectionList =
      json?.contents?.tabbedSearchResultsRenderer?.tabs?.[0]?.tabRenderer?.content
        ?.sectionListRenderer?.contents || [];

    const artists: Artist[] = [];
    const seenBrowseIds = new Set<string>();

    for (const section of sectionList) {
      const shelf = section.musicShelfRenderer || section.itemSectionRenderer;
      const contents = shelf?.contents || [];

      for (const item of contents) {
        const r = item.musicResponsiveListItemRenderer;
        if (!r) continue;

        const name =
          r.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]?.text;
        const browseId =
          r.navigationEndpoint?.browseEndpoint?.browseId ||
          r.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]
            ?.navigationEndpoint?.browseEndpoint?.browseId;

        if (!name || !browseId || seenBrowseIds.has(browseId)) continue;
        seenBrowseIds.add(browseId);

        const thumbs =
          r.thumbnailRenderer?.musicThumbnailRenderer?.thumbnail?.thumbnails ||
          r.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails ||
          [];
        const rawThumb = thumbs.slice(-1)[0]?.url || '';
        const hdPic = rawThumb ? rawThumb.replace(/=w\d+-h\d+[^?&]*/, '=w544-h544-l90-rj') : '';

        artists.push({
          id: `yt_art_${browseId}`,
          name,
          picture: hdPic,
          picture_medium: hdPic,
          picture_big: hdPic,
          picture_xl: hdPic,
          source: 'youtube',
        });

        if (artists.length >= limit) break;
      }
      if (artists.length >= limit) break;
    }

    return { data: artists };
  } catch (e) {
    console.warn('[YouTubeMusicService] searchArtists error:', e);
    assertStreamResolveActive();
    if (strict) throw e;
    return { data: [] };
  }
}

/** Search official releases directly so album-name queries work in autocomplete. */
export async function searchAlbums(
  client: YouTubeCatalogClient,
  query: string,
  limit: number = 5,
): Promise<Album[]> {
  if (!query || query.trim().length < 2) return [];
  const cleanQ = query.trim();

  try {
    const json = await client.postInnertube('/youtubei/v1/search', {
      context: client.context,
      query: cleanQ,
      params: client.params.ALBUMS,
    });
    return parseAlbumSearchResults(json, limit);
  } catch (e) {
    console.warn('[YouTubeMusicService] searchAlbums error:', e);
    return [];
  }
}
