import type { ChartRegion } from '../utils/chartRegions';
import type { DesktopAPI, WidgetState } from '../types';

export interface DesktopTransport {
  invoke(channel: string, ...args: unknown[]): Promise<any>;
  send(channel: string, ...args: unknown[]): void;
  on(channel: string, handler: (event: unknown, ...args: any[]) => void): unknown;
  removeListener(channel: string, handler: (event: unknown, ...args: any[]) => void): unknown;
}

/** Older transports returned a bare boolean. Never infer a successful write from a missing flag. */
function membershipFlag(reply: unknown, key: 'liked' | 'saved' | 'followed'): boolean {
  if (typeof reply === 'boolean') return reply;
  if (reply && typeof reply === 'object' && Object.prototype.hasOwnProperty.call(reply, key)) {
    const flag = Reflect.get(reply, key);
    if (typeof flag === 'boolean') return flag;
  }
  throw new TypeError(`Invalid library response for ${key}`);
}

export function createDesktopApi(transport: DesktopTransport): DesktopAPI {
  return {
    listeningRoomRequest: (request) => transport.invoke('rooms:request', request),
    onListeningRoomSession: (callback) => {
      const handler = (_event: unknown, session: import('../types/listeningRoom').RoomSession) =>
        callback(session);
      transport.on('rooms:session', handler);
      return () => transport.removeListener('rooms:session', handler);
    },
    getAvailableAppUpdate: () => transport.invoke('app:getAvailableUpdate'),
    onAppUpdateAvailable: (callback) => {
      const handler = (_event: unknown, status: import('../types').AppUpdateStatus) =>
        callback(status);
      transport.on('app:updateAvailable', handler);
      return () => transport.removeListener('app:updateAvailable', handler);
    },
    getDesktopControls: () => transport.invoke('desktopControls:get'),
    setDesktopShortcut: (action, key) =>
      transport.invoke('desktopControls:setShortcut', action, key),
    captureDesktopShortcut: (enabled) => transport.invoke('desktopControls:capture', enabled),
    togglePlayerOverlay: () => transport.invoke('overlay:toggle'),
    setPlayerOverlayEnabled: (enabled) => transport.invoke('overlay:setEnabled', enabled),
    setPlayerOverlayOpacity: (opacity) => transport.invoke('overlay:setOpacity', opacity),
    getOverlayOpacity: () => transport.invoke('overlay:getOpacity'),
    onOverlayOpacityChanged: (callback) => {
      const handler = (_event: unknown, opacity: number) => callback(opacity);
      transport.on('overlay:opacityChanged', handler);
      return () => transport.removeListener('overlay:opacityChanged', handler);
    },
    getOverlayState: () => transport.invoke('overlay:getState'),
    getOverlayLayout: () => transport.invoke('overlay:getLayout'),
    saveOverlayLayout: (layout) => transport.invoke('overlay:saveLayout', layout),
    editPlayerOverlay: () => transport.invoke('overlay:edit'),
    getOverlayEditing: () => transport.invoke('overlay:isEditing'),
    getOverlayLanguage: () => transport.invoke('overlay:getLanguage'),
    onOverlayLanguageChanged: (callback) => {
      const handler = (_event: unknown, language: 'ru' | 'en') => callback(language);
      transport.on('overlay:languageChanged', handler);
      return () => transport.removeListener('overlay:languageChanged', handler);
    },
    finishOverlayEditing: () => transport.invoke('overlay:finishEditing'),
    onOverlayEditingChanged: (callback) => {
      const handler = (_event: unknown, editing: boolean) => callback(editing);
      transport.on('overlay:editingChanged', handler);
      return () => transport.removeListener('overlay:editingChanged', handler);
    },
    getLastFmApiKeyStatus: () => transport.invoke('lastfm:keyStatus'),
    saveLastFmApiKey: (key) => transport.invoke('lastfm:saveKey', key),
    setInterfaceLanguage: (language) => transport.invoke('app:setInterfaceLanguage', language),
    getTastePolicy: () => transport.invoke('tastePolicy:get'),
    setTasteExcluded: (value) => transport.invoke('tastePolicy:setExcluded', value),
    getTasteProfile: (smart?: boolean, compactWave?: boolean) =>
      compactWave
        ? transport.invoke('tastePolicy:profile', false, true)
        : smart
          ? transport.invoke('tastePolicy:profile', true)
          : transport.invoke('tastePolicy:profile'),
    onRecordingAliasesChanged: (callback) => {
      const handler = () => callback();
      transport.on('library:recordingAliasesChanged', handler);
      return () => transport.removeListener('library:recordingAliasesChanged', handler);
    },
    onTastePolicyChanged: (callback) => {
      const handler = (
        _event: unknown,
        value: import('../types/tastePolicy').TastePolicySnapshot,
      ) => callback(value);
      transport.on('tastePolicy:changed', handler);
      return () => transport.removeListener('tastePolicy:changed', handler);
    },
    getLibraryTaste: () => transport.invoke('libraryTaste:status'),
    analyzeLibraryTaste: () => transport.invoke('libraryTaste:analyze'),
    cancelLibraryTaste: () => transport.invoke('libraryTaste:cancel'),
    setLibraryTasteAutoAnalyze: (enabled) =>
      transport.invoke('libraryTaste:setAutoAnalyze', enabled),
    getLibraryPersistenceStatus: () => transport.invoke('library:persistenceStatus'),
    onLibraryPersistenceStatus: (callback) => {
      const handler = (_event: unknown, status: import('../types').LibraryPersistenceStatus) =>
        callback(status);
      transport.on('library:persistenceStatus', handler);
      return () => transport.removeListener('library:persistenceStatus', handler);
    },
    checkAppUpdates: () => transport.invoke('app:checkUpdates'),
    getPrivateMode: () => transport.invoke('privacy:status'),
    setPrivateMode: (enabled) => transport.invoke('privacy:set', enabled),
    getYouTubeAccountStatus: () => transport.invoke('youtube:accountStatus'),
    connectYouTubeAccount: () => transport.invoke('youtube:connectAccount'),
    refreshYouTubeSession: () => transport.invoke('youtube:refreshSession'),
    importYouTubeSession: () => transport.invoke('youtube:importSession'),
    disconnectYouTubeAccount: () => transport.invoke('youtube:disconnectAccount'),
    onYouTubeAccountConnected: (callback) => {
      const handler = () => callback();
      transport.on('youtube:accountConnected', handler);
      return () => transport.removeListener('youtube:accountConnected', handler);
    },
    onYouTubeAccountChanged: (callback) => {
      const handler = (_event: unknown, status: import('../types').YouTubeAccountStatus) =>
        callback(status);
      transport.on('youtube:accountChanged', handler);
      return () => transport.removeListener('youtube:accountChanged', handler);
    },
    readExternalPlaylist: (url) => transport.invoke('playlist:readExternal', url),
    readVkPlaylistInWindow: (url) => transport.invoke('playlist:readVkInWindow', url),
    cancelVkPlaylistRead: () => transport.invoke('playlist:cancelVkRead'),
    // Window controls
    minimizeWindow: () => transport.invoke('window:minimize'),
    maximizeWindow: () => transport.invoke('window:maximize'),
    closeWindow: () => transport.invoke('window:close'),
    isWindowMaximized: () => transport.invoke('window:isMaximized'),

    // Navigation (Mouse buttons & OS shortcuts)
    onNavBack: (callback: () => void) => {
      const handler = () => callback();
      transport.on('nav:goBack', handler);
      return () => {
        transport.removeListener('nav:goBack', handler);
      };
    },
    onNavForward: (callback: () => void) => {
      const handler = () => callback();
      transport.on('nav:goForward', handler);
      return () => {
        transport.removeListener('nav:goForward', handler);
      };
    },

    getAnimationsPaused: () => transport.invoke('ui:getAnimationsPaused'),
    getWindowVisible: () => transport.invoke('ui:getWindowVisible'),
    onWindowVisible: (callback) => {
      const handler = (_event: unknown, visible: boolean) => callback(visible);
      transport.on('ui:windowVisible', handler);
      return () => transport.removeListener('ui:windowVisible', handler);
    },

    // Theme animation freeze (window minimized / hidden to tray)
    onAnimationsPaused: (callback: (paused: boolean) => void) => {
      const handler = (_event: unknown, paused: boolean) => callback(paused);
      transport.on('ui:animationsPaused', handler);
      return () => {
        transport.removeListener('ui:animationsPaused', handler);
      };
    },

    // Music API & Stream
    search: (query, limit, source, requestId) =>
      transport.invoke('music:search', query, limit, source, requestId),
    searchArtists: (query, limit, source, requestId) =>
      transport.invoke('music:searchArtists', query, limit, source, requestId),
    searchArtistTracks: (artist, source, requestId) =>
      transport.invoke('music:searchArtistTracks', artist, source, requestId),
    cancelSearch: (requestId) => transport.invoke('music:cancelSearch', requestId),
    getCharts: (region?: ChartRegion) => transport.invoke('music:getCharts', region),
    getGenres: () => transport.invoke('music:getGenres'),
    getGenreTracks: (genreId, source) => transport.invoke('music:getGenreTracks', genreId, source),
    getAutocomplete: (query, source) => transport.invoke('music:getAutocomplete', query, source),
    getArtist: (idOrName: string | number, artistName?: string, artistSource?: string) =>
      transport.invoke('music:getArtist', idOrName, artistName, artistSource),
    getArtistAllTracks: (idOrName: string | number, artistName?: string, artistSource?: string) =>
      transport.invoke('music:getArtistAllTracks', idOrName, artistName, artistSource),
    getAlbumTracks: (albumId?: string | number, albumTitle?: string, artistName?: string) =>
      transport.invoke('music:getAlbumTracks', albumId, albumTitle, artistName),
    getWaveBatch: (mood, seedTracks, excludeIds, context, requestId) =>
      transport.invoke('music:getWaveBatch', mood, seedTracks, excludeIds, context, requestId),
    cancelWaveBatch: (requestId) => transport.invoke('music:cancelWaveBatch', requestId),
    getRecommendedTracks: (previousIds, previousTracks, options) =>
      transport.invoke('music:getRecommendedTracks', previousIds, previousTracks, options),
    getFullStreamUrl: (track, options, requestId) =>
      transport.invoke('music:getFullStreamUrl', track, options, requestId),
    cancelStreamResolve: (requestId) => transport.invoke('music:cancelStreamResolve', requestId),
    getOfflineAudioUrl: (id: string) => transport.invoke('music:offlineAudioUrl', id),
    cancelAudioDownload: (requestId: string) =>
      transport.invoke('music:cancelAudioDownload', requestId),
    onAudioDownloadProgress: (callback) => {
      const listener = (_event: unknown, progress: Parameters<typeof callback>[0]) =>
        callback(progress);
      transport.on('music:audioDownloadProgress', listener);
      return () => transport.removeListener('music:audioDownloadProgress', listener);
    },

    // Diagnostics & Playback Logger
    logPlaybackEvent: (level, message, meta) =>
      transport.send('logger:logPlaybackEvent', { level, message, meta }),
    getRecentPlaybackLogs: (limit?: number) => transport.invoke('logger:getRecentLogs', limit),
    openLogFile: () => transport.invoke('app:openLogFile'),

    // Lyrics, Chords & Songsterr Tabs API
    hasLyrics: (title: string, artist: string, duration?: number) =>
      transport.invoke('music:hasLyrics', { title, artist, duration }),
    getLyrics: (title: string, artist: string, duration?: number) =>
      transport.invoke('music:getLyrics', { title, artist, duration }),
    getChords: (payload: { title: string; artist: string }) =>
      transport.invoke('music:getChords', payload),
    getSongsterrTab: (payload: { title: string; artist: string }) =>
      transport.invoke('music:getSongsterrTab', payload),
    getOfficialVideoClip: (artist: string, title: string, apiKey?: string) =>
      transport.invoke('music:getOfficialVideoClip', artist, title, apiKey),
    getVideoStream: (videoId, options) =>
      transport.invoke('music:getVideoStream', videoId, options),

    // Desktop Mini-Widget
    toggleWidget: () => transport.invoke('widget:toggle'),
    isWidgetOpen: () => transport.invoke('widget:isOpen'),
    onWidgetVisibilityChanged: (callback) => {
      const handler = (_event: unknown, open: boolean) => callback(open);
      transport.on('widget:visibilityChanged', handler);
      return () => transport.removeListener('widget:visibilityChanged', handler);
    },
    sendWidgetState: (state) => transport.send('widget:sendState', state),
    sendWidgetProgress: (time) => transport.send('widget:sendProgress', time),
    onWidgetProgress: (callback) => {
      const handler = (_event: unknown, time: number) => callback(time);
      transport.on('widget:progress', handler);
      return () => transport.removeListener('widget:progress', handler);
    },
    sendWidgetCommand: (command, data) => transport.send('widget:command', { command, data }),
    onWidgetCommand: (callback) => {
      const handler = (_event: unknown, command: string, data?: number) => callback(command, data);
      transport.on('widget:command', handler);
      return () => transport.removeListener('widget:command', handler);
    },
    onWidgetStateUpdate: (callback) => {
      const handler = (_event: unknown, state: WidgetState) => callback(state);
      transport.on('widget:stateUpdate', handler);
      return () => transport.removeListener('widget:stateUpdate', handler);
    },

    getLibraryPage: (request) => transport.invoke('db:getLibraryPage', request),
    getLibraryStats: () => transport.invoke('db:getLibraryStats'),
    getLibraryPlaybackRows: (request) => transport.invoke('db:getLibraryPlaybackRows', request),
    getSavedAlbumIds: () => transport.invoke('db:getSavedAlbumIds'),
    getArtistMembership: () => transport.invoke('db:getArtistMembership'),

    // SQLite - Liked Tracks
    getLikedTrackIds: () => transport.invoke('db:getLikedTrackIds'),
    getLikedTracks: () => transport.invoke('db:getLikedTracks'),
    isTrackLiked: (deezerId: string | number) => transport.invoke('db:isTrackLiked', deezerId),
    toggleLikeTrack: async (track) => ({
      liked: membershipFlag(await transport.invoke('db:toggleLikeTrack', track), 'liked'),
    }),

    // SQLite - Saved Albums
    getSavedAlbums: () => transport.invoke('db:getSavedAlbums'),
    isAlbumSaved: (albumId: string | number) => transport.invoke('db:isAlbumSaved', albumId),
    toggleSaveAlbum: async (album) => ({
      saved: membershipFlag(await transport.invoke('db:toggleSaveAlbum', album), 'saved'),
    }),

    // SQLite - Followed Artists
    getFollowedArtists: () => transport.invoke('db:getFollowedArtists'),
    isArtistFollowed: (artistId: string | number) =>
      transport.invoke('db:isArtistFollowed', artistId),
    toggleFollowArtist: async (artist) => ({
      followed: membershipFlag(await transport.invoke('db:toggleFollowArtist', artist), 'followed'),
    }),

    // SQLite - Playlists
    getPlaylists: () => transport.invoke('db:getPlaylists'),
    getTrackPlaylistIds: (trackId: string | number) =>
      transport.invoke('db:getTrackPlaylistIds', trackId),
    createPlaylist: (name: string, description?: string) =>
      transport.invoke('db:createPlaylist', name, description),
    updatePlaylist: (playlistId, changes) =>
      transport.invoke('db:updatePlaylist', playlistId, changes),
    setPlaylistCover: (playlistId: string, coverUrl: string) =>
      transport.invoke('db:setPlaylistCover', playlistId, coverUrl),
    deletePlaylist: (playlistId: string) => transport.invoke('db:deletePlaylist', playlistId),
    getPlaylistTracks: (playlistId: string) => transport.invoke('db:getPlaylistTracks', playlistId),
    addTrackToPlaylist: (playlistId: string, track) =>
      transport.invoke('db:addTrackToPlaylist', playlistId, track),
    removeTrackFromPlaylist: (playlistId: string, trackDeezerId: string | number) =>
      transport.invoke('db:removeTrackFromPlaylist', playlistId, trackDeezerId),

    // SQLite - Search History
    getSearchHistory: (limit?: number) => transport.invoke('db:getSearchHistory', limit),
    addSearchHistory: (query: string) => transport.invoke('db:addSearchHistory', query),
    clearSearchHistory: () => transport.invoke('db:clearSearchHistory'),
    removeSearchHistoryItem: (id: number) => transport.invoke('db:removeSearchHistoryItem', id),

    // SQLite - Local Scrobbling & Dislikes
    recordPlaybackSession: (data) => transport.invoke('db:recordPlaybackSession', data),
    dislikeTrack: (track) => transport.invoke('db:dislikeTrack', track),
    undislikeTrack: (trackId) => transport.invoke('db:undislikeTrack', trackId),
    getDislikedTrackIds: () => transport.invoke('db:getDislikedTrackIds'),

    // SQLite - Listening History
    addListeningHistory: (track) => transport.invoke('db:addListeningHistory', track),
    getListeningHistory: (limit?: number, uniqueTracks?: boolean) =>
      transport.invoke('db:getListeningHistory', limit, uniqueTracks),
    clearListeningHistory: () => transport.invoke('db:clearListeningHistory'),

    onTrackLoudness: (callback) => {
      const handler = (_event: unknown, data: { trackId: string | number; gainDb: number }) =>
        callback(data);
      transport.on('music:trackLoudness', handler);
      return () => transport.removeListener('music:trackLoudness', handler);
    },
    onYouTubeSessionReset: (callback) => {
      const handler = () => callback();
      transport.on('music:youtubeSessionReset', handler);
      return () => transport.removeListener('music:youtubeSessionReset', handler);
    },
    warmYouTubePlayback: () => transport.invoke('music:warmYouTubePlayback'),
    onSharedListenTrack: (callback) => {
      const handler = (_event: unknown, track: import('../types').Track) => callback(track);
      transport.on('listen:track', handler);
      void transport.invoke('listen:ready');
      return () => transport.removeListener('listen:track', handler);
    },

    // Discord Rich Presence
    updateDiscordRpc: (data) => transport.invoke('discord:updateActivity', data),
    clearDiscordRpc: () => transport.invoke('discord:clearActivity'),
    toggleDiscordRpc: (enabled: boolean) => transport.invoke('discord:toggleRpc', enabled),

    // SQLite - Backup & Restore
    exportDatabase: () => transport.invoke('db:exportDatabase'),
    startLanSync: () => transport.invoke('sync:start'),
    stopLanSync: () => transport.invoke('sync:stop'),
    getLanSyncStatus: () => transport.invoke('sync:status'),
    getLanImportRequest: () => transport.invoke('sync:pendingImport'),
    respondLanImport: (id, accepted) => transport.invoke('sync:respondImport', id, accepted),
    onLanImportRequest: (callback) => {
      const handler = (_event: unknown, request: import('../types').LanImportRequest | null) =>
        callback(request);
      transport.on('sync:importRequest', handler);
      return () => transport.removeListener('sync:importRequest', handler);
    },
    onLanSyncImported: (callback: () => void) => {
      const handler = () => callback();
      transport.on('sync:imported', handler);
      return () => transport.removeListener('sync:imported', handler);
    },
    importDatabase: () => transport.invoke('db:importDatabase'),

    // Video Wallpaper (Desktop custom themes)
    selectWallpaperVideo: () => transport.invoke('wallpaper:selectVideo'),

    // Listening Stats
    getStats: () => transport.invoke('db:getStats'),

    // Zapret DPI Integration (Flowseal/zapret-discord-youtube)
    findZapretConfig: () => transport.invoke('app:findZapret'),
    applyZapretDomains: () => transport.invoke('app:applyZapret'),
    selectZapretFile: () => transport.invoke('app:selectZapretFile'),
  };
}
