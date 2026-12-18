import { useLocale } from '../../../shared/i18n/useLocale';
import { t } from '../../../shared/i18n/locale';
import { subscribePlaylistUpdates } from '../../../shared/utils/playlistEvents';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Compass,
  Search,
  Heart,
  ListMusic,
  PlusCircle,
  Disc3,
  TrendingUp,
  Settings,
  Trash2,
  UsersRound,
  ArrowDown,
  ArrowUp,
  List,
  Pin,
  PinOff,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import {
  readSidebarSettings,
  reconcileSidebarPins,
  selectSidebarPlaylists,
  sidebarSettingsKey,
} from '../sidebarPlaylists';
import { Playlist } from '../../../shared/types';
import { ConfirmDeleteModal } from './modals/ConfirmDeleteModal';
import { PlaylistCover } from '../../../shared/components/PlaylistCover';
import appLogo from '../../../renderer/assets/icon.png';
import { useAudioState } from '../../../shared/context/AudioContext';
import { platformBridge } from '../../../shared/bridge/platformBridge';

interface SidebarProps {
  currentView: string;
  onNavigate: (view: string, data?: any) => void;
  onOpenCreatePlaylist: () => void;
  onOpenSettings: () => void;
  refreshPlaylistsTrigger: number;
}

export const Sidebar: React.FC<SidebarProps> = ({
  currentView,
  onNavigate,
  onOpenCreatePlaylist,
  onOpenSettings,
  refreshPlaylistsTrigger,
}) => {
  const locale = useLocale();
  const navRef = useRef<HTMLDivElement>(null);
  const markerRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const nav = navRef.current;
    const marker = markerRef.current;
    if (!nav || !marker) return;
    const update = () => {
      const selected = nav.querySelector<HTMLElement>('[aria-current="page"]');
      marker.style.opacity = selected ? '1' : '0';
      if (selected) {
        marker.style.transform = `translateY(${selected.offsetTop}px)`;
        marker.style.height = `${selected.offsetHeight}px`;
      }
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(nav);
    return () => observer.disconnect();
  }, [currentView, locale]);
  const { likedTrackIds } = useAudioState();
  const [libraryTrackCount, setLibraryTrackCount] = useState<number | null>(null);
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  const [playlistToDelete, setPlaylistToDelete] = useState<Playlist | null>(null);
  const [settings, setSettings] = useState(readSidebarSettings);
  const [showOptions, setShowOptions] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const searchButton = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const latestLoad = useRef(0);
  const visiblePlaylists = React.useMemo(
    () => selectSidebarPlaylists(playlists, settings, query, locale),
    [playlists, settings, query, locale],
  );
  const pinnedIds = React.useMemo(() => new Set(settings.pinned), [settings.pinned]);
  const directionLabel = settings.descending ? t('По убыванию') : t('По возрастанию');
  const DirectionIcon = settings.descending ? ArrowDown : ArrowUp;
  const toolClass =
    'shrink-0 p-1 rounded-md hover:bg-slate-200/80 dark:hover:bg-zinc-800 hover:text-soso-brand aria-pressed:text-soso-brand aria-expanded:text-soso-brand';

  useEffect(() => {
    try {
      localStorage.setItem(sidebarSettingsKey, JSON.stringify(settings));
    } catch {
      // Preferences remain usable for this session when storage is unavailable.
    }
  }, [settings]);

  const closeSearch = () => {
    setQuery('');
    setSearchOpen(false);
    searchButton.current?.focus();
  };

  const loadPlaylists = useCallback(async () => {
    try {
      if (window.desktopAPI?.getPlaylists) {
        const request = ++latestLoad.current;
        const list = await window.desktopAPI.getPlaylists();
        if (request !== latestLoad.current) return;
        setPlaylists(list);
        setSettings((current) => reconcileSidebarPins(current, list));
      }
    } catch (e) {
      console.error('Error loading playlists:', e);
    }
  }, []);

  useEffect(() => {
    loadPlaylists();
    return subscribePlaylistUpdates(loadPlaylists);
  }, [loadPlaylists, refreshPlaylistsTrigger]);

  useEffect(() => {
    let active = true;
    let generation = 0;
    const refreshCount = () => {
      const request = ++generation;
      void platformBridge.getLibraryStats().then(
        (stats) => {
          if (active && request === generation) setLibraryTrackCount(stats.tracks);
        },
        (error) => console.error('Error loading library track count:', error),
      );
    };
    refreshCount();
    const unsubscribe = subscribePlaylistUpdates(refreshCount);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [likedTrackIds, refreshPlaylistsTrigger]);

  const confirmDelete = async () => {
    if (!playlistToDelete) return;
    const pId = playlistToDelete.id;
    try {
      if (window.desktopAPI?.deletePlaylist) {
        await window.desktopAPI.deletePlaylist(pId);
      }
    } catch (e) {
      console.error('Error deleting playlist from sidebar:', e);
    }
    setPlaylistToDelete(null);
    window.dispatchEvent(new CustomEvent('soso:playlists-updated'));
    loadPlaylists();
    if (currentView === `playlist_${pId}`) {
      onNavigate('discover');
    }
  };

  const navItems = [
    { id: 'discover', label: t('Главная'), icon: Compass },
    { id: 'search', label: t('Поиск'), icon: Search },
    { id: 'charts', label: t('Топ чарты'), icon: TrendingUp },
    { id: 'genres', label: t('Жанры'), icon: Disc3 },
    { id: 'listening-room', label: t('Совместное прослушивание'), icon: UsersRound },
    { id: 'liked', label: t('Моя музыка'), icon: Heart },
  ];

  return (
    <aside className="app-sidebar shrink-0 flex flex-col h-full bg-slate-50/85 dark:bg-[#0a0a0c]/85 backdrop-blur-2xl border-r border-slate-200/70 dark:border-white/[0.05] text-slate-700 dark:text-zinc-300 select-none z-20 transition-colors duration-200">
      <div
        className="sidebar-brand flex items-center gap-2.5 border-b border-slate-200/70 dark:border-white/[0.05] cursor-grab active:cursor-grabbing shrink-0"
        style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
      >
        <div className="w-6 h-6 rounded-lg overflow-hidden shadow-xs ring-1 ring-black/5 dark:ring-white/10 shrink-0 transition-transform duration-300 hover:scale-105">
          <img src={appLogo} alt="SoSo Music" className="w-full h-full object-cover" />
        </div>
        <div>
          <h1 className="font-extrabold text-sm text-slate-900 dark:text-white tracking-tight flex items-center gap-1">
            SoSo <span className="text-soso-brand">Music</span>
          </h1>
        </div>
      </div>

      {/* Main Navigation */}
      <div
        ref={navRef}
        data-tour="sidebar-nav"
        className="soso-sidebar-nav relative isolate px-3 space-y-0.5"
      >
        <div ref={markerRef} aria-hidden="true" className="soso-nav-marker" />
        {navItems.map((item) => {
          const Icon = item.icon;
          const isActive =
            currentView === item.id ||
            (item.id === 'liked' && (currentView === 'liked' || currentView === 'my-music')) ||
            (item.id === 'discover' && currentView === 'discover');
          return (
            <button
              key={item.id}
              data-tour={item.id === 'search' ? 'search-nav' : undefined}
              onClick={() => onNavigate(item.id)}
              aria-current={isActive ? 'page' : undefined}
              className={`soso-nav-item relative w-full flex items-center gap-3 px-3 rounded-lg group ${
                isActive
                  ? 'text-soso-brand font-semibold'
                  : 'hover:bg-slate-100 dark:hover:bg-white/[0.04] text-slate-500 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-white font-medium'
              }`}
            >
              <Icon
                className={`w-[18px] h-[18px] shrink-0 transition-transform duration-150 group-hover:scale-105 ${
                  isActive
                    ? 'text-soso-brand'
                    : 'text-slate-400 dark:text-zinc-500 group-hover:text-slate-700 dark:group-hover:text-zinc-300'
                }`}
                size={18}
              />
              <span className="flex flex-1 min-w-0 items-baseline gap-2 text-left">
                <span
                  className={
                    item.id === 'listening-room'
                      ? 'text-[12px] leading-snug whitespace-normal'
                      : 'truncate'
                  }
                >
                  {item.label}
                </span>
                {item.id === 'liked' && libraryTrackCount !== null && (
                  <span className="shrink-0 text-[11px] font-medium tabular-nums text-slate-400 dark:text-zinc-500">
                    {libraryTrackCount}
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </div>

      {/* Playlists Section */}
      <div className="sidebar-playlists flex-1 flex flex-col min-h-0 px-2">
        <div className="sidebar-playlist-tools flex items-center justify-between px-2">
          <span className="flex min-w-0 items-baseline gap-2 text-[11px] font-bold uppercase tracking-wider text-slate-400 dark:text-zinc-500">
            <span className="truncate">{t('Плейлисты')}</span>
            <span className="text-[10px] font-medium tracking-normal tabular-nums opacity-70">
              {query.trim() ? `${visiblePlaylists.length}/${playlists.length}` : playlists.length}
            </span>
          </span>
          <div className="flex items-center gap-0.5 text-slate-500 dark:text-zinc-400">
            <button
              ref={searchButton}
              className={toolClass}
              aria-label={t('Искать в плейлистах')}
              title={t('Искать в плейлистах')}
              aria-expanded={searchOpen}
              onClick={() => (searchOpen ? closeSearch() : setSearchOpen(true))}
            >
              <Search size={16} />
            </button>
            <button
              className={toolClass}
              aria-label={t('Вид и сортировка')}
              title={t('Вид и сортировка')}
              aria-expanded={showOptions}
              onClick={() => setShowOptions(!showOptions)}
            >
              <SlidersHorizontal size={16} />
            </button>
            <button
              onClick={onOpenCreatePlaylist}
              aria-label={t('Создать новый плейлист')}
              title={t('Создать новый плейлист')}
              className={toolClass}
            >
              <PlusCircle className="w-4 h-4" />
            </button>
          </div>
        </div>

        {showOptions && (
          <div className="flex items-center gap-1 px-2 pb-2 text-slate-600 dark:text-zinc-300">
            <select
              aria-label={t('Сортировка')}
              className="min-w-0 flex-1 text-xs rounded-md bg-slate-100 dark:bg-zinc-800 px-1 py-1.5"
              value={settings.sort}
              onChange={(event) => {
                const value = event.currentTarget.value;
                const sort = value === 'name' || value === 'count' ? value : 'default';
                setSettings({ ...settings, sort, descending: sort === 'count' });
              }}
            >
              <option value="default">{t('По умолчанию')}</option>
              <option value="name">{t('По названию')}</option>
              <option value="count">{t('По числу треков')}</option>
            </select>
            {settings.sort !== 'default' && (
              <button
                className={toolClass}
                title={directionLabel}
                aria-label={directionLabel}
                onClick={() => setSettings({ ...settings, descending: !settings.descending })}
              >
                <DirectionIcon size={16} />
              </button>
            )}
            <button
              className={toolClass}
              aria-label={t('Компактный список')}
              title={t('Компактный список')}
              aria-pressed={settings.compact}
              onClick={() => setSettings({ ...settings, compact: !settings.compact })}
            >
              <List size={16} />
            </button>
          </div>
        )}
        {searchOpen && (
          <div className="mx-2 mb-2 flex items-center rounded-md bg-slate-100 dark:bg-zinc-800 focus-within:ring-1 focus-within:ring-soso-brand">
            <input
              ref={searchInput}
              autoFocus
              className="min-w-0 flex-1 bg-transparent px-2 py-1.5 text-xs outline-none"
              aria-label={t('Искать в плейлистах')}
              placeholder={t('Искать в плейлистах')}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  closeSearch();
                }
              }}
            />
            {query && (
              <button
                className={toolClass}
                aria-label={t('Очистить поиск')}
                onClick={() => {
                  setQuery('');
                  searchInput.current?.focus();
                }}
              >
                <X size={14} />
              </button>
            )}
          </div>
        )}

        {/* Playlist List (Scrollable) */}
        <div className="sidebar-list flex-1 overflow-y-auto space-y-1">
          {playlists.length === 0 ? (
            <div className="px-3 py-6 text-center text-xs text-slate-400 dark:text-zinc-500">
              <ListMusic className="w-8 h-8 mx-auto mb-2 opacity-30" />
              {t('Плейлистов пока нет.')}
              <br />
              {t('Нажмите + чтобы создать.')}
            </div>
          ) : visiblePlaylists.length === 0 ? (
            <div
              role="status"
              className="px-3 py-6 text-center text-xs text-slate-500 dark:text-zinc-400"
            >
              {t('Плейлисты не найдены')}
            </div>
          ) : (
            visiblePlaylists.map((pl) => {
              const isActive = currentView === `playlist_${pl.id}`;
              const pinned = pinnedIds.has(pl.id);
              const pinLabel = pinned ? t('Открепить плейлист') : t('Закрепить плейлист');
              return (
                <div
                  key={pl.id}
                  className={`group relative flex items-center px-2 rounded-lg transition-colors ${
                    settings.compact ? 'text-[13px]' : 'text-[15px]'
                  } ${
                    isActive
                      ? 'bg-soso-brand/10 text-soso-brand font-semibold'
                      : 'text-slate-500 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-white/[0.04]'
                  }`}
                >
                  <button
                    onClick={() => onNavigate(`playlist_${pl.id}`, pl)}
                    aria-current={isActive ? 'page' : undefined}
                    className={`flex min-w-0 items-center flex-1 text-left group-hover:pr-12 group-focus-within:pr-12 ${settings.compact ? 'gap-2 py-1' : 'gap-3 py-2'}`}
                  >
                    {pl.cover_url ? (
                      <img
                        src={pl.cover_url}
                        alt=""
                        className={`rounded-lg object-cover shrink-0 ${settings.compact ? 'w-7 h-7' : 'w-12 h-12'}`}
                      />
                    ) : (
                      <PlaylistCover
                        size={settings.compact ? 'sm' : 'md'}
                        className="!rounded-lg"
                      />
                    )}
                    <span className="flex min-w-0 items-center gap-1.5">
                      {pinned && (
                        <Pin
                          aria-hidden
                          size={12}
                          className="shrink-0 fill-current text-soso-brand group-hover:hidden group-focus-within:hidden"
                        />
                      )}
                      <span className="truncate" title={pl.name}>
                        {pl.name}
                      </span>
                      <span className="shrink-0 text-xs font-medium tabular-nums text-slate-400 dark:text-zinc-500 group-hover:hidden group-focus-within:hidden">
                        {pl.track_count ?? 0}
                      </span>
                    </span>
                  </button>

                  <div className="absolute right-2 flex items-center opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto">
                    <button
                      title={pinLabel}
                      aria-label={`${pinLabel} · ${pl.name}`}
                      onClick={(event) => {
                        setSettings({
                          ...settings,
                          pinned: pinned
                            ? settings.pinned.filter((id) => id !== pl.id)
                            : [...settings.pinned, pl.id],
                        });
                        const button = event.currentTarget;
                        requestAnimationFrame(() => button.scrollIntoView({ block: 'nearest' }));
                      }}
                      className={`${toolClass} ${pinned ? 'text-soso-brand' : ''}`}
                    >
                      {pinned ? <PinOff size={16} /> : <Pin size={16} />}
                    </button>
                    <button
                      onClick={() => setPlaylistToDelete(pl)}
                      aria-label={t('Удалить плейлист')}
                      title={t('Удалить плейлист')}
                      className="shrink-0 p-1 text-slate-400 hover:text-rose-500 rounded"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Settings as a regular nav item at the bottom */}
      <div className="sidebar-settings px-3 border-t border-slate-200/70 dark:border-white/[0.05]">
        <button
          data-tour="settings-nav"
          onClick={onOpenSettings}
          className="w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-[14px] font-medium text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-white/[0.04] transition-all duration-150 group"
        >
          <Settings className="w-5 h-5 shrink-0 text-slate-400 dark:text-zinc-500 group-hover:text-slate-700 dark:group-hover:text-zinc-300 transition-transform duration-300 group-hover:rotate-45" />
          <span className="flex-1 text-left">{t('Настройки')}</span>
        </button>
      </div>

      {/* Styled Delete Confirmation Modal */}
      <ConfirmDeleteModal
        isOpen={playlistToDelete !== null}
        title={t('Удалить плейлист')}
        itemName={playlistToDelete?.name}
        onConfirm={confirmDelete}
        onClose={() => setPlaylistToDelete(null)}
      />
    </aside>
  );
};
