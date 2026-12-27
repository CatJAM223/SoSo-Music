import { rankWavePool } from '../../../shared/compute/wavePool.ts';
import { requireRustCompute } from '../../../shared/compute/rustCore.ts';
import { readSongMetadata, songMetadataMode } from '../../../shared/compute/songMetadata.ts';
import { matchesWaveSource } from '../../../shared/services/waveSource.ts';
import { isSoundCloudPreviewUrl } from '../../../shared/utils/soundcloudPlayback.ts';
import { resolveTrackCover } from '../../../shared/utils/formatters.ts';
import type { MusicSource, Track, WaveMood } from '../../../shared/types/index.ts';
import { recordingKey } from '../../../shared/types/musicDomain.ts';
import {
  mergeWaveProvenance,
  readWaveProvenance,
  type WaveMethod,
  type WaveProvenance,
} from '../../../shared/types/wavePolicy.ts';
import { waveExclusionKey } from '../../../shared/utils/waveHistoryLimits.ts';
import {
  createWaveSongIdentifier,
  getWaveArtistNamesBatch,
  isWaveNonMusic,
  readWaveArtistKeys,
  getWaveArtistNames,
  normalizeWaveArtist,
  type WaveSongIdentity,
} from '../../../shared/utils/waveIdentity.ts';
import {
  isWaveMoodMismatch,
  isWaveMixOrPodcast,
  isWaveGarbageRemix,
  matchesDislikedWaveTrack,
  type DislikedWaveTrack,
} from '../../../shared/utils/waveQueue.ts';

interface CandidateOptions {
  hiddenArtistKeys?: readonly string[];
  source?: MusicSource;
  mood: WaveMood;
  excluded: readonly (string | number)[];
  excludeTrack?: (track: Track) => boolean;
  disliked: readonly DislikedWaveTrack[];
  familiarArtists: string[];
  heard: readonly Track[];
  offered?: readonly Track[];
  oldestOffersFirst?: boolean;
}

function withFallbackArtwork(track: Track): Track {
  const album = track.album || { id: track.id, title: 'Single' };
  const cover = resolveTrackCover(track, '');
  if (!cover || album.cover_medium === cover) return track;
  return { ...track, album: { ...album, cover_medium: cover } };
}

/** Candidate validation is shared by likes, artist searches, radios and empty-profile fallback. */
export class WaveCandidatePool {
  private tracks = new Map<string, Track>();
  private uniqueSongs: { identity: WaveSongIdentity; paths: WaveProvenance[] }[] = [];
  private recordingGroups = new Map<string, number>();
  private trackGroups = new Map<string, number>();
  private excluded: Set<string>;
  private playedSongs: WaveSongIdentity[];
  private offeredSongs: WaveSongIdentity[];
  private offeredPositions: Map<string, number>;
  private identify: ReturnType<typeof createWaveSongIdentifier>;
  private options: CandidateOptions;

  constructor(options: CandidateOptions) {
    this.options = options;
    this.excluded = new Set(options.excluded.map(waveExclusionKey));
    this.identify = createWaveSongIdentifier(options.familiarArtists);
    this.playedSongs = this.identify.batch(options.heard);
    const offered = options.offered ?? [];
    this.offeredSongs = createWaveSongIdentifier([
      ...options.familiarArtists,
      ...getWaveArtistNamesBatch(offered).flat(),
    ]).batch(offered);
    this.offeredPositions = new Map(offered.map((track, index) => [recordingKey(track), index]));
  }

  get size(): number {
    return this.uniqueSongs.length;
  }

  count(predicate: (track: Track) => boolean): number {
    return new Set(
      [...this.tracks]
        .filter(([, track]) => predicate(track))
        .map(([id]) => this.trackGroups.get(id)),
    ).size;
  }

  values(): Track[] {
    return [...this.tracks.values()].map((track) => {
      const paths = this.uniqueSongs[this.trackGroups.get(String(track.id))!].paths;
      return paths.length ? { ...track, waveProvenance: paths } : track;
    });
  }

