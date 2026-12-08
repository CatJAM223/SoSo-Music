import { createRequire } from 'node:module';
import path from 'node:path';
import type { BindParams, QueryExecResult, SqlValue } from 'sql.js';
import type { LibraryCursor, LibraryDatabase, LibraryDriver } from './libraryDatabase.ts';

type WireValue = string | number | null | number[] | { infinity: 1 | -1 };
type WireParams = WireValue[] | Record<string, WireValue> | null;
type WireResult = { columns: string[]; values: WireValue[][] };

interface Binding {
  readonly recovered: boolean;
  run(sql: string, params?: WireParams): void;
  exec(sql: string, params?: WireParams, single?: boolean): WireResult[];
  changes(): number;
  backup(): void;
  close(): void;
}

function encode(value: SqlValue): WireValue {
  if (value instanceof Uint8Array) return Array.from(value);
  if (value === Infinity) return { infinity: 1 };
  if (value === -Infinity) return { infinity: -1 };
  return Number.isNaN(value) ? null : value;
}

function encodeParams(params?: BindParams): WireParams {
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

class NativeDatabase implements LibraryDatabase {
  private readonly binding: Binding;

  constructor(binding: Binding) {
    this.binding = binding;
  }

  run(sql: string, params?: BindParams): void {
    this.binding.run(sql, encodeParams(params));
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

  getRowsModified(): number {
    return this.binding.changes();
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

export function loadNativeLibrary(resources: string): LibraryDriver {
  const requireNative = createRequire(path.join(resources, 'services.cjs'));
  const { NativeLibrary } = requireNative('./library-db.node') as {
    NativeLibrary: new (file: string) => Binding;
  };
  return {
    open(file) {
      const binding = new NativeLibrary(file);
      return {
        database: new NativeDatabase(binding),
        recovered: binding.recovered,
        backup: () => binding.backup(),
      };
    },
  };
}
