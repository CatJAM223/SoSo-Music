import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  NativeDatabase,
  encodeParams,
  type Binding,
  type WireParams,
} from '../../../src/desktop/main/db/nativeLibrary.ts';
import type { BindParams } from '../../../src/desktop/main/db/libraryDatabase.ts';

interface FixtureBinding extends Binding {
  readonly recovered: boolean;
  run(sql: string, params?: WireParams): void;
  migrate(): void;
  backup(): void;
  query(command: string, args: unknown[]): any;
  mutate(command: string, args: unknown[]): { value: any; changed: boolean; tasteChanged: boolean };
}
const runtime = path.resolve(
  process.env.SOSO_TEST_NATIVE_RUNTIME ||
    fileURLToPath(new URL('../../../native/library-db/target/test-runtime', import.meta.url)),
);
export function loadNativeLibrary(resources = runtime, readOnly = false) {
  const requireNative = createRequire(path.join(resources, 'services.cjs'));
  const { NativeLibrary } = requireNative('./library-db.node') as {
    NativeLibrary: new (file: string, readOnly: boolean) => FixtureBinding;
  };
  return {
    open(file = ':memory:') {
      const binding = new NativeLibrary(file, readOnly);
      return Object.assign(new NativeDatabase(binding), {
        recovered: binding.recovered,
        run: (sql: string, params?: BindParams) => binding.run(sql, encodeParams(params)),
        migrate: () => binding.migrate(),
        backup: () => binding.backup(),
        query: (command: string, ...args: unknown[]) => binding.query(command, args),
        mutate: (command: string, ...args: unknown[]) => binding.mutate(command, args),
      });
    },
  };
}
export type FixtureDatabase = ReturnType<ReturnType<typeof loadNativeLibrary>['open']>;
export function openFixture() {
  return loadNativeLibrary().open();
}

// Reopen a physical SQLite image through the real migration and validation code.
export function reopenFixture(database: FixtureDatabase) {
  const directory = mkdtempSync(path.join(tmpdir(), 'soso-reopen-'));
  const file = path.join(directory, 'library.sqlite');
  try {
    database.run('VACUUM INTO ?', [file]);
    const copy = loadNativeLibrary().open(file);
    const close = copy.close.bind(copy);
    copy.close = () => {
      close();
      rmSync(directory, { recursive: true, force: true });
    };
    return copy;
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
