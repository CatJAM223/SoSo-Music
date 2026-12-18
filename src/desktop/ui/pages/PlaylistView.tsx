import { emitToast } from '../../../shared/context/ToastContext';
import { resolveTrackCover } from '../../../shared/utils/formatters';
import { moveTracks, smartMood } from '../../../shared/utils/playlistTools';
import { dynamicPlaylists } from '../../../shared/utils/dislikedPlaylist';
import { useLocale } from '../../../shared/i18n/useLocale';
import { t } from '../../../shared/i18n/locale';
import React, { useEffect, useState, useMemo } from 'react';
import { ListMusic, Play, Music, Search, X, Plus, Pencil } from 'lucide-react';
import { Playlist, Track } from '../../../shared/types';
import { TasteContextMenu } from '../../../shared/components/TasteContextMenu';
import { TrackTable } from '../components/TrackTable';
import { useAudioControls } from '../../../shared/context/AudioContext';
import { EditPlaylistModal } from '../components/modals/EditPlaylistModal';
import { AddTrackToPlaylistModal } from '../components/modals/AddTrackToPlaylistModal';
import { usePlaylistTracks } from '../../../shared/hooks/usePlaylistTracks';
import { platformBridge } from '../../../shared/bridge/platformBridge';
import { CatLoader } from '../components/CatLoader';
import { playlistDescription } from '../../../shared/utils/playlistDescription';
import { PlaylistCover } from '../../../shared/components/PlaylistCover';
import { OtherTasteExclusions } from '../../../shared/components/TasteExclusionsSettings';
import {
  DISLIKED_PLAYLIST_ID,
  isSystemPlaylist,
  tasteExclusionsPlaylist,
  TASTE_EXCLUSIONS_PLAYLIST_ID,
} from '../../../shared/utils/dislikedPlaylist';
import './PlaylistView.css';

interface PlaylistViewProps {
  playlist: Playlist;
  initialQuery?: string;
  onQueryChange?: (query: string) => void;
  onOpenAddToPlaylist: (track: Track) => void;
  onPlaylistUpdated: (playlist: Playlist) => void;
  onPlaylistDeleted: (playlistId: string) => void;
  onNavigateToArtist?: (artist: { id?: string | number; name: string }) => void;
  onNavigateToAlbum?: (album: any) => void;
  onNavigateToSearch?: (query?: string) => void;
}

