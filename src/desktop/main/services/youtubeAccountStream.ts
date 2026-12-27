import { assertStreamResolveActive, streamWait } from './streamResolveContext.ts';
import type { StreamResolveOptions } from '../../../shared/types/index.ts';
import { runJsonCompute } from '../../../shared/compute/jsonCompute.ts';
import { classifyYouTubeAudioAccessError } from '../../../shared/utils/youtubeAudioAccessError.ts';

export interface YouTubeAccountStream {
  url: string;
  duration?: number;
  gainDb?: number;
  audioIncludesVideo?: boolean;
  audioContainer?: 'hls' | 'progressive';
  audioItag?: number;
  /** Delivery was checked using the same network route as the player. */
  deliveryVerified?: boolean;
  client?: 'TVHTML5';
}

export function isYouTubeStreamUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      (url.hostname === 'googlevideo.com' || url.hostname.endsWith('.googlevideo.com'))
    );
  } catch {
    return false;
  }
}

type WebFormat = {
  itag: number;
  bitrate: number;
  mime_type: string;
  has_audio: boolean;
  has_video: boolean;
  url?: string;
  signature_cipher?: string;
  cipher?: string;
  height?: number;
  drm_families?: string[];
  audio_track?: { audio_is_default?: boolean };
  is_original?: boolean;
  is_dubbed?: boolean;
  is_auto_dubbed?: boolean;
  is_descriptive?: boolean;
  is_secondary?: boolean;
  decipher: (player?: any) => Promise<string>;
};

type WebInfo = {
  basic_info: { id?: string; duration?: number };
  playability_status?: { status?: string; reason?: string };
  player_config?: { audio_config?: { loudness_db?: number } };
  streaming_data?: {
    adaptive_formats?: WebFormat[];
    formats?: WebFormat[];
    hls_manifest_url?: string;
  };
};

type StreamCandidate = ({ index: number } | { url: string }) & { combined?: boolean };
type Manifest = { manifest: string; base: string };

// Send only format metadata. Keep the YouTube.js instances and their private
// response caches here so decipher() always runs on the original object.
function streamPlan(
  video: boolean,
  formats: WebFormat[],
  hls?: Manifest,
  options: StreamResolveOptions = {},
  hasHls = false,
) {
  return runJsonCompute<StreamCandidate[]>('provider_policy', {
    op: 'youtube_streams',
    video,
    ...hls,
    hasHls,
    alternate: options.preferAlternateFormat,
    excludeItag: options.excludeItag,
    formats: formats.map((format) => ({
      itag: format.itag,
      bitrate: format.bitrate,
      height: format.height,
      mime: format.mime_type,
      hasAudio: format.has_audio,
      hasVideo: format.has_video,
      addressed: !!(format.url || format.signature_cipher || format.cipher),
      drm: !!format.drm_families?.length,
      defaultAudio: format.audio_track?.audio_is_default,
      original: format.is_original,
      dubbed: format.is_dubbed,
      autoDubbed: format.is_auto_dubbed,
      descriptive: format.is_descriptive,
      secondary: format.is_secondary,
    })),
  });
}

export function selectYouTubeHlsAudio(manifest: string, base: string): string {
  const first = streamPlan(false, [], { manifest, base })[0];
  return first && 'url' in first && !first.combined ? first.url : '';
}

export function selectYouTubeHlsVideo(manifest: string, base: string): string {
  const first = streamPlan(true, [], { manifest, base })[0];
  return first && 'url' in first ? first.url : '';
}

/** Prefer Safari HLS; web direct formats may require a separate GVS attestation token. */
export async function extractYouTubeAccountStream(
  videoId: string,
  info: WebInfo,
  player: { decipher: (url: string) => Promise<string> } | undefined,
  fetchManifest: (url: string) => Promise<string>,
  options: StreamResolveOptions = {},
): Promise<YouTubeAccountStream> {
  assertStreamResolveActive();
  if (info.basic_info.id && info.basic_info.id !== videoId)
    throw new Error('YouTube returned another recording');
  const access = classifyYouTubeAudioAccessError(info.playability_status);
  if (access) throw new Error(access);
  if (info.playability_status?.status !== 'OK')
    throw new Error('YouTube не разрешил воспроизведение этого трека.');
  const described = [
    ...(info.streaming_data?.adaptive_formats || []),
    ...(info.streaming_data?.formats || []),
  ];
  const loudness = info.player_config?.audio_config?.loudness_db;
  const metadata = {
    duration: info.basic_info.duration,
    ...(typeof loudness === 'number' && Number.isFinite(loudness)
      ? { gainDb: Math.max(-24, Math.min(18, -loudness)) }
      : {}),
  };
  const manifestUrl = info.streaming_data?.hls_manifest_url;
  let hls: Manifest | undefined;
  if (!options.preferAlternateFormat && manifestUrl && isYouTubeStreamUrl(manifestUrl)) {
    try {
      const decoded = player ? await streamWait(player.decipher(manifestUrl)) : manifestUrl;
      if (!isYouTubeStreamUrl(decoded)) throw new Error('Invalid YouTube manifest URL');
      const manifest = await streamWait(fetchManifest(decoded));
      hls = { manifest, base: decoded };
    } catch {
      assertStreamResolveActive();
    }
  }
  for (const candidate of streamPlan(false, described, hls, options, !!manifestUrl)) {
    const combined = candidate.combined ? { audioIncludesVideo: true } : {};
    if ('url' in candidate)
      return { url: candidate.url, ...metadata, ...combined, audioContainer: 'hls' };
    const format = described[candidate.index];
    try {
      const url = await streamWait(format.decipher(player));
      if (isYouTubeStreamUrl(url))
        return {
          url,
          ...metadata,
          ...combined,
          audioContainer: 'progressive',
          audioItag: format.itag,
        };
    } catch {
      assertStreamResolveActive();
    }
  }
  throw new Error('YouTube не выдал поддерживаемый аудиопоток для подключённой сессии.');
}

export async function extractYouTubeAccountVideo(
  videoId: string,
  info: WebInfo,
  player: { decipher: (url: string) => Promise<string> } | undefined,
  fetchManifest: (url: string) => Promise<string>,
): Promise<YouTubeAccountStream> {
  assertStreamResolveActive();
  if (info.basic_info.id && info.basic_info.id !== videoId)
    throw new Error('YouTube returned another recording');
  const access = classifyYouTubeAudioAccessError(info.playability_status);
  if (access) throw new Error(access);
  if (info.playability_status?.status !== 'OK')
    throw new Error('YouTube не разрешил воспроизведение клипа.');
  const metadata = { duration: info.basic_info.duration };
  let hls: Manifest | undefined;
  const manifestUrl = info.streaming_data?.hls_manifest_url;
  if (manifestUrl && isYouTubeStreamUrl(manifestUrl)) {
    const decoded = player ? await streamWait(player.decipher(manifestUrl)) : manifestUrl;
    if (!isYouTubeStreamUrl(decoded)) throw new Error('Некорректный адрес видео YouTube.');
    hls = { manifest: await streamWait(fetchManifest(decoded)), base: decoded };
  }
  const formats = [
    ...(info.streaming_data?.formats || []),
    ...(info.streaming_data?.adaptive_formats || []),
  ];
  for (const candidate of streamPlan(true, formats, hls)) {
    if ('url' in candidate) return { url: candidate.url, ...metadata };
    const url = await streamWait(formats[candidate.index].decipher(player));
    if (isYouTubeStreamUrl(url)) return { url, ...metadata };
  }
  throw new Error('YouTube не выдал поддерживаемый видеопоток для подключённой сессии.');
}
