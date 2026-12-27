import type { Track } from '../../../shared/types/index.ts';
import type { YouTubeCatalogClient } from './youtubeCatalogClient.ts';
import { parseInnerTubeShelfItem } from '../../../shared/services/parsers/youtubeMusicParser.ts';
import type { ChartRegion } from '../../../shared/utils/chartRegions.ts';
import { loadYouTubeCharts } from './youtubeCharts.ts';
import { cleanDiscoveryTracks } from '../../../shared/utils/discoveryTracks.ts';
import { readYouTubeCatalogPage } from '../../../shared/services/parsers/youtubeCatalog.ts';

type DiscoveryClient = Pick<YouTubeCatalogClient, 'context' | 'postInnertube'>;

export async function fetchYouTubeTopTracks(
  client: DiscoveryClient,
  id: string | number,
  name: string,
): Promise<Track[]> {
  const browseId = String(id).replace(/^yt_(?:art_)?/i, '');
  if (!/^UC[A-Za-z0-9_-]{18,30}$/.test(browseId)) return [];
  const page = await client.postInnertube('/youtubei/v1/browse', {
    context: client.context,
    browseId,
  });
  const sections =
    page?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content
      ?.sectionListRenderer?.contents || [];
  for (const section of sections) {
    const shelf = section.musicShelfRenderer || section.musicCarouselShelfRenderer;
    const heading =
      shelf?.header?.musicCarouselShelfBasicHeaderRenderer?.title?.runs?.[0]?.text ||
      shelf?.header?.musicShelfBasicHeaderRenderer?.title?.runs?.[0]?.text ||
      shelf?.title?.runs?.[0]?.text ||
      '';
    if (
      !/^(?:(?:top|popular) )?(?:songs|tracks)$|^(?:популярные |лучшие )?(?:песни|треки|композиции)$/i.test(
        heading.trim(),
      )
    )
      continue;
    return (shelf.contents || [])
      .map((item: { musicResponsiveListItemRenderer?: unknown } | null) =>
        parseInnerTubeShelfItem(item?.musicResponsiveListItemRenderer, undefined, {
          fallbackDuration: 0,
        }),
      )
      .filter((track: Track | null): track is Track => !!track && !track.playbackUnavailable)
      .map((track: Track) =>
        track.artist.name === 'Unknown Artist'
          ? { ...track, artist: { ...track.artist, id: `yt_art_${browseId}`, name } }
          : track,
      )
      .slice(0, 12);
  }
  return [];
}

/** Official weekly song ranking for the selected region; never a keyword search. */
export async function fetchYouTubeCharts(
  client: DiscoveryClient,
  limit: number,
  region: ChartRegion,
): Promise<{ data: Track[]; total: number; ranking?: 'music-videos' }> {
  if (region === 'GLOBAL') {
    return getChartPlaylist(client, limit, 'VLPL4fGSI1pDJn6puJdseH2Rt9sMvt9E2M4i');
  }
  try {
    const songs = await loadYouTubeCharts(region, limit, (videoIds) =>
      client.postInnertube('/youtubei/v1/music/get_queue', {
        context: client.context,
        videoIds,
      }),
    );
    if (region !== 'RU' || songs.data.length) return songs;
  } catch (error) {
    if (region !== 'RU') throw error;
  }
  const videos = await getChartPlaylist(client, limit, 'VLPL4fGSI1pDJn6cLcPmcc9b_l8oM0aJtsqL');
  return { ...videos, ranking: 'music-videos' };
}

async function getChartPlaylist(client: DiscoveryClient, limit: number, browseId: string) {
  const response = await client.postInnertube('/youtubei/v1/browse', {
    context: client.context,
    browseId,
  });
  if (!response?.contents) throw new Error('YouTube Music chart is unavailable');
  return parseDiscoveryTracks(response, limit, true);
}

export function parseDiscoveryTracks(response: unknown, limit: number, ranked = false) {
  const tracks = readYouTubeCatalogPage(response)
    .items.map((row, index): Track | null => {
      const track = parseInnerTubeShelfItem(row, undefined, { requireDuration: true });
      return track && ranked ? { ...track, chartRank: index + 1 } : track;
    })
    .filter((track): track is Track => !!track);
  return { data: cleanDiscoveryTracks(tracks, limit), total: tracks.length };
}
