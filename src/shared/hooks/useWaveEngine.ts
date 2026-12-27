import { WaveRequests, type WaveRequestKind } from '../services/waveRequests.ts';
import { personalWave } from '../services/wavePersonal.ts';
import { recordingKey } from '../types/musicDomain.ts';
import {
  attributeWaveBatch,
  logWaveQuality,
  markWaveDislike,
  markWaveLike,
} from '../services/waveQuality.ts';
import { useWaveLearning } from './useWaveLearning.ts';
import { createWaveTasteProfile } from '../services/waveTasteProfile.ts';
import {
  matchesWaveSource,
  normalizeWaveSource,
  readWaveSource,
  saveWaveSource,
} from '../services/waveSource.ts';
import { readTastePolicy, refreshTastePolicy, useTastePolicy } from './useTastePolicy.ts';
import { createTasteTrackExclusionMatcher, isTasteEligible } from '../utils/tastePolicy.ts';
import { createWavePreferences } from '../services/wavePreferences.ts';
import { acceptWaveReaction, createWaveSessionState } from '../services/waveSession.ts';
import {
  createWaveRefreshPolicy,
  fullWaveRefreshEnabled,
  fullWaveRefreshSlots,
  WAVE_REFRESH_PENDING_LIMIT,
} from '../services/waveRefreshPolicy.ts';
import type { WavePlaybackReason } from '../utils/waveFeedback.ts';
import { availableQueueIndex, isYouTubeItemDisabled } from '../services/youtubeAvailability.ts';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { MusicSource, Track, WaveMood } from '../types/index.ts';
import { platformBridge } from '../bridge/platformBridge.ts';
import { emitToast } from '../context/ToastContext.tsx';
import { mergeWaveUpcoming } from '../utils/waveQueue.ts';
import { createQueueEntry, queueEntryKey } from '../utils/queueEntry.ts';
import { beginPlaybackIntent } from '../utils/playbackIntent.ts';
import { resequenceWaveQueueInWorker, disposeWaveWorker } from '../compute/waveWorkerClient.ts';
import {
  areSameWaveSong,
  buildWaveSongIdentity,
  createWaveShowMatcher,
  getWaveArtistKeys,
  getWaveArtistNames,
  getWaveArtistNamesBatch,
  hasHiddenWaveArtist,
} from '../utils/waveIdentity.ts';
import { PlaybackLogger } from '../services/playbackLogger.ts';
import { createWaveMemory } from '../services/waveMemory.ts';
import { waveExclusionKey, waveExclusions } from '../utils/waveHistoryLimits.ts';
import { t } from '../i18n/locale.ts';
import { normalizeWaveSeed } from '../utils/waveRecommendations.ts';
import {
  decayWaveArtistFeedback,
  getWavePlaybackFeedback,
  rememberPositiveWaveTrack,
  rememberWaveArtistFeedback,
  reconcileWavePositiveFeedback,
} from '../utils/waveFeedback.ts';

function waveBatchStats(
  mood: WaveMood,
  source: MusicSource,
  startedAt: number,
  fetched: number,
  accepted: Track[],
) {
  return {
    mood,
    source,
    elapsedMs: Date.now() - startedAt,
    fetched,
    accepted: accepted.length,
    status: accepted.length ? 'ready' : fetched ? 'filtered' : 'empty',
    youtube: accepted.filter((track) => track.source === 'youtube').length,
    soundcloud: accepted.filter((track) => track.source === 'soundcloud').length,
    reserve:
      mood === 'energy' || mood === 'chill'
        ? accepted.filter((track) => track.waveModeGroup === 'unknown').length
        : 0,
  };
}

export interface UseWaveEngineOptions {
  queueRef: React.MutableRefObject<Track[]>;
  queueIndexRef: React.MutableRefObject<number>;
  setQueue: React.Dispatch<React.SetStateAction<Track[]>>;
  setQueueIndex: React.Dispatch<React.SetStateAction<number>>;
  playTrackRef: React.MutableRefObject<
    ((track: Track, newQueue?: Track[], fromWave?: boolean) => Promise<void> | void) | null
  >;
  wavePlaybackRef: React.MutableRefObject<{
    currentTrackRef: { current: Track | null };
    isTrackDisliked: (id: Track['id']) => boolean;
    prepareWaveMix: (
      track: Track,
      signal: AbortSignal,
    ) => Promise<((queue: Track[], activate: () => void) => boolean) | null>;
    refreshWaveContinuation: (adoptMood?: WaveMood) => void;
  } | null>;
  resetWaveQueueModes: () => void;
}

