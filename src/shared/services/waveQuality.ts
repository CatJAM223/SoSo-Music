import type { MusicSource, Track, WaveMood } from '../types/index.ts';
import {
  WAVE_METHODS,
  mergeWaveProvenance,
  readWaveProvenance,
  type WaveMethod,
  type WaveProvenance,
} from '../types/wavePolicy.ts';
import { recordingKey } from '../types/musicDomain.ts';
import { getWaveArtistKeys, normalizeWaveArtist } from '../utils/waveIdentity.ts';
import { getWavePlaybackFeedback, type WavePlaybackReason } from '../utils/waveFeedback.ts';
import { PlaybackLogger } from './playbackLogger.ts';
import { personalWave } from './wavePersonal.ts';

export interface WaveRecommendation {
  id: string;
  ranker:
    | 'rust-sequence-v1'
    | 'rust-sequence-v2'
    | 'rust-sequence-v3'
    | 'rust-sequence-v4'
    | 'rust-sequence-v5';
  mood: WaveMood;
  rank: number;
  familiar: boolean;
  provenance?: WaveProvenance[];
  familiarity?: Track['waveFamiliarity'];
  selectedSource?: MusicSource;
  tasteRevision?: number;
  surface?: 'daily';
}
export function readWaveRecommendation(value: unknown): WaveRecommendation | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const r = value as Record<string, unknown>;
  if (
    typeof r.id !== 'string' ||
    !r.id ||
    r.id.length > 512 ||
    ![
      'rust-sequence-v1',
      'rust-sequence-v2',
      'rust-sequence-v3',
      'rust-sequence-v4',
      'rust-sequence-v5',
    ].includes(String(r.ranker)) ||
    !['default', 'energy', 'chill', 'discover', 'mix', 'favorites'].includes(String(r.mood)) ||
    typeof r.rank !== 'number' ||
    !Number.isInteger(r.rank) ||
    r.rank < 0 ||
    r.rank > 4096 ||
    typeof r.familiar !== 'boolean'
  )
    return undefined;
  const provenance = Array.isArray(r.provenance)
    ? r.provenance
        .slice(0, 3)
        .map(readWaveProvenance)
        .filter((path) => path !== undefined)
    : [];
  const result: WaveRecommendation = {
    id: r.id,
    ranker: r.ranker as WaveRecommendation['ranker'],
    mood: r.mood as WaveMood,
    rank: r.rank,
    familiar: r.familiar,
  };
  if (provenance.length) result.provenance = mergeWaveProvenance(provenance);
  if (
    r.familiarity === 'heard' ||
    r.familiarity === 'unheard_known_artist' ||
    r.familiarity === 'unheard_new_artist'
  )
    result.familiarity = r.familiarity;
  if (
    r.selectedSource === 'all' ||
    r.selectedSource === 'youtube' ||
    r.selectedSource === 'soundcloud'
  )
    result.selectedSource = r.selectedSource;
  if (
    typeof r.tasteRevision === 'number' &&
    Number.isSafeInteger(r.tasteRevision) &&
    r.tasteRevision >= 0
  )
    result.tasteRevision = r.tasteRevision;
  if (r.surface === 'daily') result.surface = 'daily';
  return result;
}

