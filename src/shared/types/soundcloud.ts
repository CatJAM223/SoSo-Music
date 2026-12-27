// Only fields read by the catalog, playlist hydration and stream resolver.
export interface SoundCloudUser {
  id: string | number;
  username: string;
  permalink?: string;
  verified?: boolean;
  badges?: { verified?: boolean };
  avatar_url?: string;
  track_count?: number;
  playlist_count?: number;
  followers_count?: number;
}

export interface SoundCloudTranscoding {
  url: string;
  preset?: string;
  format?: { protocol?: string };
}

export interface SoundCloudTrack {
  id: string | number;
  title?: string;
  kind?: string;
  user?: SoundCloudUser;
  user_id?: number | string;
  artwork_url?: string;
  duration?: number;
  full_duration?: number;
  media?: { transcodings?: SoundCloudTranscoding[] };
}

export interface SoundCloudPlaylist extends SoundCloudTrack {
  tracks?: SoundCloudTrack[];
  permalink?: string;
  is_album?: boolean;
  set_type?: string;
  track_count?: number;
  release_date?: string;
  created_at?: string;
}

export interface SoundCloudPage<T> {
  collection: T[];
  total_results?: number;
  next_href?: string;
}
