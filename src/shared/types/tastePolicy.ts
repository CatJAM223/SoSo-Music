export type TasteExclusionScope = 'track' | 'playlist';
export interface PlaybackOrigin {
  kind: 'playlist' | 'album' | 'artist' | 'library' | 'search' | 'wave' | 'manual';
  id?: string;
}
export interface TasteExclusion {
  scope: TasteExclusionScope;
  id: string;
  label: string;
}
export interface TasteRecording {
  title: string;
  artist: string;
  duration: number;
}
export interface TastePolicySnapshot {
  revision: number;
  exclusions: TasteExclusion[];
  excludedRecordings?: string[];
  excludedTracks?: TasteRecording[];
}
export interface TasteExclusionChange extends TasteExclusion {
  excluded: boolean;
  recording?: TasteRecording;
}