export function useWaveEngine({
  queueRef,
  queueIndexRef,
  setQueue,
  setQueueIndex,
  playTrackRef,
  wavePlaybackRef,
  resetWaveQueueModes,
}: UseWaveEngineOptions) {
  const policy = useTastePolicy();
  const eligibleTaste = useCallback(
    (track: Track) => isTasteEligible(track, readTastePolicy()),
    [],
  );
  const [isWaveActive, setIsWaveActive] = useState<boolean>(false);
  const [isWaveStarting, setIsWaveStarting] = useState(false);
  const [waveSource, setWaveSourceState] = useState<MusicSource>(readWaveSource);
  const [fullRefreshTrial] = useState(fullWaveRefreshEnabled);
  const { observeWaveQuality, waveSearchOptions } = useWaveLearning(policy.revision);
  const waveSourceRef = useRef<MusicSource>(waveSource);
  const updateWaveSource = useCallback((source: MusicSource) => {
    waveSourceRef.current = source;
    setWaveSourceState(source);
    saveWaveSource(source);
  }, []);
  const [waveMood, setWaveMood] = useState<WaveMood>('default');
  const isWaveActiveRef = useRef<boolean>(false);
  const waveMoodRef = useRef<WaveMood>('default');
  const mixSeedRef = useRef<Track | null>(null);
  const [requests] = useState(() => new WaveRequests());
  const isWaveStartingRef = useRef(false);
  const waveSessionsRef = useRef<ReturnType<typeof createWaveSessionState> | null>(null);
  if (!waveSessionsRef.current) waveSessionsRef.current = createWaveSessionState();
  const waveSessions = waveSessionsRef.current;
  const [waveHiddenArtists, setWaveHiddenArtists] = useState(waveSessions.hiddenArtists);
  const isHidden = useCallback(
    (track: Track) => hasHiddenWaveArtist(track, waveSessions.hiddenKeys()),
    [waveSessions],
  );
  const waveSession = useCallback(
    (mood: WaveMood = waveMoodRef.current) => waveSessions.forMode(mood),
    [waveSessions],
  );
  const refreshPolicyRef = useRef<ReturnType<typeof createWaveRefreshPolicy> | null>(null);
  if (!refreshPolicyRef.current) refreshPolicyRef.current = createWaveRefreshPolicy();
  const refreshPolicy = refreshPolicyRef.current;
  const memoryRef = useRef<ReturnType<typeof createWaveMemory> | null>(null);
  if (!memoryRef.current) memoryRef.current = createWaveMemory();
  const waveMemory = memoryRef.current;
  const recentPlayedTracksRef = useRef<Track[]>([]);
  const lastFeedbackTrackRef = useRef<string | null>(null);
  const [profile] = useState(() =>
    createWaveTasteProfile(
      eligibleTaste,
      (track) => wavePlaybackRef.current?.isTrackDisliked?.(track.id) ?? false,
    ),
  );
  const { isWaveDisliked, eligibleSeed, handleWaveUndislike, isNovelTrack } = profile;
  const preferencesRef = useRef<ReturnType<typeof createWavePreferences> | null>(null);
  if (!preferencesRef.current) preferencesRef.current = createWavePreferences();
  const preferences = preferencesRef.current;
  const applyTasteProfile = useCallback(
    (data: Awaited<ReturnType<typeof platformBridge.getTasteProfile>> | undefined) => {
      const learned = preferences.learnedTracks(eligibleSeed);
      profile.apply(data, learned);
      personalWave.configure(profile.tracks.filter(eligibleSeed), readTastePolicy().revision);
      return learned;
    },
    [preferences, eligibleSeed, profile],
  );
  const refreshWaveSession = useCallback(() => {
    if (!preferences.touchSession()) return;
    personalWave.resetSession();
    waveSessions.clear();
    setWaveHiddenArtists(waveSessions.hiddenArtists());
    refreshPolicy.reset();
    lastFeedbackTrackRef.current = null;
  }, [preferences, waveSessions, refreshPolicy]);
  const musicOptions = useCallback(
    (
      mood: WaveMood = waveMoodRef.current,
      positive = waveSession(mood).positiveTracks,
      mixSeed = mixSeedRef.current,
    ) => ({
      novelty: 'balanced' as const,
      tasteTracks: mixSeed ? [mixSeed] : profile.tracks.filter(eligibleSeed),
      positiveTracks: mixSeed ? [mixSeed] : positive.filter(eligibleSeed),
      skippedTracks: waveSession(mood).skippedTracks,
      learnedTracks: mixSeed ? [] : preferences.learnedTracks(eligibleSeed),
      discoveryAdjustment: mixSeed ? 0 : preferences.discoveryAdjustment(mood),
    }),
    [preferences, waveSession, eligibleSeed, profile],
  );
  const reorderVersionRef = useRef(0);
  useEffect(
    () => () => {
      reorderVersionRef.current++;
      disposeWaveWorker();
    },
    [],
  );
  const reorderPending = useCallback(
    async (preserveNext: boolean): Promise<Track[] | null> => {
      const version = ++reorderVersionRef.current;
      const request = requests.version;
      const mood = waveMoodRef.current;
      const mixSeed = mixSeedRef.current;
      // Navigation can change the preserved prefix during computation. Rebase on the latest queue.
      for (let attempt = 0; attempt < 3; attempt++) {
        const original = queueRef.current,
          index = queueIndexRef.current;
        const announced = preserveNext
          ? Math.max(
              Math.min(index + 1, original.length - 1),
              availableQueueIndex(original, index + 1, 1, false),
            )
          : index;
        const next = await resequenceWaveQueueInWorker(
          original,
          announced,
          mood,
          mixSeed
            ? getWaveArtistNames(mixSeed)
            : [
                ...profile.familiarArtists,
                ...getWaveArtistNamesBatch(waveSession().positiveTracks).flat(),
              ],
          waveSession().artistFeedback,
          recentPlayedTracksRef.current,
          [],
          { ...musicOptions(), protectQueueEntries: true },
        );
        if (
          version !== reorderVersionRef.current ||
          request !== requests.version ||
          mood !== waveMoodRef.current ||
          !isWaveActiveRef.current ||
          isWaveStartingRef.current
        )
          return null;
        if (queueRef.current !== original || queueIndexRef.current !== index) continue;
        const excludedByTaste = createTasteTrackExclusionMatcher(readTastePolicy());
        // Refine only the unannounced automatic entries against live listening evidence.
        const visible = personalWave
          .adapt(next, announced, mood)
          .filter(
            (track, position) =>
              position <= index ||
              track.queueEntryRole !== 'wave' ||
              (!isHidden(track) && !excludedByTaste(track) && personalWave.allowed(track, mood)),
          );
        setQueue(visible);
        return visible;
      }
      return null;
    },
    [requests, queueRef, queueIndexRef, setQueue, waveSession, musicOptions, isHidden, profile],
  );
  const logReorderError = useCallback((error: unknown) => {
    if (!(error instanceof DOMException && error.name === 'AbortError'))
      PlaybackLogger.warn(
        '[Wave:Compute] ' + (error instanceof Error ? error.message : String(error)),
      );
  }, []);
  const observeWavePlayback = useCallback(
    (track: Track, playedSeconds: number) => {
      if (!isWaveActiveRef.current || isWaveStartingRef.current) return;
      if (waveMemory.recordPlayback(track, playedSeconds))
        recentPlayedTracksRef.current = waveMemory.playedTracks();
    },
    [waveMemory],
  );

  const fetchWaveTracks = useCallback(
    async (kind: 'refill' | 'refresh') => {
      let waitedForOpening = false;
      for (let opening = requests.start; opening; opening = requests.start) {
        if (!opening.wait) return;
        waitedForOpening = true;
        await opening.wait;
        if (requests.start === opening) return;
      }
      if (
        waitedForOpening &&
        (kind === 'refresh' || queueRef.current.length > queueIndexRef.current + 1)
      )
        return;
      if (!isWaveActiveRef.current || isWaveStartingRef.current) return;
      refreshWaveSession();
      if (kind === 'refresh') {
        const queue = queueRef.current;
        const index = queueIndexRef.current;
        const pending = queue.length - index - 1;
        const replacements = fullWaveRefreshSlots(
          queue,
          index,
          availableQueueIndex(queue, index + 1, 1, false),
          fullRefreshTrial,
        );
        const deferred = pending >= WAVE_REFRESH_PENDING_LIMIT && !replacements.length;
        PlaybackLogger.info(
          '[Wave:Refresh] mood=' +
            waveMoodRef.current +
            ', trigger=early-skips, pending=' +
            pending +
            ', status=' +
            (deferred
              ? 'deferred-at-limit'
              : replacements.length
                ? 'trial-replacement'
                : 'requested'),
        );
        if (deferred) return;
      }
      // Every waiter keeps the same operation, including a refresh superseding its HTTP request.
      const pending = requests.joinRefill(kind === 'refresh');
      if (pending) return pending;
      const requestId = requests.version;
      const mood = waveMoodRef.current;
      const source = waveSourceRef.current;
      const mixSeed = mixSeedRef.current;
      const isCurrent = () =>
        isWaveActiveRef.current &&
        !isWaveStartingRef.current &&
        requestId === requests.version &&
        mood === waveMoodRef.current &&
        source === waveSourceRef.current;
      const request = (async () => {
        let batchKind = kind;
        do {
          if (!isCurrent()) return;
          const controller = requests.beginBatch();
          const startedAt = Date.now();
          profile.beginRequest();
          try {
            recentPlayedTracksRef.current = waveMemory.playedTracks();
            const session = waveSession(mood);
            const adjustment = preferences.discoveryAdjustment(mood);
            const options = waveSearchOptions(mood, source);
            const learnedTracks = preferences.learnedTracks(eligibleSeed);
            if (mixSeed && !eligibleSeed(mixSeed)) return;
            const more = await platformBridge.getWaveBatch(
              mood,
              mixSeed ? [mixSeed] : [...session.positiveTracks, ...learnedTracks.slice(0, 6)],
              waveExclusions(
                queueRef.current,
                queueIndexRef.current,
                recentPlayedTracksRef.current,
                mixSeed ?? undefined,
                personalWave.unavailableIds(),
              ),
              {
                ...options,
                source,
                styleBias: mixSeed ? undefined : personalWave.styleBias(mood),
                measuredEnergy:
                  mood === 'energy' || mood === 'chill' ? personalWave.measurements() : undefined,
                mixSeedId: mixSeed ? String(mixSeed.id) : undefined,
                tasteTracks: profile.tracks,
                recentTracks: recentPlayedTracksRef.current,
                offeredTracks: waveMemory.rotationTracks(),
                artistFeedback: Object.fromEntries(session.artistFeedback),
                learnedTracks,
                discoveryAdjustment: adjustment,
                positiveTracks: session.positiveTracks,
                skippedTracks: session.skippedTracks,
                hiddenArtistKeys: waveSessions.hiddenKeys(),
              },
              controller.signal,
            );
            if (controller.signal.aborted || !isCurrent()) {
              batchKind = 'refresh';
              continue;
            }
            let addedTracks: Track[] = [];
            // Reuse the fetched batch when feedback or navigation changes during worker calculation.
            for (let rebase = 0; rebase < 4; rebase++) {
              const prev = queueRef.current;
              const rankIndex = queueIndexRef.current;
              const announced = Math.max(
                Math.min(rankIndex + 1, prev.length - 1),
                availableQueueIndex(prev, rankIndex + 1, 1, false),
              );
              const replacements =
                batchKind === 'refresh'
                  ? fullWaveRefreshSlots(prev, rankIndex, announced, fullRefreshTrial)
                  : [];
              const existingIds = new Set(prev.map((track) => waveExclusionKey(track.id)));
              const knownArtists = [
                ...profile.familiarArtists,
                ...getWaveArtistNamesBatch(more || []).flat(),
              ];
              const inQueue = createWaveShowMatcher(
                [...recentPlayedTracksRef.current, ...prev, ...(mixSeed ? [mixSeed] : [])],
                knownArtists,
              );
              const capacity =
                batchKind === 'refresh' && !replacements.length
                  ? Math.max(
                      0,
                      WAVE_REFRESH_PENDING_LIMIT - (prev.length - queueIndexRef.current - 1),
                    )
                  : Infinity;
              if (capacity === 0) break;
              const filtered = (more || [])
                .filter((track) => {
                  if (
                    !matchesWaveSource(track, source) ||
                    isYouTubeItemDisabled(track) ||
                    isWaveDisliked(track) ||
                    isHidden(track) ||
                    existingIds.has(waveExclusionKey(track.id))
                  )
                    return false;
                  if (inQueue(track, undefined, true) >= 0) return false;
                  existingIds.add(waveExclusionKey(track.id));
                  return true;
                })
                .slice(0, capacity)
                .map((track): Track => ({ ...track, queueEntryRole: 'wave' }));
              if (filtered.length) {
                const rankVersion = reorderVersionRef.current;
                // Preserve the live current/announced prefix, including navigation during the request.
                const prefix = replacements.length ? prev.slice(0, announced + 1) : prev;
                const reordered = await resequenceWaveQueueInWorker(
                  [...prefix, ...filtered],
                  announced,
                  mood,
                  mixSeed
                    ? getWaveArtistNames(mixSeed)
                    : [
                        ...profile.familiarArtists,
                        ...getWaveArtistNamesBatch(waveSession(mood).positiveTracks).flat(),
                      ],
                  waveSession(mood).artistFeedback,
                  recentPlayedTracksRef.current,
                  [],
                  { ...musicOptions(), protectQueueEntries: true },
                );
                if (!isCurrent()) return;
                // A refresh that cancelled this refill still needs its own provider batch.
                if (controller.signal.aborted) break;
                if (
                  queueRef.current !== prev ||
                  queueIndexRef.current !== rankIndex ||
                  rankVersion !== reorderVersionRef.current
                ) {
                  continue;
                }
                // The worker may have finished after the user rejected one of its candidates.
                const added = new Set(filtered);
                const excludedByTaste = createTasteTrackExclusionMatcher(readTastePolicy());
                const allowed = (track: Track) =>
                  !isWaveDisliked(track) &&
                  !isHidden(track) &&
                  !excludedByTaste(track) &&
                  personalWave.allowed(track, mood);
                let combined: Track[];
                if (replacements.length) {
                  const fresh = reordered.filter((track) => added.has(track) && allowed(track));
                  combined = [...prev];
                  for (let i = 0; i < replacements.length && i < fresh.length; i++)
                    combined[replacements[i]] = fresh[i];
                } else {
                  combined = reordered.filter(
                    (track, index) =>
                      index <= rankIndex || track.queueEntryRole !== 'wave' || allowed(track),
                  );
                }
                const slots: number[] = [];
                for (let i = 0; i < combined.length; i++) if (added.has(combined[i])) slots.push(i);
                const accepted = personalWave.rotateSlots(combined, slots, mood);
                const attributed = attributeWaveBatch(
                  accepted,
                  mood,
                  profile.familiarArtists,
                  undefined,
                  slots.map((slot) => slot - queueIndexRef.current - 1),
                  { source, revision: options.tasteRevision },
                );
                for (const [index, slot] of slots.entries()) combined[slot] = attributed[index];
                waveMemory.recordOffered(attributed);
                setQueue(combined);
                addedTracks = accepted;
              }
              break;
            }
            const pending = queueRef.current.slice(
              queueIndexRef.current + 1,
              queueIndexRef.current + 26,
            );
            PlaybackLogger.info(
              '[Wave:Batch] mood=' +
                mood +
                ', reason=' +
                batchKind +
                ', fetched=' +
                (more?.length || 0) +
                ', adjustment=' +
                adjustment.toFixed(3) +
                ', accepted=' +
                addedTracks.length +
                ', pending=' +
                (queueRef.current.length - queueIndexRef.current - 1) +
                ', artistsNext25=' +
                new Set(getWaveArtistNamesBatch(pending).flat()).size,
              {
                ...waveBatchStats(mood, source, startedAt, more?.length || 0, addedTracks),
                reason: batchKind,
              },
            );
          } catch (error) {
            if (!controller.signal.aborted) {
              PlaybackLogger.warn(
                '[Wave:Batch] mood=' +
                  mood +
                  ', reason=' +
                  batchKind +
                  ', status=failed; queue retained',
                {
                  mood,
                  source,
                  status: 'failed',
                  reason: batchKind,
                  elapsedMs: Date.now() - startedAt,
                },
              );
              console.error('Error fetching wave tracks:', error);
            }
          } finally {
            requests.release(controller);
          }
          batchKind = 'refresh';
        } while (isCurrent() && requests.needsRefresh);
      })();
      await requests.trackRefill(request);
    },
    [
      requests,
      queueIndexRef,
      queueRef,
      setQueue,
      waveMemory,
      preferences,
      refreshWaveSession,
      musicOptions,
      waveSession,
      waveSearchOptions,
      profile,
      isWaveDisliked,
      isHidden,
      eligibleSeed,
      waveSessions,
      fullRefreshTrial,
    ],
  );

  const fetchMoreWaveTracks = useCallback(() => fetchWaveTracks('refill'), [fetchWaveTracks]);

  const unhideWaveArtist = useCallback(
    (key: string) => {
      if (!isWaveActiveRef.current) return;
      refreshWaveSession();
      if (!waveSessions.unhideArtist(key)) return;
      setWaveHiddenArtists(waveSessions.hiddenArtists());
      if (queueRef.current.length - queueIndexRef.current <= 5) void fetchMoreWaveTracks();
    },
    [waveSessions, queueRef, queueIndexRef, fetchMoreWaveTracks, refreshWaveSession],
  );

  const hideWaveArtist = useCallback(
    (name: string) => {
      if (!isWaveActiveRef.current) return;
      refreshWaveSession();
      const hidden = waveSessions.hideArtist(name);
      if (!hidden) return;
      setWaveHiddenArtists(waveSessions.hiddenArtists());
      const previous = queueRef.current;
      const remaining = previous.filter(
        (track, index) =>
          index <= queueIndexRef.current || track.queueEntryRole !== 'wave' || !isHidden(track),
      );
      if (remaining.length !== previous.length) {
        setQueue(remaining);
        wavePlaybackRef.current?.refreshWaveContinuation();
      }
      if (remaining.length - queueIndexRef.current <= 5) void fetchMoreWaveTracks();
      emitToast(t('Исполнитель скрыт до конца сессии: {0}', name), 'info', 6500, {
        label: t('Отменить'),
        run: () => {
          if (waveSessions.hiddenArtists().includes(hidden)) unhideWaveArtist(hidden.key);
        },
      });
    },
    [
      fetchMoreWaveTracks,
      isHidden,
      queueIndexRef,
      queueRef,
      refreshWaveSession,
      setQueue,
      unhideWaveArtist,
      wavePlaybackRef,
      waveSessions,
    ],
  );

  const recordWavePlayback = useCallback(
    (
      track: Track,
      playedSeconds: number,
      durationSeconds: number,
      reason: WavePlaybackReason = 'skip',
      mood: WaveMood = waveMoodRef.current,
    ) => {
      if (!isWaveActiveRef.current || isWaveStartingRef.current) return;
      if (!Number.isFinite(playedSeconds) || playedSeconds < 0) return;
      if (!eligibleTaste(track)) {
        waveMemory.recordPlayback(track, playedSeconds);
        recentPlayedTracksRef.current = waveMemory.playedTracks();
        return;
      }
      refreshWaveSession();
      const activeMood = mood === waveMoodRef.current;
      const refresh =
        activeMood &&
        refreshPolicy.observe(recordingKey(track), playedSeconds, durationSeconds, reason);
      const occurrence = queueEntryKey(track) ?? String(track.id);
      waveMemory.recordPlayback(track, playedSeconds, lastFeedbackTrackRef.current !== occurrence);
      recentPlayedTracksRef.current = waveMemory.playedTracks();
      if (lastFeedbackTrackRef.current === occurrence) return;
      lastFeedbackTrackRef.current = occurrence;
      const artists = getWaveArtistKeys(track, getWaveArtistNamesBatch(queueRef.current).flat());
      if (!artists.length) {
        if (refresh) void fetchWaveTracks('refresh');
        return;
      }
      const session = waveSession(mood);
      const feedback = session.artistFeedback;
      const reaction = acceptWaveReaction(
        session,
        recordingKey(track),
        playedSeconds,
        getWavePlaybackFeedback(playedSeconds, durationSeconds, reason, mood),
      );
      if (reaction && (reason === 'skip' || reason === 'ended'))
        personalWave.rate(track, mood, reaction);
      if (reaction) decayWaveArtistFeedback(feedback);
      preferences.record(track, reaction, isNovelTrack(track), 'listen', mood);
      if (reaction) rememberWaveArtistFeedback(feedback, artists, reaction);
      if (reaction < 0) {
        session.skippedTracks = rememberPositiveWaveTrack(session.skippedTracks, track);
        session.positiveTracks = session.positiveTracks.filter(
          (candidate) => String(candidate.id) !== String(track.id),
        );
      } else if (reaction > 0) {
        session.positiveTracks = rememberPositiveWaveTrack(session.positiveTracks, track);
        session.skippedTracks = reconcileWavePositiveFeedback(session.skippedTracks, track);
      }
      if (reaction && activeMood) {
        const currentIndex = queueIndexRef.current;
        void reorderPending(true)
          .then((reordered) => {
            if (reaction < 0 && reordered)
              PlaybackLogger.info(
                `[Wave:Skip] ${track.title}: ${playedSeconds.toFixed(1)}s, artists=${artists.join(', ')}, pending=${reordered.length - currentIndex - 1}`,
              );
          })
          .catch(logReorderError);
      }
      if (refresh) void fetchWaveTracks('refresh');
      return reaction;
    },
    [
      reorderPending,
      logReorderError,
      queueIndexRef,
      queueRef,
      waveMemory,
      preferences,
      refreshWaveSession,
      eligibleTaste,
      isNovelTrack,
      waveSession,
      refreshPolicy,
      fetchWaveTracks,
    ],
  );

  const handleWaveDislike = useCallback(
    (track: Track) => {
      const matches = profile.dislike(track, requests.busy);
      if (mixSeedRef.current && matches(mixSeedRef.current)) mixSeedRef.current = null;
      waveSessions.removePositive(matches);
      markWaveDislike(track, (event) => {
        logWaveQuality(event);
        observeWaveQuality(track, event);
      });
      if (!isWaveActiveRef.current) return;
      const remaining = queueRef.current.filter(
        (candidate, index) => index <= queueIndexRef.current || !matches(candidate),
      );
      queueRef.current = remaining;
      setQueue(remaining);
      if (isWaveStartingRef.current) return;
      refreshWaveSession();
      if (!eligibleTaste(track)) return;
      preferences.record(track, -0.75, isNovelTrack(track), 'dislike', waveMoodRef.current);
      const feedback = waveSession().artistFeedback;
      rememberWaveArtistFeedback(
        feedback,
        getWaveArtistKeys(track, getWaveArtistNamesBatch(queueRef.current).flat()),
        -0.75,
      );
      waveSession().skippedTracks = rememberPositiveWaveTrack(waveSession().skippedTracks, track);
      const current = queueRef.current[queueIndexRef.current];
      if (current && matches(current)) {
        // The dislike already supplies feedback; the automatic next must not add another reaction.
        lastFeedbackTrackRef.current = queueEntryKey(current) ?? String(current.id);
        // The audio observer records actual listening; clicking dislike alone is not playback.
      }
      void reorderPending(false).catch(logReorderError);
    },
    [
      requests,
      profile,
      reorderPending,
      logReorderError,
      queueIndexRef,
      queueRef,
      setQueue,
      preferences,
      refreshWaveSession,
      eligibleTaste,
      isNovelTrack,
      waveSession,
      waveSessions,
      observeWaveQuality,
    ],
  );

  const handleWaveLike = useCallback(
    (track: Track) => {
      if (!eligibleTaste(track)) return;
      const active = isWaveActiveRef.current && !isWaveStartingRef.current;
      if (active || track.waveRecommendation?.surface === 'daily')
        markWaveLike(track, (event) => {
          logWaveQuality(event);
          observeWaveQuality(track, event);
        });
      if (!active || track.waveRecommendation?.surface === 'daily') return;
      refreshWaveSession();
      personalWave.rate(track, waveMoodRef.current, 1, 'like');
      waveSession().briefSkips.delete(recordingKey(track));
      preferences.record(track, 1, isNovelTrack(track), 'like', waveMoodRef.current);
      refreshPolicy.accept();
      const feedback = waveSession().artistFeedback;
      rememberWaveArtistFeedback(
        feedback,
        getWaveArtistKeys(track, getWaveArtistNamesBatch(queueRef.current).flat()),
        1,
      );
      waveSession().positiveTracks = rememberPositiveWaveTrack(waveSession().positiveTracks, track);
      waveSession().skippedTracks = reconcileWavePositiveFeedback(
        waveSession().skippedTracks,
        track,
      );
      void reorderPending(false).catch(logReorderError);
    },
    [
      reorderPending,
      logReorderError,
      queueRef,
      preferences,
      refreshWaveSession,
      eligibleTaste,
      isNovelTrack,
      waveSession,
      refreshPolicy,
      observeWaveQuality,
    ],
  );

  useEffect(
    () => () => {
      requests.cancel();
      refreshPolicy.reset();
      waveSessions.clear();
    },
    [requests, refreshPolicy, waveSessions],
  );

  const prepareWave = useCallback(
    async (
      kind: WaveRequestKind,
      mood: WaveMood,
      seed: Track | undefined,
      requestedSource: MusicSource,
    ) => {
      // Own the intent and detach old bookkeeping before the asynchronous policy preflight.
      const startedAt = Date.now();
      const intent = {
        kind,
        mood,
        seed,
        source: normalizeWaveSource(requestedSource),
        sent: false,
      };
      const { controller, version: reqId } = requests.begin(intent);
      const playback = wavePlaybackRef.current;
      const playingTrack = () =>
        playback ? playback.currentTrackRef.current : queueRef.current[queueIndexRef.current];
      const openingTrack = playingTrack();
      // Changing a mix's catalog replaces its continuation, never the playing occurrence.
      const isMix = kind === 'mix' || kind === 'mixSource';
      const keepCurrent =
        kind === 'mix' && seed && openingTrack && recordingKey(seed) === recordingKey(openingTrack);
      const ownsPlayback =
        kind === 'mix'
          ? beginPlaybackIntent(() => {
              if (!keepCurrent) controller.abort();
            })
          : undefined;
      const isCurrent = () =>
        reqId === requests.version &&
        !controller.signal.aborted &&
        (kind !== 'mix' ||
          (queueEntryKey(openingTrack ?? undefined) ===
            queueEntryKey(playingTrack() ?? undefined) &&
            (keepCurrent || ownsPlayback?.())));
      profile.beginRequest();
      isWaveStartingRef.current = kind === 'station';
      setIsWaveStarting(kind === 'station' || (kind === 'mix' && !isWaveActiveRef.current));
      setWaveMood(mood);
      setWaveSourceState(intent.source);
      const finishStart = () => {
        requests.finishStart(intent);
        isWaveStartingRef.current = false;
        setIsWaveStarting(false);
        setWaveMood(waveMoodRef.current);
        setWaveSourceState(waveSourceRef.current);
      };
      try {
        try {
          await refreshTastePolicy();
        } catch {
          if (isCurrent()) emitToast('Не удалось загрузить настройки вкуса.', 'warning', 3500);
          return;
        }
        if (!isCurrent()) return;
        const seedTrack = seed && eligibleSeed(seed) ? seed : undefined;
        const mixSeed = isMix && seedTrack ? normalizeWaveSeed(seedTrack) : null;
        if (isMix && !mixSeed) {
          emitToast(t('Этот трек исключён из рекомендаций.'), 'warning', 4000);
          return;
        }
        refreshWaveSession();
        recentPlayedTracksRef.current = waveMemory.playedTracks();
        const session = waveSession(mood);
        const positiveTracks = seedTrack
          ? rememberPositiveWaveTrack(session.positiveTracks, seedTrack)
          : session.positiveTracks;
        const loadedProfile = await platformBridge
          .getTasteProfile(false, true)
          .catch(() => undefined);
        if (!isCurrent()) return;
        const learnedTracks = applyTasteProfile(
          loadedProfile?.revision === readTastePolicy().revision ? loadedProfile : undefined,
        );
        const source = intent.source;
        intent.sent = true;
        const options = waveSearchOptions(mood, source);
        const fetched = await platformBridge.getWaveBatch(
          mood,
          seedTrack ? [mixSeed ?? seedTrack] : [...positiveTracks, ...learnedTracks.slice(0, 6)],
          kind === 'station'
            ? waveExclusions(
                openingTrack ? [openingTrack] : [],
                0,
                recentPlayedTracksRef.current,
                seed,
                personalWave.unavailableIds(),
              )
            : waveExclusions(
                queueRef.current,
                queueIndexRef.current,
                recentPlayedTracksRef.current,
                seed,
                personalWave.unavailableIds(),
              ),
          {
            ...options,
            source,
            opening: kind === 'station',
            styleBias: mixSeed ? undefined : personalWave.styleBias(mood),
            measuredEnergy:
              mood === 'energy' || mood === 'chill' ? personalWave.measurements() : undefined,
            mixSeedId: mixSeed ? String(mixSeed.id) : undefined,
            tasteTracks: profile.tracks,
            recentTracks: recentPlayedTracksRef.current,
            offeredTracks: waveMemory.rotationTracks(),
            artistFeedback: Object.fromEntries(session.artistFeedback),
            learnedTracks,
            discoveryAdjustment: preferences.discoveryAdjustment(mood),
            positiveTracks,
            skippedTracks: session.skippedTracks,
            hiddenArtistKeys: waveSessions.hiddenKeys(),
          },
          controller.signal,
        );
        if (!isCurrent()) return;
        profile.rememberPlayed(recentPlayedTracksRef.current);
        const seedSong = seed ? buildWaveSongIdentity(seed) : null;
        const candidates = seed
          ? fetched.filter(
              (track) =>
                recordingKey(track) !== recordingKey(seed) &&
                !(
                  seedSong &&
                  areSameWaveSong(seedSong, buildWaveSongIdentity(track, getWaveArtistNames(seed)))
                ),
            )
          : fetched;
        const excludedByTaste = createTasteTrackExclusionMatcher(readTastePolicy());
        const playable = candidates.filter(
          (track) =>
            matchesWaveSource(track, source) &&
            !isYouTubeItemDisabled(track) &&
            !excludedByTaste(track) &&
            !isWaveDisliked(track) &&
            !isHidden(track),
        );
        const mixArtists = mixSeed ? getWaveArtistNames(mixSeed) : null;
        const openingTracks = mixSeed ? undefined : waveMemory.openingTracks();
        let batch = await resequenceWaveQueueInWorker(
          playable,
          -1,
          mood,
          mixArtists ?? [
            ...profile.familiarArtists,
            ...getWaveArtistNamesBatch(positiveTracks).flat(),
          ],
          session.artistFeedback,
          recentPlayedTracksRef.current,
          waveMemory.rotationTracks(),
          {
            ...musicOptions(mood, positiveTracks, mixSeed),
            openingTracks,
          },
        );
        if (!isCurrent()) return;
        batch = batch.filter((track) => !isWaveDisliked(track) && !isHidden(track));
        const transition =
          kind === 'mix' && seed && !keepCurrent && batch.length
            ? await playback?.prepareWaveMix(seed, controller.signal)
            : undefined;
        if (!isCurrent()) return;
        const current = playingTrack();
        const queue = queueRef.current;
        const index = queueIndexRef.current;
        const currentIndex = current
          ? queueEntryKey(queue[index]) === queueEntryKey(current)
            ? index
            : queue.findIndex((track) => queueEntryKey(track) === queueEntryKey(current))
          : index;
        const upcoming = queue.slice(currentIndex >= 0 ? currentIndex + 1 : Math.max(0, index + 1));
        const preserveUnknown = isWaveActiveRef.current;
        const protectedTracks = upcoming.filter(
          (track) =>
            track.queueEntryRole === 'manual' || (preserveUnknown && !track.queueEntryRole),
        );
        const played = waveMemory.playedTracks();
        const boundary = createWaveShowMatcher([
          ...(kind === 'station' ? [] : protectedTracks),
          ...played,
          ...(current ? [current] : []),
        ]);
        const latestTasteExclusion = createTasteTrackExclusionMatcher(readTastePolicy());
        batch = batch.filter(
          (track) =>
            boundary(track, undefined, true) < 0 &&
            !latestTasteExclusion(track) &&
            !isWaveDisliked(track) &&
            !isHidden(track),
        );
        if (kind === 'mix' && !keepCurrent && !transition && batch.length)
          throw Error('Wave mix seed could not be prepared');
        if (batch.length) {
          const anchor = transition ? seed : kind !== 'station' ? current : undefined;
          batch = personalWave.rotate(
            batch,
            mood,
            anchor ? [...played.slice(-4), anchor] : played,
            openingTracks,
            anchor ? upcoming : [],
            preserveUnknown,
          );
          PlaybackLogger.info('[Wave:Batch]', {
            ...waveBatchStats(mood, source, startedAt, fetched.length, batch),
            reason: kind,
          });
          if (!batch.length) {
            if (isCurrent()) emitToast(t('Нет доступных треков'), 'info', 3500);
            return;
          }
          const recommendations = attributeWaveBatch(
            batch.map((track): Track => ({
              ...track,
              queueEntryRole: 'wave',
              queueOrigin: { kind: 'wave' },
            })),
            mood,
            profile.familiarArtists,
            undefined,
            undefined,
            {
              source,
              revision: options.tasteRevision,
              startedAt: kind === 'station' ? startedAt : undefined,
            },
          );
          const activate = () => {
            if (!mixSeed && seedTrack && eligibleTaste(seedTrack) && !isWaveDisliked(seedTrack))
              waveSession(mood).positiveTracks = rememberPositiveWaveTrack(
                waveSession(mood).positiveTracks,
                seedTrack,
              );
            if (kind === 'station' || (kind === 'mix' && !keepCurrent))
              lastFeedbackTrackRef.current = null;
            if (kind !== 'mood' || mood !== waveMoodRef.current) refreshPolicy.reset();
            waveMemory.recordOffered(recommendations, !mixSeed);
            waveMoodRef.current = mood;
            mixSeedRef.current = mixSeed && !isWaveDisliked(mixSeed) ? mixSeed : null;
            updateWaveSource(source);
            resetWaveQueueModes();
            isWaveActiveRef.current = true;
            setIsWaveActive(true);
            finishStart();
            PlaybackLogger.info(
              `[Wave:Start] mode=${kind}, mood=${mood}, tracks=${recommendations.length}, artists=${new Set(getWaveArtistNamesBatch(recommendations).flat()).size}`,
            );
          };
          if (transition && seed) {
            const next = [
              createQueueEntry({ ...seed, queueEntryRole: 'manual' } satisfies Track),
              ...mergeWaveUpcoming(upcoming, recommendations, preserveUnknown),
            ];
            if (!transition(next, activate)) throw Error('Wave mix seed is no longer ready');
          } else if (kind !== 'station' && current) {
            const prefix =
              currentIndex >= 0
                ? queue.slice(0, currentIndex + 1)
                : [...queue.slice(0, Math.max(0, index + 1)), current];
            activate();
            setQueue([...prefix, ...mergeWaveUpcoming(upcoming, recommendations, preserveUnknown)]);
            setQueueIndex(prefix.length - 1);
            playback?.refreshWaveContinuation(isMix ? mood : undefined);
          } else {
            activate();
            playTrackRef.current?.(recommendations[0], recommendations, true);
          }
        } else {
          PlaybackLogger.warn('[Wave:Batch]', {
            mood,
            source,
            reason: kind,
            status: fetched.length ? 'filtered' : 'empty',
            elapsedMs: Date.now() - startedAt,
            fetched: fetched.length,
            accepted: 0,
          });
          emitToast(
            isMix
              ? t('Не удалось загрузить микс по треку.')
              : kind === 'mood'
                ? t('Не удалось сменить настроение Моей волны.')
                : 'Не удалось загрузить треки для Моей волны. Попробуйте еще раз.',
            'error',
            4000,
          );
        }
      } catch (e) {
        if (!controller.signal.aborted) {
          PlaybackLogger.warn('[Wave:Batch]', {
            mood,
            source: intent.source,
            reason: kind,
            status: 'failed',
            elapsedMs: Date.now() - startedAt,
          });
          console.error('Error starting wave:', e);
        }
        if (isCurrent()) {
          emitToast(
            isMix
              ? t('Не удалось загрузить микс по треку.')
              : kind === 'mood'
                ? t('Не удалось сменить настроение Моей волны.')
                : 'Не удалось запустить Мою волну: ' +
                  (e instanceof Error ? e.message : 'ошибка расчёта или загрузки'),
            'error',
            4000,
          );
        }
      } finally {
        if (kind === 'mix') controller.abort();
        if (reqId === requests.version && requests.start === intent) finishStart();
        requests.release(controller);
      }
    },
    [
      requests,
      playTrackRef,
      waveMemory,
      applyTasteProfile,
      preferences,
      refreshWaveSession,
      musicOptions,
      updateWaveSource,
      waveSession,
      refreshPolicy,
      waveSearchOptions,
      profile,
      isWaveDisliked,
      queueRef,
      queueIndexRef,
      setQueue,
      setQueueIndex,
      wavePlaybackRef,
      resetWaveQueueModes,
      eligibleTaste,
      eligibleSeed,
      isHidden,
      waveSessions,
    ],
  );

  const requestWave = useCallback(
    (
      kind: WaveRequestKind,
      mood: WaveMood,
      seed?: Track,
      source = requests.start?.source ?? waveSourceRef.current,
    ) => {
      const pending = prepareWave(kind, mood, seed, source);
      requests.waitForStart(pending);
      return pending;
    },
    [requests, prepareWave],
  );

  const startWave = useCallback(
    (mood: WaveMood = 'default', seed?: Track, source?: MusicSource) =>
      requestWave('station', mood, seed, source),
    [requestWave],
  );

  const startTrackMix = useCallback(
    (track: Track) => {
      const source = requests.start?.source ?? waveSourceRef.current;
      const mixSource = matchesWaveSource(track, source)
        ? source
        : normalizeWaveSource(normalizeWaveSeed(track)?.source);
      return requestWave('mix', 'default', track, mixSource);
    },
    [requests, requestWave],
  );

  const changeWaveMood = useCallback(
    (mood: WaveMood) => {
      if (
        isWaveActiveRef.current &&
        mood === waveMoodRef.current &&
        !requests.start &&
        !mixSeedRef.current
      )
        return Promise.resolve();
      return requestWave(isWaveActiveRef.current ? 'mood' : 'station', mood);
    },
    [requests, requestWave],
  );

  const setWaveSource = useCallback(
    (value: MusicSource) => {
      const source = normalizeWaveSource(value);
      const intent = requests.start;
      if (intent) {
        if (source === intent.source) return;
        if (intent.sent) void requestWave(intent.kind, intent.mood, intent.seed, source);
        else {
          intent.source = source;
          setWaveSourceState(source);
        }
        return;
      }
      if (source === waveSourceRef.current) return;
      if (!isWaveActiveRef.current) updateWaveSource(source);
      else if (mixSeedRef.current)
        void requestWave('mixSource', waveMoodRef.current, mixSeedRef.current, source);
      else void startWave(waveMoodRef.current, undefined, source);
    },
    [requests, requestWave, startWave, updateWaveSource],
  );

  const stopWave = useCallback(() => {
    requests.cancel();
    mixSeedRef.current = null;
    refreshPolicy.reset();
    waveSessions.clearHiddenArtists();
    setWaveHiddenArtists(waveSessions.hiddenArtists());
    setWaveMood(waveMoodRef.current);
    setWaveSourceState(waveSourceRef.current);
    setIsWaveStarting(false);
    isWaveStartingRef.current = false;
    setIsWaveActive(false);
    isWaveActiveRef.current = false;
  }, [requests, refreshPolicy, waveSessions]);

  useEffect(() => {
    const refresh = () => {
      if (!isWaveActiveRef.current) return;
      const queue = queueRef.current;
      const next = queue.filter(
        (track, i) =>
          i <= queueIndexRef.current ||
          track.queueEntryRole !== 'wave' ||
          personalWave.allowed(track, waveMoodRef.current),
      );
      if (next.length !== queue.length) {
        reorderVersionRef.current++;
        setQueue(next);
        wavePlaybackRef.current?.refreshWaveContinuation();
        void fetchWaveTracks('refill');
      }
    };
    window.addEventListener('soso:wave-rule', refresh);
    return () => window.removeEventListener('soso:wave-rule', refresh);
  }, [queueRef, queueIndexRef, setQueue, wavePlaybackRef, fetchWaveTracks]);

  const previousTasteRevision = useRef(policy.revision);
  useEffect(() => {
    const previous = previousTasteRevision.current;
    previousTasteRevision.current = policy.revision;
    if (previous === policy.revision || previous < 0 || policy.revision < 0) return;
    waveSessions.clearFeedback();
    personalWave.configure([], policy.revision);
    preferences.clearObservations();
    refreshPolicy.reset();
    lastFeedbackTrackRef.current = null;
    profile.clearTaste();
    const wasStarting = requests.start !== null;
    requests.cancel();
    if (wasStarting) {
      isWaveStartingRef.current = false;
      setIsWaveStarting(false);
      setWaveMood(waveMoodRef.current);
      setWaveSourceState(waveSourceRef.current);
    }
    if (isWaveActiveRef.current) {
      const excludedByTaste = createTasteTrackExclusionMatcher(readTastePolicy());
      if (mixSeedRef.current && excludedByTaste(mixSeedRef.current)) mixSeedRef.current = null;
      const queue = queueRef.current;
      const next = queue.filter(
        (track, index) =>
          index <= queueIndexRef.current ||
          track.queueEntryRole !== 'wave' ||
          !excludedByTaste(track),
      );
      if (next.length !== queue.length) {
        setQueue(next);
        wavePlaybackRef.current?.refreshWaveContinuation();
      }
    }
    let disposed = false;
    void platformBridge
      .getTasteProfile(false, true)
      .then((data) => {
        if (disposed || data.revision !== readTastePolicy().revision) return;
        applyTasteProfile(data);
        if (isWaveActiveRef.current) void fetchWaveTracks('refill');
      })
      .catch(() => {});
    return () => {
      disposed = true;
    };
  }, [
    policy.revision,
    profile,
    requests,
    applyTasteProfile,
    eligibleTaste,
    waveSessions,
    preferences,
    refreshPolicy,
    fetchWaveTracks,
    queueRef,
    queueIndexRef,
    setQueue,
    wavePlaybackRef,
  ]);

  return {
    isWaveActive,
    isWaveStarting,
    isWaveStartingRef,
    setIsWaveActive,
    isWaveActiveRef,
    waveMood,
    waveSource,
    waveHiddenArtists,
    waveSearchOptions,
    setWaveSource,
    setWaveMood,
    waveMoodRef,
    isFetchingMoreWaveRef: requests.fetching,
    startWave,
    startTrackMix,
    changeWaveMood,
    hideWaveArtist,
    unhideWaveArtist,
    stopWave,
    fetchMoreWaveTracks,
    recordWavePlayback,
    personalListen: (track: Track, kind: 'return' | 'listen') => {
      if (eligibleTaste(track)) personalWave.remember(track, kind, readTastePolicy().revision);
    },
    observeWavePlayback,
    observeWaveQuality,
    handleWaveDislike,
    handleWaveUndislike,
    handleWaveLike,
  };
}
