import { readYouTubeCatalogPage } from '../../../shared/services/parsers/youtubeCatalog.ts';

export interface YouTubeCatalogClient {
  context: { client: { clientName: string; clientVersion: string; hl: string; gl: string } };
  params: Readonly<Record<'ARTISTS' | 'ALBUMS' | 'SONGS' | 'VIDEOS', string>>;
  postInnertube(path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<any>;
  rememberDuration(videoId: string, seconds: number): void;
}
export async function catalogItems(
  client: YouTubeCatalogClient,
  body: Record<string, unknown>,
  initial?: unknown,
): Promise<any[]> {
  const items: any[] = [],
    seen = new Set<string>();
  let request: Record<string, unknown> = { context: client.context, ...body };
  for (let page = 0; page < 100 && items.length < 10000; page++) {
    const response =
      page === 0 && initial ? initial : await client.postInnertube('/youtubei/v1/browse', request);
    if (!response) break;
    const parsed = readYouTubeCatalogPage(response);
    items.push(...parsed.items);
    if (!parsed.continuation || seen.has(parsed.continuation)) break;
    seen.add(parsed.continuation);
    request = { context: client.context, continuation: parsed.continuation };
  }
  return items;
}
