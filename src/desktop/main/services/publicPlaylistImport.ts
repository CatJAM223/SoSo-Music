import { desktopFetch } from './desktopFetch.ts';
import {
  decodePlaylistResponse,
  readExternalPlaylist,
  type PlaylistTransport,
} from '../../../shared/services/externalPlaylist.ts';
import { isVkImportUrl } from './vkImportPolicy.ts';

export const playlistRequestHeaders = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
};
const request: PlaylistTransport = async (url, options) => {
  const response = await desktopFetch(url, {
    method: options?.body ? 'POST' : 'GET',
    headers: {
      ...playlistRequestHeaders,
      ...(options?.body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      ...options?.headers,
    },
    body: options?.body,
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return decodePlaylistResponse(
    await response.arrayBuffer(),
    response.headers.get('content-type') || '',
    isVkImportUrl(url),
  );
};

export const readPublicPlaylist = (url: string) => readExternalPlaylist(url, request);
