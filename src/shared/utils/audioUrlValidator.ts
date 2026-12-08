/**
 * Audio URL Validator
 *
 * Strict validator to guarantee that only actual media stream URLs or audio blobs
 * are ever passed to HTML5 <audio src>. Blocks HTML web pages and API metadata endpoints
 * that cause fatal Chromium demuxer crashes (MEDIA_ELEMENT_ERROR / FFmpegDemuxer).
 */
export function isPlayableDirectAudioUrl(url: string | null | undefined): boolean {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (/^media:\/\/offline\/[a-f0-9-]{36}\.(?:mp4|mp3|webm|ogg|aac)$/.test(trimmed)) return true;
  if (
    !trimmed.startsWith('http://') &&
    !trimmed.startsWith('https://') &&
    !trimmed.startsWith('blob:') &&
    !trimmed.startsWith('data:')
  ) {
    return false;
  }
  if (
    trimmed.includes('youtube.com/watch') ||
    trimmed.includes('youtube.com/embed') ||
    trimmed.includes('youtu.be/') ||
    trimmed.includes('music.youtube.com') ||
    trimmed.includes('api-v2.soundcloud.com')
  ) {
    return false;
  }
  return true;
}

export function isYouTubeAudioStreamUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    const hostname = parsed.hostname.toLowerCase();
    if (hostname === 'googlevideo.com' || hostname.endsWith('.googlevideo.com')) return true;
    const mediaOrigin = typeof window === 'undefined' ? undefined : window.__SOSO_MEDIA_ORIGIN__;
    return (
      parsed.origin !== 'null' &&
      parsed.origin === mediaOrigin &&
      /^\/stream\/youtube\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?:\.m3u8)?$/.test(
        parsed.pathname,
      )
    );
  } catch {
    return false;
  }
}
