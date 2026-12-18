import type { LibraryTasteSummary } from '../../../shared/types/libraryTaste.ts';
import type { FollowedArtist, LikedTrack } from '../../../shared/types/index.ts';
import type { TastePolicySnapshot } from '../../../shared/types/tastePolicy.ts';
import type { LibraryTasteTrack } from '../../../shared/utils/libraryTaste.ts';

export type SqlValue = string | number | null | Uint8Array;
export type BindParams = SqlValue[] | Record<string, SqlValue>;
export type QueryExecResult = { columns: string[]; values: SqlValue[][] };
export interface LibraryCursor {
  bind(params?: BindParams): boolean;
  step(): boolean;
  get(params?: BindParams): SqlValue[];
  getAsObject(params?: BindParams): Record<string, SqlValue>;
  free(): boolean;
}

export interface NativeLibraryReads {
  'tastePolicy:get': TastePolicySnapshot;
  'db:getLikedTracks': LikedTrack[];
  'db:getDislikedTrackIds': string[];
  'db:getFollowedArtists': FollowedArtist[];
}

export interface LibraryDatabase {
  exec(sql: string, params?: BindParams): QueryExecResult[];
  prepare(sql: string, params?: BindParams): LibraryCursor;
  readLocal?<K extends keyof NativeLibraryReads>(command: K): NativeLibraryReads[K];
  close(): void;
}

export interface TasteDatabase extends LibraryDatabase {
  libraryTasteSummary(): LibraryTasteSummary;
  libraryTasteCandidates(): LibraryTasteTrack[];
}

export type NativeLibraryReader = Required<TasteDatabase>;
