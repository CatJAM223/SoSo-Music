import { detectTrackSource } from '../utils/formatters.ts';

export type Provider = 'youtube' | 'soundcloud' | 'deezer';
export interface ProviderTrackRef {
  provider: Provider;
  providerId: string;
}
export type CatalogTrack = { id: string | number; source?: Provider; recordingId?: string };
export function providerTrackRef(track: CatalogTrack): ProviderTrackRef {
  const provider = detectTrackSource(track);
  const providerId = String(track.id).replace(
    provider === 'youtube' ? /^yt_/ : provider === 'soundcloud' ? /^sc_/ : /^dz_/,
    '',
  );
  return { provider, providerId };
}
/** No title hash: unmatched provider uploads stay distinct until a verified alias is stored. */
export function recordingKey(track: CatalogTrack): string {
  return track.recordingId || providerRecordingKey(providerTrackRef(track));
}
export function providerRecordingKey(ref: ProviderTrackRef): string {
  return 'rec:' + ref.provider + ':' + encodeURIComponent(ref.providerId);
}
