import { useCallback, useEffect, useRef, useState } from 'react';
import type { Track } from '../types';
import { platformBridge } from '../bridge/platformBridge';
import { emitToast } from '../context/ToastContext';
import { useYouTubeAvailability } from './useYouTubeAvailability';
import {
  attachHlsVideo,
  isHlsVideoUrl,
  watchVideoStartup,
  watchVideoProgress,
  syncVideoPlayback,
} from '../utils/videoStreamPlayback';
import { getVideoPlaybackError, type VideoPlaybackError } from '../utils/videoPlaybackError';

type Options = {
  currentTrack: Track | null;
  currentTime: number;
  isPlaying: boolean;
  isOpen: boolean;
  viewMode: 'lyrics' | 'guitar';
  isMobileLayout: boolean;
};

export function useLyricsVideo({
  currentTrack,
  currentTime,
  isPlaying,
  isOpen,
  viewMode,
  isMobileLayout,
}: Options) {
  // Video Clip State
  const [clipSelection, setClipSelection] = useState<{
    trackId: Track['id'];
    videoId: string;
  } | null>(null);
  const activeVideoId =
    clipSelection?.trackId === currentTrack?.id ? (clipSelection?.videoId ?? null) : null;
  const youtubeDisabled = useYouTubeAvailability();
  useEffect(() => {
    if (youtubeDisabled) setShowVideo(false);
  }, [youtubeDisabled]);
  const [clipSearchStatus, setClipSearchStatus] = useState<
    'idle' | 'searching' | 'found' | 'missing'
  >('idle');
  const [videoStreamUrl, setVideoStreamUrl] = useState<string | null>(null);
  const [clipPlaybackError, setClipPlaybackError] = useState<VideoPlaybackError | null>(null);
  const [videoResolveAttempt, setVideoResolveAttempt] = useState(0);
  const [isResolvingVideoStream, setIsResolvingVideoStream] = useState(false);
  const [showVideo, setShowVideo] = useState<boolean>(true);
  const videoElementRef = useRef<HTMLVideoElement | null>(null);

  const videoRecoveryRef = useRef(0);
  const videoFreshRequestRef = useRef(false);
  const clipPlaybackStateRef = useRef({ time: currentTime, playing: isPlaying, enabled: false });
  clipPlaybackStateRef.current = {
    time: currentTime,
    playing: isPlaying,
    enabled: isOpen && viewMode === 'lyrics' && showVideo,
  };
  const clipArtist =
    typeof currentTrack?.artist === 'object'
      ? currentTrack.artist.name
      : String(currentTrack?.artist || '');
  const clipTitle = (currentTrack?.title || '').replace(/\([^)]*\)|\[[^\]]*\]/g, '').trim();

  useEffect(() => {
    videoRecoveryRef.current = 0;
  }, [isOpen, activeVideoId]);

  const retryVideoStream = useCallback(() => {
    if (videoRecoveryRef.current >= 1) return false;
    videoRecoveryRef.current++;
    videoFreshRequestRef.current = true;
    setVideoStreamUrl(null);
    setIsResolvingVideoStream(true);
    setVideoResolveAttempt((attempt) => attempt + 1);
    return true;
  }, []);

  const showCoverAfterClipFailure = useCallback((error: VideoPlaybackError) => {
    setVideoStreamUrl(null);
    setIsResolvingVideoStream(false);
    setClipPlaybackError(error);
    setShowVideo(false);
  }, []);

  const handleDirectVideoFailure = useCallback(() => {
    if (!retryVideoStream()) showCoverAfterClipFailure('unavailable');
  }, [retryVideoStream, showCoverAfterClipFailure]);

  useEffect(
    () =>
      window.electronAPI?.onYouTubeSessionReset?.(() => {
        videoRecoveryRef.current = 0;
        videoFreshRequestRef.current = true;
        setClipPlaybackError(null);
        setVideoStreamUrl(null);
        setVideoResolveAttempt((attempt) => attempt + 1);
      }),
    [],
  );

  useEffect(() => {
    const video = videoElementRef.current;
    if (
      !isOpen ||
      viewMode !== 'lyrics' ||
      !showVideo ||
      isResolvingVideoStream ||
      !video ||
      !videoStreamUrl
    )
      return;
    let active = true;
    const log = (event: string) => {
      const message = '[Clip:Playback] clip=' + activeVideoId + ' ' + event;
      window.electronAPI?.logPlaybackEvent?.('info', message);
    };
    const fail = (reason: string) => {
      if (!active) return;
      active = false;
      log('failed ' + reason);
      handleDirectVideoFailure();
    };
    log('attach type=' + (isHlsVideoUrl(videoStreamUrl) ? 'hls' : 'progressive'));
    const stopProgress = watchVideoProgress(video, () => clipPlaybackStateRef.current, fail, log);
    const detach = isHlsVideoUrl(videoStreamUrl)
      ? attachHlsVideo(video, videoStreamUrl, () => fail('hls-startup'))
      : watchVideoStartup(video, () => fail('startup'), videoStreamUrl);
    return () => {
      active = false;
      stopProgress();
      detach();
    };
  }, [
    isOpen,
    showVideo,
    videoStreamUrl,
    isResolvingVideoStream,
    activeVideoId,
    viewMode,
    handleDirectVideoFailure,
    youtubeDisabled,
  ]);

  // Fetch direct video MP4 stream when activeVideoId changes
  useEffect(() => {
    let isCancelled = false;
    if (youtubeDisabled || !isOpen || !showVideo || viewMode !== 'lyrics' || !activeVideoId) {
      setVideoStreamUrl(null);
      setIsResolvingVideoStream(false);
      return;
    }

    setVideoStreamUrl(null);
    setIsResolvingVideoStream(true);
    if (platformBridge.getVideoStream) {
      platformBridge
        .getVideoStream(activeVideoId, { forceRefresh: videoFreshRequestRef.current })
        .then((url) => {
          if (!isCancelled) {
            if (!url) {
              handleDirectVideoFailure();
              return;
            }
            setVideoStreamUrl(url);
            setIsResolvingVideoStream(false);
          }
        })
        .catch((err) => {
          console.warn('[LyricsModal] Direct video resolution notice:', err);
          if (!isCancelled) {
            const access = getVideoPlaybackError(err);
            if (access === 'unavailable') handleDirectVideoFailure();
            else showCoverAfterClipFailure(access);
          }
        });
      videoFreshRequestRef.current = false;
    }

    return () => {
      isCancelled = true;
    };
  }, [
    isOpen,
    showVideo,
    viewMode,
    activeVideoId,
    currentTrack?.id,
    videoResolveAttempt,
    handleDirectVideoFailure,
    showCoverAfterClipFailure,
    youtubeDisabled,
  ]);

  useEffect(() => {
    const video = videoElementRef.current;
    if (!video) return;
    if (isOpen && viewMode === 'lyrics' && showVideo) {
      syncVideoPlayback(video, currentTime, isPlaying);
    } else {
      video.pause();
    }
  }, [isOpen, viewMode, showVideo, videoStreamUrl, currentTime, isPlaying]);

  const [isClipSearchEnabled, setIsClipSearchEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem('soso_find_clips') !== 'false';
    } catch {
      return true;
    }
  });

  useEffect(() => {
    const handleSettingsChange = (e: any) => {
      if (e?.detail?.key === 'soso_find_clips') {
        const val = e.detail.value !== false && e.detail.value !== 'false';
        setIsClipSearchEnabled(val);
        if (!val) {
          setShowVideo(false);
          setClipSelection(null);
        }
      }
    };
    window.addEventListener('soso:settings-changed' as any, handleSettingsChange);
    return () => window.removeEventListener('soso:settings-changed' as any, handleSettingsChange);
  }, []);

  // Video resolution: direct YouTube track or search for official video clip
  useEffect(() => {
    let isCancelled = false;
    if (!isOpen || !currentTrack || !isClipSearchEnabled) {
      setClipSelection(null);
      setShowVideo(false);
      setClipSearchStatus('idle');
      setClipPlaybackError(null);
      return;
    }

    setClipSelection(null);
    setVideoStreamUrl(null);
    setShowVideo(false);
    setClipSearchStatus('searching');
    setClipPlaybackError(null);

    const resolveVideo = async () => {
      try {
        const rawArtist = clipArtist,
          cleanTitle = clipTitle;

        const storedApiKey = localStorage.getItem('soso_youtube_api_key') || undefined;
        // 1. Dedicated search for authentic official music video (filters out Topic/audio releases, covers, tutorials)
        const officialVid = await platformBridge.getOfficialVideoClip(
          rawArtist,
          cleanTitle,
          storedApiKey,
        );
        if (isCancelled) return;

        if (officialVid && /^[a-zA-Z0-9_-]{11}$/.test(officialVid)) {
          setIsResolvingVideoStream(!isMobileLayout);
          setClipSelection({ trackId: currentTrack.id, videoId: officialVid });
          setShowVideo(!isMobileLayout);
          setClipSearchStatus('found');
          return;
        }
      } catch (err) {
        console.warn('[LyricsModal] Failed to search for video clip:', err);
      }

      if (!isCancelled) {
        setClipSelection(null);
        setShowVideo(false);
        setClipSearchStatus('missing');
      }
    };

    resolveVideo();

    return () => {
      isCancelled = true;
    };
  }, [isOpen, currentTrack?.id, clipArtist, clipTitle, isClipSearchEnabled, isMobileLayout]);

  const handleVideoToggle = () => {
    if (youtubeDisabled) return;
    if (activeVideoId && clipPlaybackError && clipPlaybackError !== 'unavailable') {
      emitToast(
        clipPlaybackError === 'age-restricted'
          ? 'YouTube требует подтверждения возраста для этого клипа.'
          : clipPlaybackError === 'account-stream-unavailable'
            ? 'YouTube не предоставил плееру совместимый поток для подключённого аккаунта.'
            : clipPlaybackError === 'verification-required'
              ? 'YouTube требует проверки на бота для этого клипа.'
              : 'YouTube требует входа для этого клипа.',
        'info',
      );
      return;
    }
    if (!activeVideoId) {
      emitToast(
        clipSearchStatus === 'searching'
          ? 'Ищем официальный клип…'
          : 'Официальный клип не найден. Показываем обложку.',
        'info',
      );
      return;
    }
    if (clipPlaybackError) {
      videoRecoveryRef.current = 0;
      videoFreshRequestRef.current = true;
      setClipPlaybackError(null);
      setVideoResolveAttempt((attempt) => attempt + 1);
      setShowVideo(true);
    } else {
      setShowVideo((prev) => !prev);
    }
  };

  return {
    state: {
      activeVideoId,
      clipSearchStatus,
      videoStreamUrl,
      clipPlaybackError,
      isResolvingVideoStream,
      showVideo,
      isClipSearchEnabled,
      youtubeDisabled,
    },
    controls: {
      handleDirectVideoFailure,
      handleVideoToggle,
    },
    elements: { videoElementRef },
  };
}
