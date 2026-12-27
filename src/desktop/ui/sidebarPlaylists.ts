import type { Playlist } from '../../shared/types';
import type { Locale } from '../../shared/i18n/locale';

export const sidebarSettingsKey = 'soso_sidebar_playlists_v1';

export type SidebarSettings = {
  pinned: string[];
  sort: 'default' | 'name' | 'count';
  descending: boolean;
  compact: boolean;
};

export function readSidebarSettings(): SidebarSettings {
  const defaults: SidebarSettings = {
    pinned: [],
    sort: 'default',
    descending: false,
    compact: false,
  };
  try {
    const saved = JSON.parse(localStorage.getItem(sidebarSettingsKey) ?? 'null');
    if (!saved) return defaults;
    return {
      pinned: Array.isArray(saved.pinned)
        ? Array.from(new Set<string>(saved.pinned.filter((id: unknown) => typeof id === 'string')))
        : [],
      sort: saved.sort === 'name' || saved.sort === 'count' ? saved.sort : 'default',
      descending: saved.descending === true,
      compact: saved.compact === true,
    };
  } catch {
    return defaults;
  }
}

export function reconcileSidebarPins(settings: SidebarSettings, playlists: Playlist[]) {
  if (!settings.pinned.length) return settings;
  const existing = new Set(playlists.map((item) => item.id));
  const pinned = settings.pinned.filter((id) => existing.has(id));
  return pinned.length === settings.pinned.length ? settings : { ...settings, pinned };
}

const normalize = (text: string) => text.normalize('NFC').toLowerCase().replace(/ё/g, 'е');

export function selectSidebarPlaylists(
  playlists: Playlist[],
  settings: SidebarSettings,
  query: string,
  locale: Locale,
) {
  const needle = normalize(query.trim());
  const pins = new Set(settings.pinned);
  const pinned: Playlist[] = [];
  const others: Playlist[] = [];
  for (const item of playlists) {
    if (needle && !normalize(item.name).includes(needle)) continue;
    (pins.has(item.id) ? pinned : others).push(item);
  }
  if (settings.sort !== 'default') {
    const collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' });
    const direction = settings.descending ? -1 : 1;
    const compare = (a: Playlist, b: Playlist) =>
      direction *
      (settings.sort === 'count'
        ? (a.track_count ?? 0) - (b.track_count ?? 0)
        : collator.compare(a.name, b.name));
    pinned.sort(compare);
    others.sort(compare);
  }
  return [...pinned, ...others];
}
