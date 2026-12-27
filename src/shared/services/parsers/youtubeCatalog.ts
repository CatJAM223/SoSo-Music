type CatalogRow = Record<string, unknown>;
function isRow(value: unknown): value is CatalogRow {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Read catalog shelves and their own continuation, excluding menus and recommendations. */
export function readYouTubeCatalogPage(response: unknown) {
  const items: CatalogRow[] = [];
  let continuation: string | undefined;
  const rendererKeys = new Set([
    'musicShelfRenderer',
    'musicPlaylistShelfRenderer',
    'musicCarouselShelfRenderer',
    'gridRenderer',
    'musicShelfContinuation',
    'musicPlaylistShelfContinuation',
    'musicCarouselShelfContinuation',
    'gridContinuation',
  ]);
  const tokenFrom = (value: unknown) => {
    if (continuation || !isRow(value)) return;
    const { nextContinuationData, reloadContinuationData, continuationItemRenderer } = value;
    const endpoint = isRow(continuationItemRenderer)
      ? continuationItemRenderer.continuationEndpoint
      : undefined;
    const command = isRow(endpoint) ? endpoint.continuationCommand : undefined;
    const token =
      (isRow(nextContinuationData) && nextContinuationData.continuation) ||
      (isRow(reloadContinuationData) && reloadContinuationData.continuation) ||
      (isRow(command) && command.token);
    if (typeof token === 'string' && token) continuation = token;
  };
  function collect(rows: unknown) {
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      if (!isRow(row)) continue;
      if (!row.continuationItemRenderer) items.push(row);
      tokenFrom(row);
    }
  }
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      if (rendererKeys.has(key)) {
        if (!isRow(child)) continue;
        collect(child.contents || child.items);
        if (Array.isArray(child.continuations)) child.continuations.forEach(tokenFrom);
      } else if (
        key === 'appendContinuationItemsAction' ||
        key === 'reloadContinuationItemsCommand'
      ) {
        if (isRow(child)) collect(child.continuationItems);
      } else if (key !== 'header' && key !== 'menu') visit(child);
    }
  };
  visit(response);
  return { items, continuation };
}
