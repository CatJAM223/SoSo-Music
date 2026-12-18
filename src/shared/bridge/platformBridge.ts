import type { ChartRegion } from '../utils/chartRegions';
import { invokeStreamRequest } from '../utils/streamRequest.ts';
import { waveAbortError } from '../services/waveRequestScheduler.ts';

import type { PlaylistReadResult } from '../types/playlistImport.ts';
import type { WaveBatchContext } from '../types/index.ts';
import type {
  ArtistDetails,
  Artist,
  DiscordActivity,
  ListeningHistoryInput,
  ListeningHistoryItem,
  WidgetState,
  AutocompleteSuggestion,
  ChartData,
  DesktopAPI,
  LibraryTrackInput,
  LibraryAlbumInput,
  LibraryArtistInput,
  DislikedTrackInput,
  FollowedArtist,
  DatabaseExportResult,
  DatabaseImportResult,
  Genre,
  GuitarChordData,
  LanSyncSession,
  LikedTrack,
  ListeningStats,
  MusicSource,
  PlaybackSessionUpdate,
  Playlist,
  PlaylistChanges,
  PlaylistTrack,
  SavedAlbum,
  SearchHistoryItem,
  SongsterrTabData,
  StreamResolveOptions,
  Track,
  TasteProfile,
  WaveMood,
} from '../types/index.ts';

const nativeDesktop: DesktopAPI | null =
  typeof window === 'undefined' ? null : (window.desktopAPI ?? null);
let waveBatchRequestSequence = 0;

