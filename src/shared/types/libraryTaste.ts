export interface LibraryTasteGenre {
  name: string;
  tracks: number;
  share: number;
}

export interface LibraryTasteSummary {
  totalTracks: number;
  known: number;
  matched: number;
  updatedAt: number | null;
  autoAnalyze: boolean;
  genres: LibraryTasteGenre[];
}

export interface LibraryTasteReport {
  apiKeyConfigured?: boolean;
  autoAnalyze: boolean;
  running: boolean;
  totalTracks: number;
  processedTracks: number;
  matchedTracks: number;
  missingTracks: number;
  failedTracks: number;
  updatedAt: number | null;
  genres: LibraryTasteGenre[];
  error?: string;
}
