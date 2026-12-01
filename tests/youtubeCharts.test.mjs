import test from 'node:test';
import assert from 'node:assert/strict';
import { YouTubeMusicService } from '../src/desktop/main/services/youtubeMusic.ts';
import { MusicAggregatorService } from '../src/desktop/main/services/musicAggregator.ts';
import { YouTubeMusicTransport } from '../src/desktop/main/services/youtubeMusicTransport.ts';
import { loadYouTubeCharts } from '../src/desktop/main/services/youtubeCharts.ts';

const videoId = (i) => `song${String(i).padStart(7, '0')}`;
const playlistItem = (id) => ({
  musicResponsiveListItemRenderer: {
    playlistItemData: { videoId: id },
    flexColumns: ['Winter Morning', 'An Artist'].map((text) => ({
      musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text }] } },
    })),
    fixedColumns: [
      { musicResponsiveListItemFixedColumnRenderer: { text: { simpleText: '3:05' } } },
    ],
  },
});

test('Russia uses the official music video ranking if weekly songs are unavailable', async (t) => {
  t.mock.method(
    YouTubeMusicTransport,
    'postCharts',
    async () => new Response(null, { status: 503 }),
  );
  const requests = [];
  t.mock.method(YouTubeMusicTransport, 'postMusic', async (path, body) => {
    requests.push([path, body.browseId]);
    return Response.json({
      contents: { musicPlaylistShelfRenderer: { contents: [playlistItem(videoId(1))] } },
    });
  });
  const chart = await MusicAggregatorService.getCharts('RU');
  assert.equal(chart.ranking, 'music-videos');
  assert.equal(chart.tracks.data[0].chartRank, 1);
  assert.deepEqual(requests, [['/youtubei/v1/browse', 'VLPL4fGSI1pDJn6cLcPmcc9b_l8oM0aJtsqL']]);
  await assert.rejects(YouTubeMusicService.getCharts(50, 'US'), /chart is unavailable/);
  assert.equal(requests.length, 1);
});

test('A failed metadata batch keeps songs from the other batch at their original ranks', async (t) => {
  const countryCode = 'jp';
  const trackViews = Array.from({ length: 51 }, (_, index) => ({
    atvExternalVideoId: videoId(index),
    chartEntryMetadata: { currentPosition: index + 1 },
  }));
  t.mock.method(YouTubeMusicTransport, 'postCharts', async () =>
    Response.json({
      contents: {
        sectionListRenderer: {
          contents: [
            {
              musicAnalyticsSectionRenderer: {
                content: {
                  perspectiveMetadata: {
                    requestParams: {
                      chartParams: {
                        countryCode,
                        chartType: 'CHART_TYPE_TRACKS',
                        chartPeriodType: 'CHART_PERIOD_TYPE_WEEKLY',
                      },
                    },
                  },
                  trackTypes: [
                    {
                      listType: 'TOP_VIEWS_CHART',
                      chartPeriodType: 'CHART_PERIOD_TYPE_WEEKLY',
                      trackViews,
                    },
                  ],
                },
              },
            },
          ],
        },
      },
    }),
  );
  const result = await loadYouTubeCharts('JP', 50, async (batch) => {
    if (batch.length > 1) throw Error('Fixture timeout');
    return {
      queueDatas: [
        {
          content: {
            playlistPanelVideoRenderer: {
              videoId: batch[0],
              title: { runs: [{ text: 'Winter Morning' }] },
              longBylineText: { runs: [{ text: 'An Artist' }] },
              lengthText: { simpleText: '3:05' },
            },
          },
        },
      ],
    };
  });
  assert.equal(result.total, 51);
  assert.deepEqual(
    result.data.map((track) => track.chartRank),
    [51],
  );
});
