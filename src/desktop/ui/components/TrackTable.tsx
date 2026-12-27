import { useLocale } from '../../../shared/i18n/useLocale';
import { t } from '../../../shared/i18n/locale';
import type React from 'react';
import { useVirtualViewport } from '../hooks/useVirtualViewport';
import { Track } from '../../../shared/types';
import type { NavigateToArtist } from '../../../shared/types/artistNavigation';
import type { PlaybackOrigin } from '../../../shared/types/tastePolicy';
import { TrackRow } from './TrackRow';
import { formatTotalDuration } from '../../../shared/utils/formatters';

interface TrackTableProps {
  tracks: Track[];
  onOpenAddToPlaylist: (track: Track) => void;
  playlistContext?: Track[];
  playbackOrigin?: PlaybackOrigin;
  onPlayTrack?: (track: Track) => void;
  onRemoveTrack?: (track: Track) => void;
  selectedIds?: ReadonlySet<string>;
  preparingTrackId?: string;
  onNavigateToArtist?: NavigateToArtist;
  onNavigateToAlbum?: (album: any) => void;
  hideAlbumColumn?: boolean;
  totalDurationSeconds?: number;
  showChartRanks?: boolean;
}

const ROW_GAP = 4;
const ROW_STRIDE = 56 + ROW_GAP;
const OVERSCAN = 12;

export const TrackTable: React.FC<TrackTableProps> = ({
  tracks,
  onOpenAddToPlaylist,
  playlistContext,
  playbackOrigin,
  onPlayTrack,
  onRemoveTrack,
  selectedIds,
  preparingTrackId,
  onNavigateToArtist,
  onNavigateToAlbum,
  hideAlbumColumn = false,
  totalDurationSeconds,
  showChartRanks = false,
}) => {
  useLocale();
  const shouldVirtualize = tracks.length > 40;
  const { ref, scroll, viewport } = useVirtualViewport(shouldVirtualize);

  if (tracks.length === 0) {
    return (
      <div className="py-16 text-center text-[color:var(--text-secondary)]">
        <p className="text-sm font-medium">{t('Нет доступных треков')}</p>
      </div>
    );
  }

  // Filtering can shorten the list before the browser clamps its scroll position.
  const offset = Math.min(scroll, Math.max(0, tracks.length * ROW_STRIDE - viewport));
  const startIndex = shouldVirtualize ? Math.max(0, Math.floor(offset / ROW_STRIDE) - OVERSCAN) : 0;
  const endIndex = shouldVirtualize
    ? Math.min(tracks.length, Math.ceil((offset + viewport) / ROW_STRIDE) + OVERSCAN)
    : tracks.length;
  const visibleTracks = shouldVirtualize ? tracks.slice(startIndex, endIndex) : tracks;

  return (
    <div className="track-table w-full">
      {/* Table Header (Desktop only) */}
      <div
        className={`track-grid ${hideAlbumColumn ? 'track-grid--no-album' : ''} hidden items-center gap-4 px-4 py-2.5 text-xs font-medium text-[color:var(--text-secondary)] border-b border-slate-200 dark:border-zinc-800/80 mb-2`}
      >
        <div className="w-7 text-center">#</div>
        <div className="w-10"></div>
        <div className="min-w-0">{t('Название')}</div>
        {!hideAlbumColumn && (
          <div className="track-album-heading min-w-0">
            <span>{t('Альбом')}</span>
          </div>
        )}
        <div aria-hidden="true"></div>
        <div className="w-8"></div>
        <div className="w-8"></div>
        <div className="w-8"></div>
        <div className="w-12 flex justify-end">
          {totalDurationSeconds !== undefined && totalDurationSeconds > 0 ? (
            <span className="shrink-0 whitespace-nowrap text-[11px] font-medium normal-case tracking-normal tabular-nums">
              {formatTotalDuration(totalDurationSeconds)}
            </span>
          ) : (
            <span className="sr-only">{t('Длительность')}</span>
          )}
        </div>
      </div>

      {/* Keep the scroll extent stable while React replaces the visible rows. */}
      <div
        ref={ref}
        className="grid grid-cols-1 content-start"
        style={{
          rowGap: ROW_GAP,
          height: shouldVirtualize ? tracks.length * ROW_STRIDE - ROW_GAP : undefined,
          paddingTop: startIndex * ROW_STRIDE,
          overflowAnchor: shouldVirtualize ? 'none' : undefined,
        }}
      >
        {visibleTracks.map((track, i) => {
          const idx = startIndex + i;
          return (
            <TrackRow
              key={`${track.id}-${idx}`}
              track={track}
              index={
                showChartRanks && typeof track.chartRank === 'number' && track.chartRank > 0
                  ? track.chartRank - 1
                  : idx
              }
              onOpenAddToPlaylist={onOpenAddToPlaylist}
              playlistContext={playlistContext || tracks}
              playbackOrigin={playbackOrigin}
              onPlayTrack={onPlayTrack}
              selectedIds={selectedIds}
              onRemoveTrack={onRemoveTrack}
              isPreparingPlayback={preparingTrackId === String(track.id)}
              onNavigateToArtist={onNavigateToArtist}
              onNavigateToAlbum={onNavigateToAlbum}
              hideAlbumColumn={hideAlbumColumn}
            />
          );
        })}
      </div>
    </div>
  );
};
