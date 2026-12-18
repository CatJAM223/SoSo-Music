import type { Track } from '../../../shared/types/index.ts';
import {
  parseDuration,
  extractArtistsFromRuns,
} from '../../../shared/services/parsers/youtubeMusicParser.ts';
import { catalogItems, type YouTubeCatalogClient } from './youtubeCatalogClient.ts';
/**
 * Resolves an album's official InnerTube browseId (MPREb_*) via PARAMS.ALBUMS search
 */
export async function resolveAlbumBrowseId(
  client: YouTubeCatalogClient,
  albumTitle: string,
  artistName?: string,
): Promise<string | null> {
  if (!albumTitle || albumTitle === 'Single') return null;
  const cleanTitle = albumTitle.trim();
  const cleanArtist = (artistName || '').trim();
  const query = cleanArtist ? `${cleanTitle} ${cleanArtist}` : cleanTitle;

  try {
    const json = await client.postInnertube('/youtubei/v1/search', {
      context: client.context,
      query,
      params: client.params.ALBUMS,
    });

    const sectionList =
      json?.contents?.tabbedSearchResultsRenderer?.tabs?.[0]?.tabRenderer?.content
        ?.sectionListRenderer?.contents || [];

    for (const section of sectionList) {
      const shelf = section.musicShelfRenderer || section.itemSectionRenderer;
      const contents = shelf?.contents || [];
      for (const it of contents) {
        const r = it.musicResponsiveListItemRenderer;
        if (!r) continue;
        const browseId =
          r.navigationEndpoint?.browseEndpoint?.browseId ||
          r.title?.runs?.[0]?.navigationEndpoint?.browseEndpoint?.browseId ||
          r.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]
            ?.navigationEndpoint?.browseEndpoint?.browseId;
        if (browseId && (browseId.startsWith('MPREb_') || browseId.startsWith('OLAK5uy_'))) {
          return browseId;
        }
      }
    }
  } catch (e) {
    console.warn('[YouTubeMusicService] resolveAlbumBrowseId error:', e);
  }
  return null;
}

/**
 * Get all tracks from a YouTube Music album
 */
export async function getAlbumTracks(
  client: YouTubeCatalogClient,
  albumIdOrBrowseId?: string | number,
  albumTitle?: string,
  artistName?: string,
): Promise<Track[]> {
  if (!albumIdOrBrowseId && !albumTitle) return [];

  let rawId = String(albumIdOrBrowseId || '')
    .replace(/^(yt_alb_|yt_)/i, '')
    .trim();

  // If ID is not a real YouTube Music browse ID (MPREb_ or OLAK5uy_), resolve via ALBUMS filter
  if (
    !rawId.startsWith('MPREb_') &&
    !rawId.startsWith('OLAK5uy_') &&
    albumTitle &&
    albumTitle !== 'Single'
  ) {
    const resolvedBrowseId = await resolveAlbumBrowseId(client, albumTitle, artistName);
    if (resolvedBrowseId) {
      rawId = resolvedBrowseId;
    }
  }

  if (!rawId) return [];

  try {
    const albumPage = await client.postInnertube('/youtubei/v1/browse', {
      context: client.context,
      browseId: rawId,
    });

    const twoCol = albumPage?.contents?.twoColumnBrowseResultsRenderer;
    const tabHeader =
      twoCol?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer?.contents?.[0]
        ?.musicResponsiveHeaderRenderer;
    const header =
      albumPage?.header?.musicDetailHeaderRenderer ||
      albumPage?.header?.musicResponsiveHeaderRenderer ||
      tabHeader;

    const resolvedAlbumTitle = header?.title?.runs?.[0]?.text || albumTitle || 'Album';
    const resolvedArtist =
      header?.straplineTextOne?.runs?.[0]?.text ||
      header?.subtitle?.runs?.find((r: any) =>
        r.navigationEndpoint?.browseEndpoint?.browseId?.startsWith('UC'),
      )?.text ||
      artistName ||
      'Artist';

    const headerThumbs =
      header?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails ||
      albumPage?.header?.musicDetailHeaderRenderer?.thumbnail?.musicThumbnailRenderer?.thumbnail
        ?.thumbnails ||
      albumPage?.header?.musicImmersiveHeaderRenderer?.thumbnail?.musicThumbnailRenderer?.thumbnail
        ?.thumbnails ||
      tabHeader?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails ||
      [];
    const rawThumb = headerThumbs.slice(-1)[0]?.url || '';
    const hdCover = rawThumb ? rawThumb.replace(/=w\d+-h\d+[^?&]*/, '=w544-h544-l90-rj') : '';

    const contents = await catalogItems(client, { browseId: rawId }, albumPage);

    const tracks: Track[] = [];

    for (let i = 0; i < contents.length; i++) {
      const it = contents[i];
      const r = it.musicResponsiveListItemRenderer;
      if (!r) continue;

      const title = (
        r.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || []
      )
        .map((x: any) => x.text)
        .join('')
        .trim();
      const videoId =
        r.playlistItemData?.videoId ||
        r.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer
          ?.playNavigationEndpoint?.watchEndpoint?.videoId ||
        r.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]
          ?.navigationEndpoint?.watchEndpoint?.videoId;

      if (!title || !videoId) continue;

      let durSec = 180;
      const fixedCol = r.fixedColumns?.[0]?.musicResponsiveListItemFixedColumnRenderer?.text;
      const durText = fixedCol?.runs?.[0]?.text || fixedCol?.simpleText;
      if (durText) {
        durSec = parseDuration(durText);
      } else if (Array.isArray(r.flexColumns)) {
        for (let colIdx = r.flexColumns.length - 1; colIdx >= 0; colIdx--) {
          const runs =
            r.flexColumns[colIdx]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || [];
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

      const artistRuns =
        r.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs ||
        r.subtitle?.runs ||
        [];
      const { artistName: extractedArtist, artistBrowseId: extractedBrowseId } =
        extractArtistsFromRuns(artistRuns);
      let trackArtist = resolvedArtist;
      if (extractedArtist && extractedArtist !== 'Unknown Artist') {
        if (
          extractedArtist.toLowerCase().startsWith('feat') ||
          extractedArtist.toLowerCase().startsWith('ft') ||
          extractedArtist.toLowerCase().startsWith('при уч')
        ) {
          trackArtist = `${resolvedArtist} ${extractedArtist}`;
        } else {
          trackArtist = extractedArtist;
        }
      }

      tracks.push({
        id: `yt_${videoId}`,
        title,
        title_short: title,
        duration: durSec,
        preview: `https://www.youtube.com/watch?v=${videoId}`,
        artist: {
          id: `yt_art_${extractedBrowseId || (trackArtist || 'Unknown').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '_')}`,
          name: trackArtist,
          picture_medium: hdCover,
          source: 'youtube',
        },
        album: {
          id: `yt_alb_${rawId}`,
          title: resolvedAlbumTitle,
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

    return tracks;
  } catch (e) {
    console.warn('[YouTubeMusicService] getAlbumTracks error:', e);
    return [];
  }
}