export interface WaveQualityEvent {
  schema: 1;
  event: 'offered' | 'selected' | 'started' | 'outcome' | 'liked' | 'disliked';
  recommendationId: string;
  ranker: string;
  mood: WaveMood;
  recordingId: string;
  rank: number;
  familiar: boolean;
  familiarity?: Track['waveFamiliarity'];
  method?: WaveMethod;
  methods?: WaveMethod[];
  selectedSource?: MusicSource;
  tasteRevision?: number;
  surface?: 'daily';
  episodeId?: string;
  playedSeconds?: number;
  durationSeconds?: number;
  reason?: WavePlaybackReason;
  firstStartMs?: number;
  artistKey?: string;
  moodMatch?: boolean;
}
type Write = (event: WaveQualityEvent) => void;
export const logWaveQuality: Write = (event) => PlaybackLogger.info('[Wave:Quality]', event);
let serial = 0;
const artistAliases = new Map<string, string>();
function artistAlias(name: string) {
  const key = normalizeWaveArtist(name);
  if (!key) return undefined;
  if (!artistAliases.has(key)) {
    if (artistAliases.size >= 1024) artistAliases.delete(artistAliases.keys().next().value!);
    artistAliases.set(key, globalThis.crypto?.randomUUID?.() ?? 'artist-' + ++serial);
  }
  return artistAliases.get(key);
}
let opening: { id: string; at: number } | undefined;
export function attributeWaveBatch(
  tracks: Track[],
  mood: WaveMood,
  familiarArtists: readonly string[],
  emit: Write = logWaveQuality,
  positions?: readonly number[],
  context?: { source: MusicSource; revision: number; surface?: 'daily'; startedAt?: number },
): Track[] {
  const batch = globalThis.crypto?.randomUUID?.() || Date.now().toString(36) + ':' + ++serial;
  const familiar = new Set(familiarArtists.map(normalizeWaveArtist));
  return tracks.map((track, rank) => {
    if (track.waveRecommendation) return track;
    const recommendation = readWaveRecommendation({
      id: batch + ':' + rank,
      ranker: 'rust-sequence-v5',
      mood,
      rank: positions?.[rank] ?? rank,
      familiar: track.waveFamiliarity
        ? track.waveFamiliarity !== 'unheard_new_artist'
        : getWaveArtistKeys(track).some((key) => familiar.has(key)),
      provenance: track.waveProvenance,
      familiarity: track.waveFamiliarity,
      selectedSource: context?.source,
      tasteRevision: context?.revision,
      surface: context?.surface,
    });
    if (!recommendation) return track;
    if (rank === 0 && context?.startedAt !== undefined)
      opening = { id: recommendation.id, at: context.startedAt };
    const attributed = { ...track, waveRecommendation: recommendation };
    emit(eventFor(attributed, 'offered'));
    return attributed;
  });
}
function eventFor(track: Track, event: WaveQualityEvent['event']): WaveQualityEvent {
  const r = track.waveRecommendation!;
  const methods = [...new Set(r.provenance?.map((path) => path.method))];
  return {
    schema: 1,
    event,
    recommendationId: r.id,
    ranker: r.ranker as WaveRecommendation['ranker'],
    mood: r.mood,
    rank: r.rank,
    familiar: r.familiar,
    recordingId: recordingKey(track),
    ...(event === 'liked' && !r.familiar
      ? { artistKey: artistAlias(track.artist?.name || '') }
      : {}),
    ...(r.familiarity ? { familiarity: r.familiarity } : {}),
    ...(methods.length > 1 ? { methods } : methods.length ? { method: methods[0] } : {}),
    ...(r.selectedSource ? { selectedSource: r.selectedSource } : {}),
    ...(r.tasteRevision !== undefined ? { tasteRevision: r.tasteRevision } : {}),
    ...(r.surface ? { surface: r.surface } : {}),
  };
}
export function markWaveLike(track: Track, emit: Write = logWaveQuality): void {
  if (track.waveRecommendation) emit(eventFor(track, 'liked'));
}
export function markWaveDislike(track: Track, emit: Write = logWaveQuality): void {
  if (track.waveRecommendation) emit(eventFor(track, 'disliked'));
}
/** One actual playback session, independent of source retries, pause and buffer recovery. */
export class WaveQualityEpisode {
  private began = false;
  private finished = false;
  private track: Track;
  private episodeId: string;
  private emit: Write;
  constructor(track: Track, episodeId: string, emit: Write = logWaveQuality) {
    this.track = track;
    this.episodeId = episodeId;
    this.emit = emit;
    this.send('selected');
  }
  private send(event: WaveQualityEvent['event'], extra: Partial<WaveQualityEvent> = {}): void {
    if (this.track.waveRecommendation)
      this.emit({ ...eventFor(this.track, event), episodeId: this.episodeId, ...extra });
  }
  started(): void {
    if (this.began || this.finished) return;
    this.began = true;
    let firstStartMs;
    if (opening && opening.id === this.track.waveRecommendation?.id) {
      const elapsed = Date.now() - opening.at;
      if (elapsed >= 0 && elapsed < 120000) firstStartMs = elapsed;
      opening = undefined;
    }
    this.send('started', firstStartMs === undefined ? {} : { firstStartMs });
  }
  finish(playedSeconds: number, durationSeconds: number, reason: WavePlaybackReason): void {
    if (this.finished) return;
    this.finished = true;
    const mood = this.track.waveRecommendation?.mood;
    const features =
      mood === 'energy' || mood === 'chill' ? personalWave.read(this.track).features : undefined;
    const moodMatch =
      features && features.seconds >= 12 && Number.isFinite(features.energy)
        ? mood === 'energy'
          ? features.energy >= 0.72
          : features.energy <= 0.44
        : undefined;
    this.send('outcome', {
      playedSeconds,
      durationSeconds,
      reason,
      ...(moodMatch === undefined ? {} : { moodMatch }),
    });
  }
}
export function summarizeWaveQuality(events: readonly WaveQualityEvent[]) {
  const groups = new Map<string, WaveQualityEvent[]>();
  for (const event of events) {
    if (
      !event ||
      typeof event !== 'object' ||
      event.schema !== 1 ||
      typeof event.recommendationId !== 'string' ||
      !event.recommendationId ||
      !event.ranker ||
      !['default', 'energy', 'chill', 'discover', 'mix', 'favorites'].includes(event.mood) ||
      !event.recordingId
    )
      continue;
    const key = event.ranker + '/' + event.mood + (event.surface === 'daily' ? '/daily' : '');
    const group = groups.get(key) || [];
    group.push(event);
    groups.set(key, group);
  }
  return [...groups].map(([cohort, rows]) => {
    const offered = new Map<string, WaveQualityEvent>(),
      liked = new Set<string>();
    const overlapping = new Set<string>();
    const discoveredLikes = new Set<string>();
    const starts: number[] = [];
    let measured = 0,
      matched = 0;
    const episodes = new Map<
      string,
      { selected?: WaveQualityEvent; started?: WaveQualityEvent; outcome?: WaveQualityEvent }
    >();
    const methods = new Map<
      WaveMethod,
      { started: number; eligible: number; completions: number; earlySkips: number; liked: number }
    >();
    const familiarityStarts = { heard: 0, unheard_known_artist: 0, unheard_new_artist: 0 };
    const methodStats = (method?: WaveMethod) => {
      if (!method || !WAVE_METHODS.includes(method)) return;
      let stats = methods.get(method);
      if (!stats) {
        stats = { started: 0, eligible: 0, completions: 0, earlySkips: 0, liked: 0 };
        methods.set(method, stats);
      }
      return stats;
    };
    for (const event of rows) {
      const overlap =
        Array.isArray(event.methods) &&
        new Set(event.methods.filter((method) => WAVE_METHODS.includes(method))).size > 1;
      if (overlap) overlapping.add(event.recommendationId);
      if (event.event === 'offered') offered.set(event.recommendationId, event);
      if (event.event === 'liked' && !liked.has(event.recommendationId)) {
        liked.add(event.recommendationId);
        if (!event.familiar && event.artistKey) discoveredLikes.add(event.artistKey);
        const stats = methodStats(event.method);
        if (stats) stats.liked++;
      }
      if (event.episodeId && ['selected', 'started', 'outcome'].includes(event.event)) {
        const episode = episodes.get(event.episodeId) || {};
        episode[event.event as 'selected' | 'started' | 'outcome'] ||= event;
        episodes.set(event.episodeId, episode);
      }
    }
    let started = 0,
      eligibleOutcomes = 0,
      earlySkips = 0,
      completions = 0,
      errors = 0,
      interrupted = 0,
      incomplete = 0,
      selectedWithoutStart = 0,
      novelStarts = 0;
    for (const episode of episodes.values()) {
      if (!episode.selected) continue; // Cropped logs cannot establish a complete episode.
      if (!episode.started) {
        selectedWithoutStart++;
        continue;
      }
      started++;
      const ms = episode.started.firstStartMs;
      if (typeof ms === 'number' && ms >= 0 && ms < 120000) starts.push(ms);
      const stats = methodStats(episode.selected.method);
      if (stats) stats.started++;
      const category = episode.selected.familiarity;
      if (
        category === 'heard' ||
        category === 'unheard_known_artist' ||
        category === 'unheard_new_artist'
      )
        familiarityStarts[category]++;
      if (!episode.selected.familiar) novelStarts++;
      const outcome = episode.outcome;
      if (
        !outcome ||
        outcome.recommendationId !== episode.selected.recommendationId ||
        !Number.isFinite(outcome.playedSeconds) ||
        outcome.playedSeconds! < 0 ||
        !['skip', 'ended', 'error', 'interrupted'].includes(outcome.reason || '')
      ) {
        incomplete++;
        continue;
      }
      if (outcome.reason === 'error') {
        errors++;
        continue;
      }
      if (outcome.reason === 'interrupted') {
        interrupted++;
        continue;
      }
      eligibleOutcomes++;
      if (typeof outcome.moodMatch === 'boolean') {
        measured++;
        if (outcome.moodMatch) matched++;
      }
      const reaction = getWavePlaybackFeedback(
        outcome.playedSeconds!,
        outcome.durationSeconds || 0,
        outcome.reason,
        outcome.mood,
      );
      if (reaction < 0) earlySkips++;
      if (reaction > 0) completions++;
      if (stats) {
        stats.eligible++;
        if (reaction < 0) stats.earlySkips++;
        if (reaction > 0) stats.completions++;
      }
    }
    const recordingIds = new Set([...offered.values()].map((event) => event.recordingId));
    return {
      cohort,
      offered: offered.size,
      duplicateOffers: offered.size - recordingIds.size,
      duplicateOfferRate: offered.size ? 1 - recordingIds.size / offered.size : null,
      likedNewArtists: discoveredLikes.size,
      measured,
      measuredMoodMatchRate: measured ? matched / measured : null,
      firstStarts: starts.length,
      meanFirstStartMs: starts.length
        ? Math.round(starts.reduce((a, b) => a + b, 0) / starts.length)
        : null,
      selected: [...episodes.values()].filter((e) => e.selected).length,
      started,
      novelStarts,
      familiarityStarts,
      methods: Object.fromEntries(methods),
      overlappingRecommendations: overlapping.size,
      selectedWithoutStart,
      eligibleOutcomes,
      earlySkips,
      completions,
      errors,
      interrupted,
      incomplete,
      liked: liked.size,
      earlySkipRate: eligibleOutcomes ? earlySkips / eligibleOutcomes : null,
      completionRate: eligibleOutcomes ? completions / eligibleOutcomes : null,
    };
  });
}
