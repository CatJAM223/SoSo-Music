import { runJsonCompute } from '../compute/jsonCompute.ts';

/** Detect subscription previews independently of artist or genre. */
export function isSoundCloudPreviewUrl(value: unknown): boolean {
  if (typeof value !== 'string' || !value) return false;
  return runJsonCompute('provider_policy', { op: 'soundcloud_preview_url', value });
}

export function isSoundCloudRestrictedTrack(value: unknown): boolean {
  if (!value) return false;
  return runJsonCompute('provider_policy', { op: 'soundcloud_restricted_track', value });
}

export function isFullSoundCloudTranscoding(value: unknown, fullDuration = 0): boolean {
  return runJsonCompute('provider_policy', { op: 'soundcloud_full_format', value, fullDuration });
}
