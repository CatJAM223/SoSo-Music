/// <reference lib="es2021.weakref" />

import { runRustCompute } from './rustCore.ts';

type ModelOperation = 'wave_learning' | 'wave_preferences' | 'wave_scheduler' | 'wave_memory';
type JsonOperation =
  | ModelOperation
  | 'library_policy'
  | 'provider_policy'
  | 'loudness_profile'
  | 'queue_policy'
  | 'wave_refresh';
const encode = new TextEncoder();
const decode = new TextDecoder('utf-8', { fatal: true });

export function runJsonCompute<T>(operation: JsonOperation, request: object): T {
  return JSON.parse(
    decode.decode(
      runRustCompute(
        operation,
        encode.encode(
          operation === 'queue_policy'
            ? JSON.stringify(request)
            : JSON.stringify(request, (_key, value: unknown) =>
                typeof value === 'string' ? value.replace(/[\uD800-\uDFFF]/gu, '\uFFFD') : value,
              ),
        ),
      ),
    ),
  );
}

const release = new FinalizationRegistry<{ operation: ModelOperation; handle: number }>(
  ({ operation, handle }) => runJsonCompute(operation, { op: 'close', handle }),
);

/** Callbacks retain their model even if the object that originally exposed them is released. */
export function openWaveModel(operation: ModelOperation, request: object) {
  const owner = { handle: runJsonCompute<number>(operation, { ...request, op: 'open' }) };
  release.register(owner, { operation, handle: owner.handle });
  return <T>(op: string, args: object = {}): T =>
    runJsonCompute<T>(operation, { ...args, op, handle: owner.handle });
}
