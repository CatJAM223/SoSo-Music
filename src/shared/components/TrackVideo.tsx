import React, { useState } from 'react';
import { Music, Play } from 'lucide-react';
import { useTrackVideo } from '../hooks/useTrackVideo';
import { isHlsVideoUrl } from '../utils/videoStreamPlayback';
import { t } from '../i18n/locale';
import { useAudioState, useAudioProgress } from '../context/AudioContext';
function ClipVideo({
  videoRef,
  clipId,
  streamUrl,
  playing,
  onFailure,
}: {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  clipId: string;
  streamUrl: string;
  playing: boolean;
  onFailure: () => void;
}) {
  const [hasFrame, setHasFrame] = useState(false);
  return (
    <div
      aria-hidden="true"
      className={`absolute inset-0 overflow-hidden bg-black pointer-events-none ${hasFrame ? '' : 'opacity-0'}`}
    >
      <video
        ref={videoRef}
        data-clip-id={clipId}
        width={1280}
        height={720}
        crossOrigin={window.__SOSO_MEDIA_ORIGIN__ ? 'anonymous' : undefined}
        muted
        playsInline
        disablePictureInPicture
        autoPlay={playing}
        className="w-full h-full select-none object-cover"
        onLoadedData={() => setHasFrame(true)}
        onPlaying={() => setHasFrame(true)}
        onEmptied={() => setHasFrame(false)}
        onError={(event) => {
          if (event.currentTarget !== videoRef.current) return;
          setHasFrame(false);
          window.desktopAPI?.logPlaybackEvent?.(
            'warn',
            '[Clip:Playback] clip=' + clipId + ' media-error=' + event.currentTarget.error?.code,
          );
          if (!isHlsVideoUrl(streamUrl)) onFailure();
        }}
      />
    </div>
  );
}

export function TrackVideo({ visible }: { visible: boolean }) {
  const { currentTrack, isPlaying } = useAudioState();
  const { currentTime } = useAudioProgress();
  const {
    state: {
      activeVideoId,
      videoStreamUrl,
      clipPlaybackError,
      isResolvingVideoStream,
      showVideo,
      isClipSearchEnabled,
      youtubeDisabled,
    },
    controls: { handleDirectVideoFailure, handleVideoToggle },
    elements: { videoElementRef },
  } = useTrackVideo({ currentTrack, currentTime, isPlaying, visible });
  const showNativeClip = Boolean(
    showVideo && activeVideoId && videoStreamUrl && !isResolvingVideoStream,
  );

  if (!visible) return null;
  return (
    <>
      {showNativeClip && activeVideoId && videoStreamUrl && (
        <ClipVideo
          key={activeVideoId + ':' + videoStreamUrl}
          videoRef={videoElementRef}
          clipId={activeVideoId}
          streamUrl={videoStreamUrl}
          playing={isPlaying}
          onFailure={handleDirectVideoFailure}
        />
      )}

      {/* Toggle button: Клип / Обложка */}
      {isClipSearchEnabled && (
        <button
          type="button"
          disabled={youtubeDisabled}
          data-youtube-disabled={youtubeDisabled ? 'true' : undefined}
          onClick={handleVideoToggle}
          aria-label={showVideo && activeVideoId ? t('Показать обложку') : t('Показать клип')}
          className="track-clip-button absolute bottom-3.5 right-3.5 px-3 py-1.5 rounded-full bg-black/60 hover:bg-black/80 backdrop-blur-md border border-white/20 text-xs font-bold text-white flex items-center gap-1.5 shadow-2xl transition-all active:scale-95 z-20 pointer-events-auto"
          data-youtube-access-error={
            clipPlaybackError && clipPlaybackError !== 'unavailable' ? clipPlaybackError : undefined
          }
          title={
            clipPlaybackError === 'account-stream-unavailable'
              ? t('Поток YouTube недоступен в плеере')
              : clipPlaybackError === 'age-restricted'
                ? t('YouTube требует подтверждения возраста')
                : clipPlaybackError === 'verification-required'
                  ? t('YouTube требует проверки на бота')
                  : clipPlaybackError === 'sign-in-required'
                    ? t('YouTube требует входа')
                    : clipPlaybackError
                      ? t('Повторить загрузку найденного клипа')
                      : !activeVideoId
                        ? t('Проверить наличие официального клипа')
                        : showVideo
                          ? t('Показать обложку альбома')
                          : t('Показать видеоклип')
          }
        >
          {showVideo && activeVideoId ? (
            <>
              <Music className="w-3.5 h-3.5" />
              <span>{t('Обложка')}</span>
            </>
          ) : (
            <>
              <Play className="w-3.5 h-3.5 fill-current" />
              <span>
                {clipPlaybackError === 'account-stream-unavailable'
                  ? t('Клип недоступен')
                  : clipPlaybackError === 'age-restricted'
                    ? t('Клип 18+')
                    : clipPlaybackError === 'verification-required'
                      ? t('Проверка YouTube')
                      : clipPlaybackError === 'sign-in-required'
                        ? t('YouTube требует входа')
                        : clipPlaybackError
                          ? t('Повторить')
                          : t('Клип')}
              </span>
            </>
          )}
        </button>
      )}
    </>
  );
}