export const PlaylistView = (props: PlaylistViewProps) => (
  <PlaylistContent key={props.playlist.id} {...props} />
);
function PlaylistContent({
  playlist,
  initialQuery = '',
  onQueryChange,
  onOpenAddToPlaylist,
  onPlaylistUpdated,
  onPlaylistDeleted,
  onNavigateToArtist,
  onNavigateToAlbum,
}: PlaylistViewProps) {
  useLocale();
  const { playTrack } = useAudioControls();
  const { tracks, loading, counts } = usePlaylistTracks(playlist.id);
  const isDislikedPlaylist = playlist.id === DISLIKED_PLAYLIST_ID;
  const isExclusions = playlist.id === TASTE_EXCLUSIONS_PLAYLIST_ID;
  const system = isSystemPlaylist(playlist.id);
  const dynamic = dynamicPlaylists().find((item) => item.id === playlist.id);
  const smart = playlist.id === 'system:smart';
  const playlistName = isDislikedPlaylist
    ? t('Не нравится')
    : isExclusions
      ? tasteExclusionsPlaylist().name
      : dynamic?.name || playlist.name;
  const [searchQuery, setSearchQuery] = useState(initialQuery);
  useEffect(() => {
    onQueryChange?.(searchQuery);
  }, [searchQuery, onQueryChange]);
  const [isAddTrackModalOpen, setIsAddTrackModalOpen] = useState(false);
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);

  const [settings] = useState<Record<string, string>>(() => {
    if (!smart) return {};
    try {
      const data = JSON.parse(localStorage.getItem('soso:smart-playlist:v1') || '{}');
      return data && typeof data === 'object' ? data : {};
    } catch {
      return {};
    }
  });
  const [sort, setSort] = useState(settings.sort || 'manual');
  const [genre, setGenre] = useState(settings.genre || '');
  const [mood, setMood] = useState(settings.mood || '');
  const [frequency, setFrequency] = useState(settings.frequency || '');
  useEffect(() => {
    if (smart)
      try {
        localStorage.setItem(
          'soso:smart-playlist:v1',
          JSON.stringify({ sort, genre, mood, frequency }),
        );
      } catch {}
  }, [smart, sort, genre, mood, frequency]);
  const [selected, setSelected] = useState(new Set<string>());
  const [busy, setBusy] = useState(false);
  const anchor = React.useRef('');
  const drag = React.useRef('');
  const genres = useMemo(
    () => (smart ? [...new Set(tracks.flatMap((track) => track.tags || []))].sort() : []),
    [tracks, smart],
  );
  const queryLower = searchQuery.trim().toLowerCase();
  const filteredTracks = useMemo(() => {
    const plays = (t: Track) => counts.get(String(t.id)) || 0;
    const rows = tracks.filter((track) => {
      if (genre && !track.tags?.includes(genre)) return false;
      if (mood && smartMood(track) !== Number(mood)) return false;
      if ((frequency === 'often' && plays(track) < 3) || (frequency === 'rare' && plays(track) > 1))
        return false;
      return (
        !queryLower ||
        [track.title, track.artist.name, track.album.title].some((value) =>
          value?.toLowerCase().includes(queryLower),
        )
      );
    });
    if (sort === 'title') rows.sort((a, b) => a.title.localeCompare(b.title));
    if (sort === 'artist') rows.sort((a, b) => a.artist.name.localeCompare(b.artist.name));
    if (sort === 'duration') rows.sort((a, b) => b.duration - a.duration);
    if (sort === 'plays' || (sort === 'manual' && frequency === 'often'))
      rows.sort((a, b) => plays(b) - plays(a));
    return rows;
  }, [tracks, queryLower, genre, mood, frequency, sort, counts]);
  const chosen = selected.size
    ? filteredTracks.filter((track) => selected.has(String(track.id)))
    : [];
  const ids = (items: Track[]) => items.map((t) => String(t.id));
  const rowOf = (target: EventTarget) =>
    (target as HTMLElement).closest<HTMLElement>('[data-track-id]');
  function select(event: React.MouseEvent) {
    const row = rowOf(event.target),
      id = row?.dataset.trackId;
    if (!id || !(event.ctrlKey || event.metaKey || event.shiftKey)) return;
    event.preventDefault();
    event.stopPropagation();
    const visible = ids(filteredTracks),
      i = visible.indexOf(id),
      start = visible.indexOf(anchor.current);
    const next = new Set(selected);
    if (event.shiftKey && start >= 0) {
      if (!event.ctrlKey && !event.metaKey) next.clear();
      visible.slice(Math.min(i, start), Math.max(i, start) + 1).forEach((key) => next.add(key));
    } else {
      if (!next.delete(id)) next.add(id);
      anchor.current = id;
    }
    setSelected(next);
  }
  async function saveOrder(order: Track[]) {
    const updated = await platformBridge.updatePlaylist(playlist.id, { trackOrder: ids(order) });
    if (!updated) throw Error('Playlist order changed');
  }
  async function drop(event: React.DragEvent) {
    const target = rowOf(event.target)?.dataset.trackId;
    const source = drag.current;
    drag.current = '';
    if (!source || system || !target || busy) return;
    event.preventDefault();
    event.stopPropagation();
    const next = moveTracks(
      tracks,
      selected.has(source) ? new Set(ids(chosen)) : new Set([source]),
      target,
    );
    if (next === tracks) return;
    setBusy(true);
    try {
      await saveOrder(next);
      setSelected(new Set());
      emitToast(t('Порядок сохранён'), 'success', 5000, {
        label: t('Отменить'),
        run: () =>
          void saveOrder(tracks).catch(() => emitToast(t('Не удалось отменить действие'), 'error')),
      });
    } catch {
      emitToast(t('Не удалось изменить порядок треков'), 'error');
    } finally {
      setBusy(false);
    }
  }
  async function remove(items: Track[]) {
    if (busy || system || !items.length) return;
    setBusy(true);
    const removed: Track[] = [];
    try {
      for (const item of items) {
        if (!(await platformBridge.removeTrackFromPlaylist(playlist.id, item.id))) throw Error();
        removed.push(item);
      }
    } catch {
      emitToast(t('Не удалось убрать трек'), 'error');
    } finally {
      setBusy(false);
      setSelected(new Set());
    }
    if (removed.length)
      emitToast(t('Убрано из плейлиста · {0}', removed.length), 'info', 8000, {
        label: t('Отменить'),
        run: async () => {
          try {
            const now = await platformBridge.getPlaylistTracks(playlist.id);
            const present = new Set(now.map((t) => String(t.track_deezer_id)));
            for (const track of removed) {
              if (present.has(String(track.id))) continue;
              const data = {
                deezer_id: track.id,
                title: track.title,
                artist: track.artist.name,
                album: track.album.title,
                cover_url: resolveTrackCover(track, ''),
                preview_url: track.preview,
                duration: track.duration,
              };
              if (!(await platformBridge.addTrackToPlaylist(playlist.id, data))) throw Error();
            }
            if (now.length + removed.length === tracks.length) await saveOrder(tracks);
          } catch {
            emitToast(t('Не удалось отменить действие'), 'error');
          }
        },
      });
  }

  const handlePlayAll = () => {
    if (filteredTracks.length > 0) {
      playTrack(filteredTracks[0], filteredTracks, false, undefined, {
        kind: 'playlist',
        id: String(playlist.id),
      });
    }
  };

  const confirmDelete = async () => {
    if (!(await platformBridge.deletePlaylist(playlist.id)))
      throw new Error(t('Не удалось удалить плейлист.'));
    setIsEditModalOpen(false);
    window.dispatchEvent(
      new CustomEvent('soso:playlists-updated', { detail: { playlistId: playlist.id } }),
    );
    onPlaylistDeleted(playlist.id);
  };

  const totalDurationSeconds = filteredTracks.reduce(
    (sum, track) => sum + (track.duration || 0),
    0,
  );

  return (
    <div className="playlist-view animate-fade-in">
      {/* Playlist Hero Banner */}
      <div className="playlist-heading relative rounded-2xl overflow-hidden bg-slate-50 dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 flex flex-col sm:flex-row items-center sm:items-start gap-4 sm:gap-6">
        <div className="playlist-artwork relative rounded-xl bg-slate-200 dark:bg-zinc-800 flex items-center justify-center shrink-0 overflow-hidden">
          {system ? (
            <PlaylistCover
              size="fill"
              disliked={isDislikedPlaylist}
              exclusions={isExclusions}
              dynamic={dynamic?.id}
            />
          ) : playlist.cover_url ? (
            <img
              src={playlist.cover_url}
              alt={t('Обложка плейлиста')}
              width={192}
              height={192}
              className="w-full h-full object-cover"
            />
          ) : (
            <ListMusic className="w-12 h-12 sm:w-16 sm:h-16 md:w-20 md:h-20 text-soso-brand" />
          )}
          {!system && (
            <button
              type="button"
              aria-label={t('Редактировать плейлист')}
              aria-haspopup="dialog"
              aria-expanded={isEditModalOpen}
              onClick={() => setIsEditModalOpen(true)}
              className="playlist-cover-edit active:scale-100"
            >
              <Pencil aria-hidden="true" className="playlist-cover-edit-icon" />
            </button>
          )}
        </div>

        <div className="playlist-details flex-1 min-w-0 text-center sm:text-left w-full">
          <span className="text-[10px] sm:text-xs font-semibold text-slate-500 dark:text-zinc-400">
            {system ? t('Системный плейлист') : t('Пользовательский плейлист')}
          </span>
          <h1
            title={playlistName}
            className="text-xl sm:text-3xl font-bold text-slate-900 dark:text-white tracking-tight truncate"
          >
            {playlistName}
          </h1>
          {playlist.description && (
            <p className="text-xs text-slate-600 dark:text-zinc-300 line-clamp-2">
              {dynamic?.description || playlistDescription(playlist.description)}
            </p>
          )}
          <div className="playlist-actions flex items-center justify-center sm:justify-start flex-wrap">
            <button
              onClick={handlePlayAll}
              disabled={filteredTracks.length === 0}
              className="flex items-center gap-2 px-4 py-2.5 sm:px-6 sm:py-3 rounded-full bg-soso-brand hover:bg-soso-brand-light text-black font-bold text-xs sm:text-sm shadow-xl shadow-soso-brand/20 transition-all hover:scale-105 active:scale-95 disabled:opacity-40"
            >
              <Play className="w-3.5 h-3.5 sm:w-4 sm:h-4 fill-current" />
              <span>{t('Воспроизвести')}</span>
            </button>

            {!system && (
              <>
                <button
                  type="button"
                  onClick={() => setIsAddTrackModalOpen(true)}
                  className="flex items-center gap-1.5 px-3.5 py-2.5 sm:px-4 sm:py-3 rounded-full bg-slate-200/80 dark:bg-zinc-800 hover:bg-slate-300 dark:hover:bg-zinc-700 text-slate-800 dark:text-zinc-200 text-xs font-semibold border border-slate-300 dark:border-zinc-700 transition-all hover:scale-105 active:scale-95 shadow-xs"
                  title={t('Найти и добавить треки в этот плейлист')}
                >
                  <Plus className="w-3.5 h-3.5 sm:w-4 sm:h-4 text-soso-brand" />
                  <span>{t('Добавить трек')}</span>
                </button>

                <TasteContextMenu scope="playlist" id={playlist.id} label={playlist.name} />
              </>
            )}
          </div>
        </div>
      </div>

      {/* Instant Search Bar */}
      {tracks.length > 0 && (
        <div className="relative flex items-center w-full">
          <Search className="w-4 h-4 text-slate-400 dark:text-zinc-400 absolute left-3.5 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t('Фильтр по трекам в плейлисте...')}
            className="w-full pl-9 pr-9 py-2 soso-search-input soso-search-input-rounded text-xs sm:text-sm placeholder-slate-400 dark:placeholder-zinc-400"
          />
          {searchQuery && (
            <button
              onClick={() => setSearchQuery('')}
              className="absolute right-3 p-1 rounded-full text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 hover:bg-slate-200 dark:hover:bg-zinc-800 transition-colors"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      )}

      {tracks.length > 0 && (
        <div className="playlist-tools">
          <select
            aria-label={t('Сортировка')}
            value={sort}
            onChange={(e) => setSort(e.target.value)}
          >
            <option value="manual">{t('Порядок плейлиста')}</option>
            <option value="title">{t('По названию')}</option>
            <option value="artist">{t('По исполнителю')}</option>
            <option value="duration">{t('По длительности')}</option>
            {smart && <option value="plays">{t('По прослушиваниям')}</option>}
          </select>
          {smart && (
            <>
              <select
                aria-label={t('Жанр')}
                value={genre}
                onChange={(e) => setGenre(e.target.value)}
              >
                <option value="">{t('Все жанры')}</option>
                {genre && !genres.includes(genre) && <option value={genre}>{genre}</option>}
                {genres.map((name) => (
                  <option key={name}>{name}</option>
                ))}
              </select>
              <select
                aria-label={t('Настроение')}
                value={mood}
                onChange={(e) => setMood(e.target.value)}
              >
                <option value="">{t('Любое настроение')}</option>
                <option value="1">{t('Бодрое')}</option>
                <option value="-1">{t('Спокойное')}</option>
              </select>
              <select
                aria-label={t('Частота')}
                value={frequency}
                onChange={(e) => setFrequency(e.target.value)}
              >
                <option value="">{t('Любая частота')}</option>
                <option value="often">{t('Часто · от 3 раз')}</option>
                <option value="rare">{t('Редко · до 1 раза')}</option>
              </select>
              <small>{t('По последним 500 записям истории')}</small>
              {!genres.length && (
                <small>{t('Для жанров запусти анализ медиатеки в статистике')}</small>
              )}
            </>
          )}
          {chosen.length > 0 ? (
            <>
              <button
                onClick={() =>
                  playTrack(chosen[0], chosen, false, undefined, {
                    kind: 'playlist',
                    id: playlist.id,
                  })
                }
              >
                {t('Слушать выбранные · {0}', chosen.length)}
              </button>
              {!system && (
                <button disabled={busy} onClick={() => void remove(chosen)}>
                  {t('Убрать из плейлиста')}
                </button>
              )}
              <button onClick={() => setSelected(new Set())}>{t('Снять выделение')}</button>
            </>
          ) : (
            <small>
              {t('Выделение · Ctrl или Shift')}
              {!system && sort === 'manual' && !queryLower && t(' · Перетащи трек для перемещения')}
            </small>
          )}
        </div>
      )}
      {/* Track Table */}
      <div
        onClickCapture={select}
        onDragStartCapture={(e) => {
          drag.current =
            !system && !queryLower && sort === 'manual'
              ? rowOf(e.target)?.dataset.trackId || ''
              : '';
        }}
        onDragEnd={() => {
          drag.current = '';
        }}
        onDragOver={(e) => {
          if (drag.current && rowOf(e.target)) {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
          }
        }}
        onDrop={drop}
      >
        {loading ? (
          <CatLoader message={t('Загрузка треков плейлиста...')} />
        ) : tracks.length === 0 ? (
          <div className="py-20 text-center text-slate-400 dark:text-zinc-500 space-y-4">
            <Music className="w-12 h-12 mx-auto opacity-25" />
            <p className="text-base font-semibold text-slate-800 dark:text-zinc-300">
              {t('В этом плейлисте пока нет треков')}
            </p>
            {system ? (
              <p className="text-xs text-slate-500 dark:text-zinc-500">
                {dynamic
                  ? dynamic.description
                  : isExclusions
                    ? t('Здесь появятся треки, исключённые из профиля вкуса.')
                    : t('Треки с отметкой «Не нравится» появятся здесь.')}
              </p>
            ) : (
              <>
                <p className="text-xs text-slate-500 dark:text-zinc-500 max-w-sm mx-auto">
                  {t('Нажмите кнопку ниже, чтобы найти треки и добавить их в этот плейлист.')}
                </p>
                <button
                  type="button"
                  onClick={() => setIsAddTrackModalOpen(true)}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-soso-brand text-black font-bold text-xs shadow-lg shadow-soso-brand/20 transition-all hover:scale-105 active:scale-95 cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  <span>{t('Найти и добавить треки')}</span>
                </button>
              </>
            )}
          </div>
        ) : filteredTracks.length === 0 ? (
          <div className="py-16 text-center space-y-2">
            <Search className="w-8 h-8 text-slate-400 dark:text-zinc-600 mx-auto" />
            <h3 className="text-sm font-bold text-slate-700 dark:text-zinc-300">
              {t('Треки не найдены')}
            </h3>
            <p className="text-xs text-slate-500 dark:text-zinc-500">
              {searchQuery && (
                <>
                  {t('По запросу «')}
                  {searchQuery}
                  {t('» совпадений в этом плейлисте не найдено.')}
                </>
              )}
            </p>
          </div>
        ) : (
          <TrackTable
            playbackOrigin={{ kind: 'playlist', id: String(playlist.id) }}
            tracks={filteredTracks}
            selectedIds={selected}
            onRemoveTrack={system ? undefined : (track) => void remove([track])}
            totalDurationSeconds={totalDurationSeconds}
            onOpenAddToPlaylist={onOpenAddToPlaylist}
            onNavigateToArtist={onNavigateToArtist}
            onNavigateToAlbum={onNavigateToAlbum}
          />
        )}
      </div>

      {isExclusions && <OtherTasteExclusions query={queryLower} />}

      {/* Direct Add Track To Playlist Search & Pick Modal */}
      {!system && (
        <AddTrackToPlaylistModal
          isOpen={isAddTrackModalOpen}
          playlist={playlist}
          existingTrackIds={new Set(tracks.map((t) => t.id))}
          onClose={() => setIsAddTrackModalOpen(false)}
        />
      )}

      {!system && isEditModalOpen && (
        <EditPlaylistModal
          key={playlist.id}
          playlist={playlist}
          onSave={onPlaylistUpdated}
          onDelete={confirmDelete}
          onClose={() => setIsEditModalOpen(false)}
        />
      )}
    </div>
  );
}
