import type { PlaylistReadResult } from '../types/playlistImport.ts';
export type PlaylistLink =
  | { source: 'yandex'; url: string; uuid?: string; owner?: string; kind?: string }
  | { source: 'vk'; url: string; owner: string; kind: string; hash: string };

class PlaylistImportError extends Error {
  code: Extract<PlaylistReadResult, { success: false }>['code'];
  constructor(code: PlaylistImportError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

/** Validate links at both the renderer and network boundary. Never fetch an arbitrary URL. */
export function parsePlaylistLink(input: string): PlaylistLink {
  const invalid = () =>
    new PlaylistImportError(
      'invalid_url',
      'Вставьте полную ссылку на публичный плейлист Яндекс Музыки или VK.',
    );
  if (typeof input !== 'string' || input.length > 2048) throw invalid();
  let link: URL;
  try {
    link = new URL(input.trim());
  } catch {
    throw invalid();
  }
  if (!['https:', 'http:'].includes(link.protocol) || link.username || link.password || link.port)
    throw invalid();
  if (/^music\.yandex\.(ru|com|kz|by)$/.test(link.hostname)) {
    const uuid = link.pathname.match(
      /^\/playlists\/((?:[a-z]{2}\.)?[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})(?:\/)?$/i,
    )?.[1];
    if (uuid) return { source: 'yandex', uuid, url: `https://music.yandex.ru/playlists/${uuid}` };
    const old = link.pathname.match(/^\/users\/([^/]+)\/playlists\/(\d+)\/?$/);
    if (old) {
      let owner: string;
      try {
        owner = decodeURIComponent(old[1]);
      } catch {
        throw invalid();
      }
      if (!/^[\w.@-]{1,150}$/.test(owner)) throw invalid();
      return {
        source: 'yandex',
        owner,
        kind: old[2],
        url: `https://music.yandex.ru/users/${encodeURIComponent(owner)}/playlists/${old[2]}`,
      };
    }
  }
  if (/^(?:(?:m|www)\.)?vk\.(ru|com)$/.test(link.hostname)) {
    const target =
      link.pathname +
      ' ' +
      (link.searchParams.get('act') || '') +
      ' ' +
      (link.searchParams.get('z') || '');
    const match = target.match(
      /(?:audio_playlist|\/music\/playlist\/)(-?\d+)_(\d+)(?:_([a-zA-Z0-9]+))?/,
    );
    if (match) {
      const hash = match[3] || link.searchParams.get('access_hash') || '';
      if (hash && !/^[a-zA-Z0-9]{1,128}$/.test(hash)) throw invalid();
      return {
        source: 'vk',
        owner: match[1],
        kind: match[2],
        hash,
        url: `https://vk.ru/audio_playlist${match[1]}_${match[2]}${hash ? `_${hash}` : ''}`,
      };
    }
  }
  throw invalid();
}
