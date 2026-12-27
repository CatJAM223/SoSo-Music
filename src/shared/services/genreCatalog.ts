import type { MusicSource, Track } from '../types/index.ts';
import { getGenreSearchConfig, trackHasGenreTag } from '../utils/genreSearch.ts';
import { isDiscoverySong, cleanDiscoveryTracks } from '../utils/discoveryTracks.ts';
import { rankCatalog, type CatalogTaste } from '../utils/catalogRanking.ts';
import { mapConcurrentSettled } from '../utils/concurrentTasks.ts';
import { normalizeWaveArtist } from '../utils/waveIdentity.ts';

type Providers = {
  soundcloud: (id: number | string) => Promise<{ data: Track[] }>;
  youtube: (query: string) => Promise<{ data: Track[] }>;
};

export async function loadGenreCatalog(
  genreId: number | string,
  source: MusicSource,
  providers: Providers,
  taste: CatalogTaste = {},
): Promise<{ data: Track[] }> {
  const config = getGenreSearchConfig(genreId);
  if (!config || !['youtube', 'soundcloud', 'all'].includes(source)) return { data: [] };
  const matches = (track: Track) => trackHasGenreTag(track, genreId);
  const seeds = (taste.seeds ?? []).filter(matches);
  const sc =
    source === 'youtube'
      ? Promise.resolve([])
      : providers
          .soundcloud(genreId)
          .then((r) =>
            r.data.filter((t) => t.source === 'soundcloud' && matches(t) && isDiscoverySong(t)),
          )
          .catch(() => []);

  // Query the catalog taxonomy first. Never send titles from the personal library.
  const terms = [...new Set([...config.queries, ...config.tags])].slice(0, 3);
  async function youtube() {
    const search = async (query: string) =>
      (await providers.youtube(query)).data.filter(
        (t) => t.source === 'youtube' && isDiscoverySong(t),
      );
    const base = await mapConcurrentSettled(terms, search, 3);
    const hits = base.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
    // YouTube often omits genres. Independent query variants can corroborate an artist.
    const evidence = new Map<string, number>();
    for (const reply of base) {
      if (reply.status !== 'fulfilled') continue;
      const keys = new Set(
        reply.value
          .filter((t) => matches(t) || (!t.genre && !t.tags?.length))
          .map((t) => normalizeWaveArtist(t.artist.name)),
      );
      for (const key of keys) evidence.set(key, (evidence.get(key) ?? 0) + 1);
    }
    const unclassified = (t: Track) => !t.genre && !t.tags?.length;
    const accepted = hits.filter(
      (t) =>
        matches(t) ||
        (unclassified(t) &&
          !terms.some((term) => t.title.toLowerCase().trim() === term.toLowerCase())),
    );
    // Expand from artists returned by this genre search. Prefer personal matches,
    // and keep requests bounded even when the provider returns many results.
    const supported = new Set(seeds.map((t) => normalizeWaveArtist(t.artist.name)));
    const artists = new Map<string, string>();
    for (const t of rankCatalog(accepted, taste, 8, 1)) {
      const key = normalizeWaveArtist(t.artist.name);
      if (key && (matches(t) || supported.has(key) || (evidence.get(key) ?? 0) > 1))
        artists.set(key, t.artist.name);
    }
    const extra = await mapConcurrentSettled(
      [...artists].slice(0, 8 - terms.length),
      async ([key, name]) => {
        const items = await search(name + ' ' + terms[0]);
        return items
          .filter(
            (t) => normalizeWaveArtist(t.artist.name) === key && (matches(t) || unclassified(t)),
          )
          .slice(0, 5);
      },
      3,
    );
    return [...accepted, ...extra.flatMap((r) => (r.status === 'fulfilled' ? r.value : []))];
  }
  const [a, b] = await Promise.all([sc, source === 'soundcloud' ? [] : youtube()]);
  const pool: Track[] = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (b[i]) pool.push(b[i]);
    if (a[i]) pool.push(a[i]);
  }
  const eligible = pool.filter((t) => !taste.disliked?.has(String(t.id)));
  const unique = cleanDiscoveryTracks(eligible);
  return { data: rankCatalog(unique, taste, 50, 6) };
}
