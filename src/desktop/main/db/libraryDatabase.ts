import type { BindParams, QueryExecResult, Statement } from 'sql.js';

export type LibraryCursor = Pick<Statement, 'bind' | 'step' | 'get' | 'getAsObject' | 'free'>;

export interface LibraryDatabase {
  run(sql: string, params?: BindParams): void;
  exec(sql: string, params?: BindParams): QueryExecResult[];
  prepare(sql: string, params?: BindParams): LibraryCursor;
  getRowsModified(): number;
  close(): void;
  // SQL.js registers its functions and exports its snapshot through the legacy host.
  create_function?(name: string, fn: (...args: any[]) => any): void;
  export?(): Uint8Array;
}

export interface LibraryDriver {
  open(file: string): { database: LibraryDatabase; recovered: boolean; backup: () => void };
}
