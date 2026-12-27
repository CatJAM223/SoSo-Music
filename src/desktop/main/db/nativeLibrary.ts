import { createRequire } from 'node:module';
import path from 'node:path';
import type { BindParams, QueryExecResult, SqlValue } from './libraryDatabase.ts';
import type { LibraryCursor, NativeLibraryReader, NativeLibraryReads } from './libraryDatabase.ts';
import type { LibraryTasteSummary } from '../../../shared/types/libraryTaste.ts';
import type { LibraryTasteTrack } from '../../../shared/utils/libraryTaste.ts';

type WireValue = string | number | null | number[] | { infinity: 1 | -1 };
export type WireParams = WireValue[] | Record<string, WireValue> | null;
type WireResult = { columns: string[]; values: WireValue[][] };

export interface Binding {
  exec(sql: string, params?: WireParams, single?: boolean): WireResult[];
  readLocal<K extends keyof NativeLibraryReads>(command: K): NativeLibraryReads[K];
  libraryTasteSummary(): LibraryTasteSummary;
  libraryTasteCandidates(): LibraryTasteTrack[];
  close(): void;
}

function encode(value: SqlValue): WireValue {
  if (value instanceof Uint8Array) return Array.from(value);
  if (value === Infinity) return { infinity: 1 };
  if (value === -Infinity) return { infinity: -1 };
  return Number.isNaN(value) ? null : value;
}

export function encodeParams(params?: BindParams): WireParams {
  if (!params) return null;
  if (Array.isArray(params)) return params.map(encode);
  return Object.fromEntries(Object.entries(params).map(([key, value]) => [key, encode(value)]));
}

function decode(value: WireValue): SqlValue {
  if (Array.isArray(value)) return Uint8Array.from(value);
  if (value && typeof value === 'object') return value.infinity * Infinity;
  return value;
}

function unpack(results: WireResult[]): QueryExecResult[] {
  return results.map(({ columns, values }) => ({
    columns,
    values: values.map((row) => row.map(decode)),
  }));
}

export class NativeDatabase implements NativeLibraryReader {
  private readonly binding: Binding;

  constructor(binding: Binding) {
    this.binding = binding;
  }

  exec(sql: string, params?: BindParams): QueryExecResult[] {
    return unpack(this.binding.exec(sql, encodeParams(params)));
  }

  prepare(sql: string, params?: BindParams): LibraryCursor {
    return new NativeCursor(
      (values) => unpack(this.binding.exec(sql, encodeParams(values), true))[0],
      params,
    );
  }

  libraryTasteSummary(): LibraryTasteSummary {
    return this.binding.libraryTasteSummary();
  }

  libraryTasteCandidates(): LibraryTasteTrack[] {
    return this.binding.libraryTasteCandidates();
  }

  readLocal<K extends keyof NativeLibraryReads>(command: K): NativeLibraryReads[K] {
    return this.binding.readLocal(command);
  }

  close(): void {
    this.binding.close();
  }
}

class NativeCursor implements LibraryCursor {
  private readonly query: (params?: BindParams) => QueryExecResult | undefined;
  private params?: BindParams;
  private result?: QueryExecResult;
  private index = -1;

  constructor(query: (params?: BindParams) => QueryExecResult | undefined, params?: BindParams) {
    this.query = query;
    this.params = params;
  }

  bind(params?: BindParams): boolean {
    this.free();
    this.params = params;
    return true;
  }

  step(): boolean {
    if (this.index === -1) this.result = this.query(this.params);
    this.index++;
    return this.index < (this.result?.values.length ?? 0);
  }

  get(params?: BindParams): SqlValue[] {
    if (params !== undefined) {
      this.bind(params);
      this.step();
    }
    return this.result?.values[this.index] ?? [];
  }

  getAsObject(params?: BindParams): Record<string, SqlValue> {
    const values = this.get(params);
    return Object.fromEntries(
      (this.result?.columns ?? []).map((column, i) => [column, values[i] ?? null]),
    );
  }

  free(): boolean {
    this.result = undefined;
    this.params = undefined;
    this.index = -1;
    return true;
  }
}

export function openLibraryReader(resources: string, file: string): NativeDatabase {
  const requireNative = createRequire(path.join(resources, 'services.cjs'));
  const { NativeLibrary } = requireNative('./library-db.node') as {
    NativeLibrary: new (file: string, readOnly: true) => Binding;
  };
  return new NativeDatabase(new NativeLibrary(file, true));
}
