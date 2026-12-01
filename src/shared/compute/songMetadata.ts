import { MAX_COMPUTE_INPUT, runRustCompute } from './rustCore.ts';

export const songMetadataMode = {
  artistKey: 0,
  title: 1,
  print: 2,
  identity: 3,
  artistKeys: 4,
  waveArtists: 5,
  splitArtists: 6,
  artistNames: 7,
  dailyArtistKeys: 8,
} as const;

type MetadataMode = (typeof songMetadataMode)[keyof typeof songMetadataMode];
type MetadataRow = { artist?: string | { name?: string }; title?: string };
type Metadata = { names: string[]; tokens: string[]; variants: string[] };

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function writeText(view: DataView, bytes: Uint8Array, offset: number, field: Uint8Array) {
  view.setUint32(offset, field.length, true);
  bytes.set(field, offset + 4);
  return offset + 4 + field.length;
}

export function createSongMetadataReader(knownArtists: readonly string[] = []) {
  const known = [...new Set(knownArtists)].map((name) => encoder.encode(name));
  const knownSize = known.reduce((size, name) => size + 4 + name.length, 0);
  if (knownSize + 12 > MAX_COMPUTE_INPUT || known.length > 65536)
    throw Error('Song metadata catalog exceeds limits');
  const catalog = new Uint8Array(knownSize);
  const view = new DataView(catalog.buffer);
  let offset = 0;
  for (const name of known) offset = writeText(view, catalog, offset, name);

  return (mode: MetadataMode, rows: readonly MetadataRow[]): Metadata[] => {
    const metadata: Metadata[] = [];
    let size = 12 + knownSize;
    let fields: Uint8Array[] = [];

    function flush() {
      const request = new Uint8Array(size);
      const input = new DataView(request.buffer);
      const count = fields.length / 2;
      input.setUint32(0, mode, true);
      input.setUint32(4, known.length, true);
      request.set(catalog, 8);
      input.setUint32(8 + knownSize, count, true);
      let offset = 12 + knownSize;
      for (const field of fields) offset = writeText(input, request, offset, field);

      const result = runRustCompute('song_metadata', request);
      const output = new DataView(result.buffer, result.byteOffset, result.byteLength);
      offset = 0;
      const readWord = () => {
        if (offset + 4 > result.length) throw Error('Invalid Rust metadata length');
        const word = output.getUint32(offset, true);
        offset += 4;
        return word;
      };
      const readList = () => {
        const count = readWord();
        if (count > (result.length - offset) / 4) throw Error('Invalid Rust metadata count');
        return Array.from({ length: count }, () => {
          const length = readWord();
          const end = offset + length;
          if (end > result.length) throw Error('Invalid Rust metadata text');
          const value = decoder.decode(result.subarray(offset, end));
          offset = end;
          return value;
        });
      };
      for (let index = 0; index < count; index++)
        metadata.push({ names: readList(), tokens: readList(), variants: readList() });
      if (offset !== result.length) throw Error('Invalid Rust metadata length');
      fields = [];
      size = 12 + knownSize;
    }

    for (const row of rows) {
      const artist = encoder.encode(
        typeof row.artist === 'string' ? row.artist : row.artist?.name || '',
      );
      const title = encoder.encode(row.title || '');
      const rowSize = artist.length + title.length + 8;
      if (fields.length && (fields.length === 8192 || size + rowSize > MAX_COMPUTE_INPUT)) flush();
      if (size + rowSize > MAX_COMPUTE_INPUT) throw Error('Song metadata row exceeds limits');
      fields.push(artist, title);
      size += rowSize;
    }
    if (fields.length) flush();
    return metadata;
  };
}

export const readSongMetadata = createSongMetadataReader();
