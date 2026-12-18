import { t } from '../i18n/locale.ts';
import type { Playlist } from '../types/index.ts';

export const DISLIKED_PLAYLIST_ID = 'system:disliked';

export function dislikedPlaylist(): Playlist {
  return { id: DISLIKED_PLAYLIST_ID, name: t('Не нравится') };
}

export const TASTE_EXCLUSIONS_PLAYLIST_ID = 'system:taste-exclusions';
export function tasteExclusionsPlaylist(): Playlist {
  return { id: TASTE_EXCLUSIONS_PLAYLIST_ID, name: t('Не учитывать во вкусе') };
}
export function isSystemPlaylist(id: string) {
  return (
    id === 'system:recent' ||
    id === 'system:duplicates' ||
    id === 'system:smart' ||
    id === DISLIKED_PLAYLIST_ID ||
    id === TASTE_EXCLUSIONS_PLAYLIST_ID
  );
}

export function dynamicPlaylists(): Playlist[] {
  return [
    {
      id: 'system:recent',
      name: t('Недавно добавленные'),
      description: t('Последние 100 треков из избранного'),
    },
    {
      id: 'system:smart',
      name: t('Умный плейлист'),
      description: t('Выбери жанр, настроение или частоту прослушивания'),
    },
    {
      id: 'system:duplicates',
      name: t('Возможные дубликаты'),
      description: t(
        'Совпадения из YouTube и SoundCloud в избранном. Ничего не удаляется автоматически.',
      ),
    },
  ];
}
