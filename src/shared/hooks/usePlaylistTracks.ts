import { duplicateTracks } from '../utils/playlistTools';
import { likedTrackToTrack } from '../utils/libraryTrack';
import { useEffect, useRef, useState, useCallback } from 'react';
import type { Track } from '../types';
import { platformBridge } from '../bridge/platformBridge';
import { detectTrackSource } from '../utils/formatters';
import { DISLIKED_PLAYLIST_ID, TASTE_EXCLUSIONS_PLAYLIST_ID } from '../utils/dislikedPlaylist';

/** Refresh after committed mutations, preserving the visible list and its scroll position. */
export function usePlaylistTracks(playlistId: string) {
  const [tracks, setTracks] = useState<Track[]>([]);
  const [loading, setLoading] = useState(true);
  const [counts, setCounts] = useState<Map<string, number>>(new Map());
  const request = useRef(0);
  const loadPlaylistTracks = useCallback(async () => {
    const generation = ++request.current;
    try {
      if (
        playlistId === 'system:recent' ||
        playlistId === 'system:duplicates' ||
        playlistId === 'system:smart'
      ) {
        const smart = playlistId === 'system:smart';
        const [likes, history] = await Promise.all([
          smart
            ? platformBridge.getTasteProfile(true).then((profile) => profile.likes)
            : platformBridge.getLikedTracks(),
          smart ? platformBridge.getListeningHistory(500) : Promise.resolve([]),
        ]);
        if (generation !== request.current) return;
        const frequency = new Map<string, number>();
        for (const row of history) {
          const key = String(row.track_id ?? row.deezer_id ?? row.id);
          frequency.set(key, (frequency.get(key) || 0) + 1);
        }
        setCounts(frequency);
        const list =
          playlistId === 'system:recent'
            ? [...likes]
                .sort((a, b) => (b.liked_at || '').localeCompare(a.liked_at || ''))
                .slice(0, 100)
            : likes;
        const mapped = list.map((row) => ({
          ...likedTrackToTrack(row),
          recordingId: row.recordingId,
          tags: row.tags,
          waveMetadataScope: row.waveMetadataScope,
        }));
        setTracks(playlistId === 'system:duplicates' ? duplicateTracks(mapped) : mapped);
        return;
      }
      const rows = await platformBridge.getPlaylistTracks(playlistId);
      if (generation !== request.current) return;
      setTracks(
        rows.map((row) => {
          let cover = row.cover_url || '';
          if (cover.includes('sndcdn.com')) cover = cover.replace('-large.', '-t500x500.');
          if (cover.includes('unsplash.com')) cover = '';
          return {
            id: row.track_deezer_id,
            recordingId: row.recordingId,
            title: row.title,
            artist: { name: row.artist },
            album: {
              title: row.album || '',
              cover,
              cover_medium: cover,
              cover_big: cover,
              cover_xl: cover,
            },
            duration: row.duration > 0 ? row.duration : 0,
            preview: row.preview_url,
            source: detectTrackSource(row),
          };
        }),
      );
    } catch (error) {
      console.error('Error loading playlist tracks:', error);
    } finally {
      if (generation === request.current) setLoading(false);
    }
  }, [playlistId]);

  useEffect(() => {
    setTracks([]);
    setLoading(true);
    void loadPlaylistTracks();
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const changed = (event: Event) => {
      const id = (event as CustomEvent<{ playlistId?: string }>).detail?.playlistId;
      if (id && id !== playlistId) return;
      // Invalidate an in-flight pre-mutation snapshot immediately.
      request.current += 1;
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => void loadPlaylistTracks(), 40);
    };
    window.addEventListener('soso:playlists-updated', changed);
    if (
      playlistId === 'system:recent' ||
      playlistId === 'system:duplicates' ||
      playlistId === 'system:smart'
    ) {
      window.addEventListener('soso:favorites-updated', changed);
      window.addEventListener('soso:history-updated', changed);
    }
    if (playlistId === DISLIKED_PLAYLIST_ID)
      window.addEventListener('soso:dislikes-updated', changed);
    if (playlistId === TASTE_EXCLUSIONS_PLAYLIST_ID)
      window.addEventListener('soso:taste-policy-changed', changed);
    return () => {
      request.current += 1;
      clearTimeout(refreshTimer);
      window.removeEventListener('soso:playlists-updated', changed);
      window.removeEventListener('soso:favorites-updated', changed);
      window.removeEventListener('soso:history-updated', changed);
      window.removeEventListener('soso:dislikes-updated', changed);
      window.removeEventListener('soso:taste-policy-changed', changed);
    };
  }, [playlistId, loadPlaylistTracks]);
  return { tracks, loading, loadPlaylistTracks, counts };
}