export const platformBridge = {
  getTastePolicy: async (): Promise<import('../types/tastePolicy.ts').TastePolicySnapshot> => {
    if (!nativeDesktop?.getTastePolicy) throw new Error('Desktop API is unavailable');
    return nativeDesktop.getTastePolicy();
  },
  setTasteExcluded: async (
    value: import('../types/tastePolicy.ts').TasteExclusionChange,
  ): Promise<import('../types/tastePolicy.ts').TastePolicySnapshot> => {
    if (!nativeDesktop?.setTasteExcluded) throw new Error('Desktop API is unavailable');
    return nativeDesktop.setTasteExcluded(value);
  },
  getTasteProfile: async (smart = false, compactWave = false): Promise<TasteProfile> => {
    if (!nativeDesktop?.getTasteProfile) throw new Error('Desktop API is unavailable');
    return nativeDesktop.getTasteProfile(smart, compactWave);
  },
  onRecordingAliasesChanged: (callback: () => void): (() => void) =>
    nativeDesktop?.onRecordingAliasesChanged?.(callback) || (() => {}),
  onTastePolicyChanged: (
    callback: (value: import('../types/tastePolicy.ts').TastePolicySnapshot) => void,
  ): (() => void) => nativeDesktop?.onTastePolicyChanged?.(callback) || (() => {}),

  readExternalPlaylist: async (url: string): Promise<PlaylistReadResult> => {
    if (nativeDesktop?.readExternalPlaylist) return nativeDesktop.readExternalPlaylist(url);
    throw new Error('Desktop API is unavailable');
  },
  canOpenVkImportWindow: Boolean(nativeDesktop?.readVkPlaylistInWindow),
  readVkPlaylistInWindow: async (url: string): Promise<PlaylistReadResult> => {
    if (nativeDesktop?.readVkPlaylistInWindow) return nativeDesktop.readVkPlaylistInWindow(url);
    return {
      success: false,
      code: 'access',
      error:
        'Для входа в VK выполните импорт на ПК, затем перенесите медиатеку на телефон через синхронизацию.',
    };
  },
  cancelVkPlaylistRead: async (): Promise<void> => {
    await nativeDesktop?.cancelVkPlaylistRead?.();
  },

  // Window controls
  minimizeWindow: () => nativeDesktop?.minimizeWindow?.(),
  maximizeWindow: () => nativeDesktop?.maximizeWindow?.(),
  closeWindow: () => nativeDesktop?.closeWindow?.(),
  isWindowMaximized: async () => nativeDesktop?.isWindowMaximized?.() ?? false,

  // Music API & Stream
  search: async (
    query: string,
    limit?: number,
    source?: MusicSource,
  ): Promise<{ data: Track[]; total?: number }> => {
    if (nativeDesktop?.search) {
      return nativeDesktop.search(query, limit, source);
    }
    throw new Error('Desktop API is unavailable');
  },

  searchArtists: async (
    query: string,
    limit?: number,
    source?: MusicSource,
  ): Promise<{ data: Artist[] }> => {
    if (nativeDesktop?.searchArtists) {
      return nativeDesktop.searchArtists(query, limit, source);
    }
    throw new Error('Desktop API is unavailable');
  },

  getCharts: async (region?: ChartRegion): Promise<ChartData> => {
    if (nativeDesktop?.getCharts) {
      return nativeDesktop.getCharts(region);
    }
    throw new Error('Desktop API is unavailable');
  },

  getGenres: async (): Promise<{ data: Genre[] }> => {
    if (nativeDesktop?.getGenres) {
      return nativeDesktop.getGenres();
    }
    throw new Error('Desktop API is unavailable');
  },

  getGenreTracks: async (
    genreId: number | string,
    source?: MusicSource,
  ): Promise<{ data: Track[] }> => {
    if (nativeDesktop?.getGenreTracks) {
      return nativeDesktop.getGenreTracks(genreId, source);
    }
    throw new Error('Desktop API is unavailable');
  },

  getAutocomplete: async (
    query: string,
    source?: MusicSource,
  ): Promise<AutocompleteSuggestion[]> => {
    if (nativeDesktop?.getAutocomplete) {
      return nativeDesktop.getAutocomplete(query, source);
    }
    throw new Error('Desktop API is unavailable');
  },

  getArtist: async (
    idOrName: string | number,
    artistName?: string,
    artistSource?: string,
  ): Promise<ArtistDetails | null> => {
    if (nativeDesktop?.getArtist) {
      return nativeDesktop.getArtist(idOrName, artistName, artistSource);
    }
    throw new Error('Desktop API is unavailable');
  },

  getArtistAllTracks: async (
    idOrName: string | number,
    artistName?: string,
    artistSource?: string,
  ): Promise<Track[]> => {
    if (nativeDesktop?.getArtistAllTracks) {
      return nativeDesktop.getArtistAllTracks(idOrName, artistName, artistSource);
    }
    throw new Error('Desktop API is unavailable');
  },

  getAlbumTracks: async (
    albumId?: string | number,
    albumTitle?: string,
    artistName?: string,
  ): Promise<Track[]> => {
    if (nativeDesktop?.getAlbumTracks) {
      return nativeDesktop.getAlbumTracks(albumId, albumTitle, artistName);
    }
    throw new Error('Desktop API is unavailable');
  },

  getWaveBatch: async (
    mood?: WaveMood,
    seedTracks?: Track[],
    excludeIds?: (string | number)[],
    context?: WaveBatchContext,
    signal?: AbortSignal,
  ): Promise<Track[]> => {
    signal?.throwIfAborted();
    if (!nativeDesktop?.getWaveBatch) throw new Error('Desktop API is unavailable');
    const requestId =
      signal && nativeDesktop.cancelWaveBatch
        ? 'wave-' + Date.now() + '-' + ++waveBatchRequestSequence
        : undefined;
    const cancel = () => {
      if (requestId)
        void Promise.resolve(nativeDesktop.cancelWaveBatch?.(requestId)).catch(() => {});
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const result = await nativeDesktop.getWaveBatch(
        mood,
        seedTracks,
        excludeIds,
        context,
        requestId,
      );
      if (signal?.aborted) throw waveAbortError();
      return result;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  },

  getFullStreamUrl: async (
    track: Track,
    options?: StreamResolveOptions,
    signal?: AbortSignal,
  ): Promise<string> => {
    if (nativeDesktop?.getFullStreamUrl) {
      return invokeStreamRequest(
        (requestId) => nativeDesktop.getFullStreamUrl(track, options, requestId),
        nativeDesktop.cancelStreamResolve,
        signal,
      );
    }
    throw new Error('Desktop API is unavailable');
  },

  // Lyrics & Chords API
  hasLyrics: async (title: string, artist: string, duration?: number): Promise<boolean> =>
    (await nativeDesktop?.hasLyrics?.(title, artist, duration)) ?? false,

  getLyrics: async (title: string, artist: string, duration?: number): Promise<unknown> => {
    if (nativeDesktop?.getLyrics) {
      return nativeDesktop.getLyrics(title, artist, duration);
    }
    throw new Error('Desktop API is unavailable');
  },

  getChords: async (payload: {
    title: string;
    artist: string;
  }): Promise<GuitarChordData | null> => {
    if (nativeDesktop?.getChords) {
      return nativeDesktop.getChords(payload);
    }
    throw new Error('Desktop API is unavailable');
  },

  getSongsterrTab: async (payload: {
    title: string;
    artist: string;
  }): Promise<SongsterrTabData | null> => {
    if (nativeDesktop?.getSongsterrTab) {
      return nativeDesktop.getSongsterrTab(payload);
    }
    throw new Error('Desktop API is unavailable');
  },

  getOfficialVideoClip: async (
    artist: string,
    title: string,
    apiKey?: string,
  ): Promise<string | null> => {
    if (nativeDesktop?.getOfficialVideoClip) {
      return nativeDesktop.getOfficialVideoClip(artist, title, apiKey);
    }
    throw new Error('Desktop API is unavailable');
  },

  getVideoStream: async (
    videoId: string,
    options?: Pick<StreamResolveOptions, 'forceRefresh'>,
  ): Promise<string> => {
    if (nativeDesktop?.getVideoStream) {
      return nativeDesktop.getVideoStream(videoId, options);
    }
    return '';
  },

  getLibraryPage: async <K extends import('../types/libraryPage').LibraryKind>(
    request: import('../types/libraryPage').LibraryPageRequest<K>,
  ): Promise<import('../types/libraryPage').LibraryPage<K>> => {
    if (nativeDesktop?.getLibraryPage) return nativeDesktop.getLibraryPage(request);
    throw new Error('Desktop API is unavailable');
  },
  getLibraryStats: async (): Promise<import('../types/libraryPage').LibraryStats> => {
    if (nativeDesktop?.getLibraryStats) return nativeDesktop.getLibraryStats();
    throw new Error('Desktop API is unavailable');
  },
  getLibraryPlaybackTracks: async (
    request: import('../types/libraryPage').LibraryPlaybackRequest,
  ): Promise<import('../types/libraryPage').LibraryPlaybackRow[]> => {
    if (nativeDesktop?.getLibraryPlaybackRows) return nativeDesktop.getLibraryPlaybackRows(request);
    throw new Error('Desktop API is unavailable');
  },
  getSavedAlbumIds: async (): Promise<string[]> => {
    if (nativeDesktop?.getSavedAlbumIds) return nativeDesktop.getSavedAlbumIds();
    throw new Error('Desktop API is unavailable');
  },
  getArtistMembership: async (): Promise<import('../types/libraryPage').ArtistMembership[]> => {
    if (nativeDesktop?.getArtistMembership) return nativeDesktop.getArtistMembership();
    throw new Error('Desktop API is unavailable');
  },

  // SQLite - Liked Tracks
  getLikedTrackIds: async (): Promise<string[]> => {
    if (nativeDesktop?.getLikedTrackIds) return nativeDesktop.getLikedTrackIds();
    throw new Error('Desktop API is unavailable');
  },

  getLikedTracks: async (): Promise<LikedTrack[]> => {
    if (nativeDesktop?.getLikedTracks) {
      return nativeDesktop.getLikedTracks();
    }
    throw new Error('Desktop API is unavailable');
  },

  isTrackLiked: async (deezerId: string | number): Promise<boolean> => {
    if (nativeDesktop?.isTrackLiked) {
      return nativeDesktop.isTrackLiked(deezerId);
    }
    throw new Error('Desktop API is unavailable');
  },

  toggleLikeTrack: async (track: LibraryTrackInput) => {
    if (!nativeDesktop?.toggleLikeTrack) throw new Error('Desktop API is unavailable');
    const result = await nativeDesktop.toggleLikeTrack(track);
    if (result.liked) globalThis.window?.dispatchEvent(new Event('soso:dislikes-updated'));
    return result;
  },

  // Saved Albums
  getSavedAlbums: async (): Promise<SavedAlbum[]> => {
    if (nativeDesktop?.getSavedAlbums) {
      return nativeDesktop.getSavedAlbums();
    }
    throw new Error('Desktop API is unavailable');
  },

  isAlbumSaved: async (albumId: string | number): Promise<boolean> => {
    if (nativeDesktop?.isAlbumSaved) {
      return nativeDesktop.isAlbumSaved(albumId);
    }
    throw new Error('Desktop API is unavailable');
  },

  toggleSaveAlbum: async (album: LibraryAlbumInput) => {
    if (nativeDesktop?.toggleSaveAlbum) {
      return nativeDesktop.toggleSaveAlbum(album);
    }
    throw new Error('Desktop API is unavailable');
  },

  // Followed Artists
  getFollowedArtists: async (): Promise<FollowedArtist[]> => {
    if (nativeDesktop?.getFollowedArtists) {
      return nativeDesktop.getFollowedArtists();
    }
    throw new Error('Desktop API is unavailable');
  },

  isArtistFollowed: async (artistId: string | number): Promise<boolean> => {
    if (nativeDesktop?.isArtistFollowed) {
      return nativeDesktop.isArtistFollowed(artistId);
    }
    throw new Error('Desktop API is unavailable');
  },

  toggleFollowArtist: async (artist: LibraryArtistInput) => {
    if (nativeDesktop?.toggleFollowArtist) {
      return nativeDesktop.toggleFollowArtist(artist);
    }
    throw new Error('Desktop API is unavailable');
  },

  // Playlists
  getPlaylists: async (): Promise<Playlist[]> => {
    if (nativeDesktop?.getPlaylists) {
      return nativeDesktop.getPlaylists();
    }
    throw new Error('Desktop API is unavailable');
  },
  getTrackPlaylistIds: async (trackId: string | number): Promise<string[]> => {
    if (nativeDesktop?.getTrackPlaylistIds) return nativeDesktop.getTrackPlaylistIds(trackId);
    throw new Error('Desktop API is unavailable');
  },

  createPlaylist: async (name: string, description?: string): Promise<Playlist> => {
    if (nativeDesktop?.createPlaylist) {
      return nativeDesktop.createPlaylist(name, description);
    }
    throw new Error('Desktop API is unavailable');
  },
  updatePlaylist: async (
    playlistId: string,
    changes: PlaylistChanges,
  ): Promise<Playlist | null> => {
    if (!nativeDesktop?.updatePlaylist) throw new Error('Desktop API is unavailable');
    const updated = await nativeDesktop.updatePlaylist(playlistId, changes);
    if (updated)
      window.dispatchEvent(new CustomEvent('soso:playlists-updated', { detail: { playlistId } }));
    return updated;
  },

  setPlaylistCover: async (playlistId: string, coverUrl: string): Promise<boolean> => {
    if (nativeDesktop?.setPlaylistCover)
      return nativeDesktop.setPlaylistCover(playlistId, coverUrl);
    throw new Error('Desktop API is unavailable');
  },

  deletePlaylist: async (playlistId: string): Promise<boolean> => {
    if (nativeDesktop?.deletePlaylist) {
      return nativeDesktop.deletePlaylist(playlistId);
    }
    throw new Error('Desktop API is unavailable');
  },

  getPlaylistTracks: async (playlistId: string): Promise<PlaylistTrack[]> => {
    if (nativeDesktop?.getPlaylistTracks) {
      return nativeDesktop.getPlaylistTracks(playlistId);
    }
    throw new Error('Desktop API is unavailable');
  },

  addTrackToPlaylist: async (playlistId: string, track: LibraryTrackInput): Promise<boolean> => {
    const success = await (nativeDesktop?.addTrackToPlaylist
      ? nativeDesktop.addTrackToPlaylist(playlistId, track)
      : Promise.reject(new Error('Desktop API is unavailable')));
    if (success)
      window.dispatchEvent(new CustomEvent('soso:playlists-updated', { detail: { playlistId } }));
    return success;
  },

  removeTrackFromPlaylist: async (
    playlistId: string,
    trackDeezerId: string | number,
  ): Promise<boolean> => {
    const success = await (nativeDesktop?.removeTrackFromPlaylist
      ? nativeDesktop.removeTrackFromPlaylist(playlistId, trackDeezerId)
      : Promise.reject(new Error('Desktop API is unavailable')));
    if (success)
      window.dispatchEvent(new CustomEvent('soso:playlists-updated', { detail: { playlistId } }));
    return success;
  },

  // Search History
  getSearchHistory: async (limit?: number): Promise<SearchHistoryItem[]> => {
    if (nativeDesktop?.getSearchHistory) {
      return nativeDesktop.getSearchHistory(limit);
    }
    throw new Error('Desktop API is unavailable');
  },

  addSearchHistory: async (query: string): Promise<void> => {
    if (nativeDesktop?.addSearchHistory) {
      return nativeDesktop.addSearchHistory(query);
    }
    throw new Error('Desktop API is unavailable');
  },

  clearSearchHistory: async (): Promise<void> => {
    if (nativeDesktop?.clearSearchHistory) {
      return nativeDesktop.clearSearchHistory();
    }
    throw new Error('Desktop API is unavailable');
  },

  removeSearchHistoryItem: async (id: number): Promise<void> => {
    if (nativeDesktop?.removeSearchHistoryItem) {
      return nativeDesktop.removeSearchHistoryItem(id);
    }
    throw new Error('Desktop API is unavailable');
  },

  // Playback sessions and dislikes
  recordPlaybackSession: async (data: PlaybackSessionUpdate): Promise<void> => {
    if (nativeDesktop?.recordPlaybackSession) {
      return nativeDesktop.recordPlaybackSession(data);
    }
    throw new Error('Desktop API is unavailable');
  },

  dislikeTrack: async (track: DislikedTrackInput): Promise<boolean> => {
    if (nativeDesktop?.dislikeTrack) {
      const saved = await nativeDesktop.dislikeTrack(track);
      if (saved) globalThis.window?.dispatchEvent(new Event('soso:dislikes-updated'));
      return saved;
    }
    throw new Error('Desktop API is unavailable');
  },

  undislikeTrack: async (trackId: string | number): Promise<boolean> => {
    if (nativeDesktop?.undislikeTrack) {
      const saved = await nativeDesktop.undislikeTrack(trackId);
      if (saved) globalThis.window?.dispatchEvent(new Event('soso:dislikes-updated'));
      return saved;
    }
    throw new Error('Desktop API is unavailable');
  },

  getDislikedTrackIds: async (): Promise<string[]> => {
    if (nativeDesktop?.getDislikedTrackIds) {
      return nativeDesktop.getDislikedTrackIds();
    }
    throw new Error('Desktop API is unavailable');
  },

  // Listening History
  addListeningHistory: async (track: ListeningHistoryInput): Promise<void> => {
    if (nativeDesktop?.addListeningHistory) {
      return nativeDesktop.addListeningHistory(track);
    }
    throw new Error('Desktop API is unavailable');
  },

  getListeningHistory: async (
    limit?: number,
    uniqueTracks = false,
  ): Promise<ListeningHistoryItem[]> => {
    if (nativeDesktop?.getListeningHistory) {
      return nativeDesktop.getListeningHistory(limit, uniqueTracks);
    }
    throw new Error('Desktop API is unavailable');
  },

  clearListeningHistory: async (): Promise<void> => {
    if (nativeDesktop?.clearListeningHistory) {
      return nativeDesktop.clearListeningHistory();
    }
    throw new Error('Desktop API is unavailable');
  },

  getStats: async (): Promise<ListeningStats> => {
    if (nativeDesktop?.getStats) {
      return nativeDesktop.getStats();
    }
    throw new Error('Desktop API is unavailable');
  },

  // Discord Rich Presence (Desktop only)
  updateDiscordRpc: async (data: DiscordActivity) => {
    if (nativeDesktop?.updateDiscordRpc) {
      return nativeDesktop.updateDiscordRpc(data);
    }
  },

  clearDiscordRpc: async () => {
    if (nativeDesktop?.clearDiscordRpc) {
      return nativeDesktop.clearDiscordRpc();
    }
  },

  toggleDiscordRpc: async (enabled: boolean) => {
    if (nativeDesktop?.toggleDiscordRpc) {
      return nativeDesktop.toggleDiscordRpc(enabled);
    }
  },

  // Desktop Mini-Widget (Desktop only)
  toggleWidget: async (): Promise<boolean> => {
    if (nativeDesktop?.toggleWidget) {
      return nativeDesktop.toggleWidget();
    }
    return false;
  },

  isWidgetOpen: async (): Promise<boolean> => {
    if (nativeDesktop?.isWidgetOpen) {
      return nativeDesktop.isWidgetOpen();
    }
    return false;
  },

  sendWidgetState: (state: WidgetState) => {
    if (nativeDesktop?.sendWidgetState) {
      nativeDesktop.sendWidgetState(state);
    }
  },

  sendWidgetCommand: (command: string, data?: number) => {
    if (nativeDesktop?.sendWidgetCommand) {
      nativeDesktop.sendWidgetCommand(command, data);
    }
  },

  onWidgetCommand: (callback: (command: string, data?: number) => void) => {
    if (nativeDesktop?.onWidgetCommand) {
      return nativeDesktop.onWidgetCommand(callback);
    }
    return () => {};
  },

  onWidgetStateUpdate: (callback: (state: WidgetState) => void) => {
    if (nativeDesktop?.onWidgetStateUpdate) {
      return nativeDesktop.onWidgetStateUpdate(callback);
    }
    return () => {};
  },

  // Backup & Restore
  exportDatabase: async (): Promise<DatabaseExportResult> => {
    if (nativeDesktop?.exportDatabase) {
      return nativeDesktop.exportDatabase();
    }
    throw new Error('Desktop API is unavailable');
  },

  startLanSync: async (): Promise<LanSyncSession> =>
    nativeDesktop?.startLanSync?.() ?? { active: false, addresses: [] },
  stopLanSync: async (): Promise<LanSyncSession> =>
    nativeDesktop?.stopLanSync?.() ?? { active: false, addresses: [] },
  getLanSyncStatus: async (): Promise<LanSyncSession> =>
    nativeDesktop?.getLanSyncStatus?.() ?? { active: false, addresses: [] },
  onLanSyncImported: (callback: () => void): (() => void) =>
    nativeDesktop?.onLanSyncImported?.(callback) ?? (() => {}),

  importDatabase: async (jsonOrPath?: string): Promise<DatabaseImportResult> => {
    if (nativeDesktop?.importDatabase) {
      return nativeDesktop.importDatabase();
    }
    if (!jsonOrPath || !jsonOrPath.trim()) {
      return { success: false, message: 'Данные для импорта не указаны' };
    }
    throw new Error('Desktop API is unavailable');
  },

  // Diagnostics & Logs
  openLogFile: async (): Promise<{ success: boolean; filePath?: string; error?: string }> => {
    if (nativeDesktop?.openLogFile) {
      return nativeDesktop.openLogFile();
    }
    return {
      success: false,
      error: 'Просмотр файлов логов доступен в десктопной версии приложения',
    };
  },
};