  add(track: Track, method?: WaveMethod, anchor?: string, identity?: WaveSongIdentity): boolean {
    return (
      this.apply(this.eligible([track]), 1, false, method, anchor, undefined, identity).inserted > 0
    );
  }

  addAll(tracks: readonly Track[]): void {
    const eligible = this.eligible(tracks);
    this.apply(eligible, eligible.length, false);
  }

  addRanked(
    tracks: readonly Track[],
    limit: number,
    expectedArtist?: string,
    method?: WaveMethod,
    priority?: (track: Track) => number,
  ): number {
    return this.apply(
      this.eligible(tracks, expectedArtist),
      limit,
      true,
      method,
      expectedArtist,
      priority,
    ).ranked;
  }

  private eligible(tracks: readonly Track[], expectedArtist?: string): Track[] {
    let rows = tracks.filter(
      (track) =>
        track?.id &&
        !track.playbackUnavailable &&
        matchesWaveSource(track, this.options.source) &&
        !isSoundCloudPreviewUrl(track.preview) &&
        !this.excluded.has(waveExclusionKey(track.id)) &&
        !isWaveMoodMismatch(track, this.options.mood) &&
        requireRustCompute().wave_duration_allowed(Number(track.duration) || 0) &&
        !isWaveMixOrPodcast(track) &&
        !isWaveGarbageRemix(track) &&
        !isWaveNonMusic(track),
    );
    const hidden = this.options.hiddenArtistKeys ?? [];
    if (hidden.length) {
      const keys = new Set(hidden);
      const credits = readWaveArtistKeys(rows, hidden);
      rows = rows.filter((_, index) => !credits[index].some((key) => keys.has(key)));
    }
    if (expectedArtist) {
      const keys = new Set(getWaveArtistNames(expectedArtist).map(normalizeWaveArtist));
      const credits = readWaveArtistKeys(rows, [expectedArtist]);
      rows = rows.filter((_, index) => credits[index].some((key) => keys.has(key)));
    }
    rows = rows.filter(
      (track) =>
        !this.options.excludeTrack?.(track) &&
        !this.options.disliked.some((disliked) => matchesDislikedWaveTrack(track, disliked)),
    );
    const prints = readSongMetadata(songMetadataMode.print, rows);
    return rows.filter((_, index) => prints[index].tokens.length);
  }

  private apply(
    tracks: readonly Track[],
    limit: number,
    ranked: boolean,
    method?: WaveMethod,
    anchor?: string,
    priority?: (track: Track) => number,
    identity?: WaveSongIdentity,
  ) {
    if (!tracks.length) return { ranked: 0, inserted: 0 };
    const songs = identity ? [identity] : this.identify.batch(tracks);
    const rows = tracks.map((track, index) => ({
      song: songs[index],
      id: String(track.id),
      recording: track.recordingId || '',
      group: this.trackGroups.get(String(track.id)),
      recordingGroup: this.recordingGroups.get(track.recordingId || ''),
      source: track.source ?? '',
      exactOffer: ranked ? this.offeredPositions.get(recordingKey(track)) : undefined,
      score: priority?.(track) ?? 0,
    }));
    const result = rankWavePool(
      rows,
      this.uniqueSongs.map(({ identity }) => identity),
      this.playedSongs,
      ranked ? this.offeredSongs : [],
      limit,
      ranked && !!this.options.oldestOffersFirst,
      !!priority,
    );
    let inserted = 0;
    for (const update of result.updates) {
      const track = tracks[update.row];
      const { id, recording, song } = rows[update.row];
      if (update.group === this.uniqueSongs.length)
        this.uniqueSongs.push({ identity: song, paths: [] });
      const path =
        method &&
        readWaveProvenance({ method, provider: track.source, anchor: anchor?.slice(0, 128) });
      if (path) {
        const group = this.uniqueSongs[update.group];
        group.paths = mergeWaveProvenance(group.paths, [path]);
      }
      if (update.insert) {
        if (recording) this.recordingGroups.set(recording, update.group);
        this.trackGroups.set(id, update.group);
        this.tracks.set(id, withFallbackArtwork(track));
        inserted++;
      }
    }
    return { ranked: result.ranked, inserted };
  }
}
