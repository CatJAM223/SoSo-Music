import type { Track } from '../../../shared/types/index.ts';
import type { RecordingCatalog } from '../db/recordingCatalog.ts';
let catalog: RecordingCatalog | null = null;
let aliasChanged: (() => void) | undefined;
let linkAlias: ((original: Track, replacement: Track) => Promise<boolean>) | undefined;
export function configureRecordingCatalog(
  value: RecordingCatalog,
  changed: () => void,
  link: (original: Track, replacement: Track) => Promise<boolean>,
): void {
  catalog = value;
  aliasChanged = changed;
  linkAlias = link;
}
/** Called only after a provider actually resolved a replacement source. */
export async function recordResolvedAlias(original: Track, replacement: Track): Promise<void> {
  try {
    const changed = await linkAlias?.(original, replacement);
    if (changed) aliasChanged?.();
  } catch (error) {
    console.warn('[RecordingCatalog] Could not persist alias', error);
  }
}
export function identifyCatalogTracks<T extends Track>(tracks: T[], includeAliases = false): T[] {
  return catalog ? catalog.identify(tracks, includeAliases) : tracks;
}
