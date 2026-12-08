import { runJsonCompute } from './jsonCompute.ts';

export function runQueuePolicy<T>(request: object): T {
  return runJsonCompute<T>('queue_policy', request);
}

// Persisted JavaScript IDs can contain lone UTF-16 surrogates. Escape these
// without merging them with real replacement characters in the Rust packet.
export function encodeQueueId(value: string): string {
  return /[\uD800-\uDFFF]/u.test(value) || value.startsWith('\0')
    ? '\0' + JSON.stringify(value)
    : value;
}

export function decodeQueueId(value: string): string {
  return value.startsWith('\0') ? JSON.parse(value.slice(1)) : value;
}
