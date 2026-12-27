export const CARD_GAP = 16;
export const MAX_CARD_WIDTH = 204;

export function cardColumns(
  containerWidth: number,
  kind: 'playlists' | 'albums' | 'artists',
): number {
  const target = kind === 'artists' ? 164 : 184;
  return Math.max(1, Math.round((containerWidth + CARD_GAP) / (target + CARD_GAP)));
}
export function cardRowHeight(
  containerWidth: number,
  columns: number,
  viewportWidth: number,
  kind: 'playlists' | 'albums' | 'artists',
): number {
  const cell = Math.min(MAX_CARD_WIDTH, (containerWidth + CARD_GAP) / columns - CARD_GAP);
  // The cover is square inside the padding. Below it allow a 12px gap and two text lines.
  return kind === 'artists'
    ? viewportWidth >= 640
      ? 206
      : 190
    : Math.max(170, Math.ceil(cell + 52));
}
export function cardWindow(
  count: number,
  columns: number,
  rowHeight: number,
  scroll: number,
  viewport: number,
  overscan = 2,
) {
  const rows = Math.ceil(Math.max(0, count) / Math.max(1, columns));
  const stride = Math.max(1, rowHeight) + CARD_GAP;
  const first = Math.max(0, Math.min(rows, Math.floor(Math.max(0, scroll) / stride) - overscan));
  const last = Math.max(
    first,
    Math.min(rows, Math.ceil((Math.max(0, scroll) + Math.max(0, viewport)) / stride) + overscan),
  );
  const height = Math.max(0, rows * stride - CARD_GAP);
  return {
    first,
    last,
    start: first * columns,
    end: Math.min(count, last * columns),
    top: Math.min(height, first * stride),
    bottom: Math.max(0, height - last * stride),
    height,
    stride,
  };
}
