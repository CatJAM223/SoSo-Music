import { recordingKey } from '../types/musicDomain.ts';
import {
  attributeWaveBatch,
  logWaveQuality,
  markWaveDislike,
  markWaveLike,
  type WaveQualityEvent,
} from '../services/waveQuality.ts';
import {
  createWaveLearning,
  loadWaveNovelty,
  saveWaveNovelty,
  wavePolicyEnabled,
} from '../services/waveLearning.ts';
import type { WaveNovelty } from '../types/wavePolicy.ts';
import {
  matchesWaveSource,
  normalizeWaveSource,
  readWaveSource,
  saveWaveSource,
} from '../services/waveSource.ts';
import { readTastePolicy, refreshTastePolicy, useTastePolicy } from './useTastePolicy.ts';
import { createTasteTrackExclusionMatcher, isTasteEligible } from '../utils/tastePolicy.ts';
import { createWavePreferences } from '../services/wavePreferences.ts';
import { createWaveSessionState } from '../services/waveSession.ts';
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
import { matchesDislikedWaveTrack, mergeWaveUpcoming } from '../utils/waveQueue.ts';
import { createQueueEntry, queueEntryKey } from '../utils/queueEntry.ts';
import { beginPlaybackIntent } from '../utils/playbackIntent.ts';
import { resequenceWaveQueueInWorker, disposeWaveWorker } from '../compute/waveWorkerClient.ts';
import {
  areSameWaveSong,
  buildWaveSongIdentity,
  createWaveShowMatcher,
  getWaveArtistKeys,
  getWaveArtistNames,
  hasHiddenWaveArtist,
} from '../utils/waveIdentity.ts';
import { PlaybackLogger } from '../services/playbackLogger.ts';
import { createWaveMemory } from '../services/waveMemory.ts';
import { waveExclusionKey, waveExclusions } from '../utils/waveHistoryLimits.ts';
import { t } from '../i18n/locale.ts';
import { normalizeWaveSeed, waveFamiliarArtists } from '../utils/waveRecommendations.ts';
import {
  decayWaveArtistFeedback,
  getWavePlaybackFeedback,
  rememberPositiveWaveTrack,
  rememberWaveArtistFeedback,
  reconcileWavePositiveFeedback,
} from '../utils/waveFeedback.ts';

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
    prepareWaveMix: (
      track: Track,
      signal: AbortSignal,
    ) => Promise<((queue: Track[], activate: () => void) => boolean) | null>;
    refreshWaveContinuation: (adoptMood?: WaveMood) => void;
  } | null>;
  resetWaveQueueModes: () => void;
}

type WaveRequestKind = 'station' | 'mix' | 'mood';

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
  const [adaptiveWave] = useState(wavePolicyEnabled);
  const [fullRefreshTrial] = useState(fullWaveRefreshEnabled);
  const [waveNovelty, setWaveNoveltyState] = useState(loadWaveNovelty);
  const noveltyRef = useRef(waveNovelty);
  const [learning] = useState(() => (adaptiveWave ? createWaveLearning() : undefined));
  useEffect(() => {
    if (!learning) return;
    window.addEventListener('pagehide', learning.flush);
    return () => {
      window.removeEventListener('pagehide', learning.flush);
      learning.flush();
    };
  }, [learning]);
  const observeWaveQuality = useCallback(
    (track: Track, event: WaveQualityEvent) => {
      if (
        learning &&
        (event.event === 'started' ||
          event.event === 'outcome' ||
          event.event === 'liked' ||
          event.event === 'disliked') &&
        isTasteEligible(track, readTastePolicy())
      ) {
        learning.observe(event, readTastePolicy().revision);
      }
    },
    [learning],
  );
  const waveSearchOptions = useCallback(
    (mood: WaveMood, source: MusicSource) => {
      const tasteRevision = readTastePolicy().revision;
      return {
        tasteRevision,
        novelty: adaptiveWave ? noveltyRef.current : undefined,
        methodScores: learning?.scores(mood, source, tasteRevision),
      };
    },
    [adaptiveWave, learning],
  );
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
  const isFetchingMoreWaveRef = useRef<boolean>(false);
  const waveRequestIdRef = useRef<number>(0);
  const isWaveStartingRef = useRef(false);
  const waveStartRef = useRef<{
    kind: WaveRequestKind;
    mood: WaveMood;
    seed?: Track;
    source: MusicSource;
    sent: boolean;
    wait?: Promise<void>;
  } | null>(null);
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
  const tasteTracksRef = useRef<Track[]>([]);
  const familiarArtistsRef = useRef<string[]>([]);
  const memoryRef = useRef<ReturnType<typeof createWaveMemory> | null>(null);
  if (!memoryRef.current) memoryRef.current = createWaveMemory();
  const waveMemory = memoryRef.current;
  const recentPlayedTracksRef = useRef<Track[]>([]);
  const knownRecordingsRef = useRef<Set<string> | null>(null);
  const lastFeedbackTrackRef = useRef<string | null>(null);
  const waveFetchPromiseRef = useRef<Promise<void> | null>(null);
  const waveControllerRef = useRef<AbortController | null>(null);
  const waveRefreshPendingRef = useRef(false);
  const requestDislikes = useRef(
    new Map<string, { id: Track['id']; title: string; artist: string; recordingId: string }>(),
  );
  const isWaveDisliked = useCallback(
    (track: Track) =>
      Array.from(requestDislikes.current.values()).some((disliked) =>
        matchesDislikedWaveTrack(track, disliked),
      ),
    [],
  );
  const handleWaveUndislike = useCallback((id: string | number) => {
    requestDislikes.current.delete(String(id));
  }, []);

  const preferencesRef = useRef<ReturnType<typeof createWavePreferences> | null>(null);
  if (!preferencesRef.current) preferencesRef.current = createWavePreferences();
  const preferences = preferencesRef.current;
  const refreshWaveSession = useCallback(() => {
    if (!preferences.touchSession()) return;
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
      novelty: adaptiveWave ? noveltyRef.current : undefined,
      tasteTracks: mixSeed ? [mixSeed] : tasteTracksRef.current.filter(eligibleTaste),
      positiveTracks: mixSeed ? [mixSeed] : positive,
      skippedTracks: waveSession(mood).skippedTracks,
      learnedTracks: mixSeed ? [] : preferences.learnedTracks(eligibleTaste),
      discoveryAdjustment: mixSeed ? 0 : preferences.discoveryAdjustment(mood),
    }),
    [preferences, waveSession, adaptiveWave, eligibleTaste],
  );
  const isNovelTrack = useCallback((track: Track): number => {
    const id = recordingKey(track);
    if (
      knownRecordingsRef.current?.has(id) ||
      tasteTracksRef.current.some((known) => recordingKey(known) === id)
    )
      return 0;
    const familiar = new Set(
      familiarArtistsRef.current.flatMap((name) => getWaveArtistKeys({ artist: name })),
    );
    return getWaveArtistKeys(track).some((artist) => familiar.has(artist)) ? 0.5 : 1;
  }, []);

  const reorderVersionRef = useRef(0);
  const noveltyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(
    () => () => {
      clearTimeout(noveltyTimerRef.current);
      reorderVersionRef.current++;
      disposeWaveWorker();
    },
    [],
  );
  const reorderPending = useCallback(
    async (preserveNext: boolean): Promise<Track[] | null> => {
      const version = ++reorderVersionRef.current;
      const request = waveRequestIdRef.current;
      const mood = waveMoodRef.current;
      const mixSeed = mixSeedRef.current;
      // Navigation can change the preserved prefix during computation. Rebase on the latest queue.
      for (let attempt = 0; attempt < 3; attempt++) {
        const original = queueRef.current,
          index = queueIndexRef.current;
        const next = await resequenceWaveQueueInWorker(
          original,
          preserveNext
            ? Math.max(
                Math.min(index + 1, original.length - 1),
                availableQueueIndex(original, index + 1, 1, false),
              )
            : index,
          mood,
          mixSeed
            ? getWaveArtistNames(mixSeed)
            : [
                ...familiarArtistsRef.current,
                ...waveSession().positiveTracks.flatMap(getWaveArtistNames),
              ],
          waveSession().artistFeedback,
          recentPlayedTracksRef.current,
          [],
          { ...musicOptions(), protectQueueEntries: true },
        );
        if (
          version !== reorderVersionRef.current ||
          request !== waveRequestIdRef.current ||
          mood !== waveMoodRef.current ||
          !isWaveActiveRef.current ||
          isWaveStartingRef.current
        )
          return null;
        if (queueRef.current !== original || queueIndexRef.current !== index) continue;
        const excludedByTaste = createTasteTrackExclusionMatcher(readTastePolicy());
        const visible = next.filter(
          (track, position) =>
            position <= index ||
            track.queueEntryRole !== 'wave' ||
            (!isHidden(track) && !excludedByTaste(track)),
        );
        setQueue(visible);
        return visible;
      }
      return null;
    },
    [queueRef, queueIndexRef, setQueue, waveSession, musicOptions, isHidden],
  );
  const logReorderError = useCallback((error: unknown) => {
    if (!(error instanceof DOMException && error.name === 'AbortError'))
      PlaybackLogger.warn(
        '[Wave:Compute] ' + (error instanceof Error ? error.message : String(error)),
      );
  }, []);
  const setWaveNovelty = useCallback(
    (value: WaveNovelty) => {
      if (!adaptiveWave || value === noveltyRef.current) return;
      noveltyRef.current = value;
      setWaveNoveltyState(value);
      saveWaveNovelty(value);
      if (isWaveActiveRef.current && !isWaveStartingRef.current) {
        reorderVersionRef.current++;
        clearTimeout(noveltyTimerRef.current);
        noveltyTimerRef.current = setTimeout(() => {
          noveltyTimerRef.current = undefined;
          if (isWaveActiveRef.current && !isWaveStartingRef.current)
            void reorderPending(true).catch(logReorderError);
        }, 120);
      }
    },
    [adaptiveWave, reorderPending, logReorderError],
  );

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
      for (let opening = waveStartRef.current; opening; opening = waveStartRef.current) {
        if (!opening.wait) return;
        waitedForOpening = true;
        await opening.wait;
        if (waveStartRef.current === opening) return;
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
      if (waveFetchPromiseRef.current) {
        if (kind === 'refresh') {
          waveRefreshPendingRef.current = true;
          waveControllerRef.current?.abort();
        }
        return waveFetchPromiseRef.current;
      }
      isFetchingMoreWaveRef.current = true;
      const requestId = waveRequestIdRef.current;
      const mood = waveMoodRef.current;
      const source = waveSourceRef.current;
      const mixSeed = mixSeedRef.current;
      const isCurrent = () =>
        isWaveActiveRef.current &&
        !isWaveStartingRef.current &&
        requestId === waveRequestIdRef.current &&
        mood === waveMoodRef.current &&
        source === waveSourceRef.current;
      const request = (async () => {
        let batchKind = kind;
        do {
          if (!isCurrent()) return;
          waveRefreshPendingRef.current = false;
          const controller = new AbortController();
          requestDislikes.current.clear();
          waveControllerRef.current = controller;
          try {
            recentPlayedTracksRef.current = waveMemory.playedTracks();
            const session = waveSession(mood);
            const adjustment = preferences.discoveryAdjustment(mood);
            const options = waveSearchOptions(mood, source);
            if (mixSeed && !eligibleTaste(mixSeed)) return;
            const more = await platformBridge.getWaveBatch(
              mood,
              mixSeed
                ? [mixSeed]
                : [
                    ...session.positiveTracks,
                    ...preferences.learnedTracks(eligibleTaste).slice(0, 6),
                  ],
              waveExclusions(
                queueRef.current,
                queueIndexRef.current,
                recentPlayedTracksRef.current,
                mixSeed ?? undefined,
              ),
              {
                ...options,
                source,
                mixSeedId: mixSeed ? String(mixSeed.id) : undefined,
                tasteTracks: tasteTracksRef.current,
                recentTracks: recentPlayedTracksRef.current,
                offeredTracks: waveMemory.offeredTracks(),
                artistFeedback: Object.fromEntries(session.artistFeedback),
                learnedTracks: preferences.learnedTracks(eligibleTaste),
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
            let acceptedCount = 0;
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
                ...familiarArtistsRef.current,
                ...(more || []).flatMap(getWaveArtistNames),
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
                        ...familiarArtistsRef.current,
                        ...waveSession(mood).positiveTracks.flatMap(getWaveArtistNames),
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
                  !isWaveDisliked(track) && !isHidden(track) && !excludedByTaste(track);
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
                const accepted = combined.filter((track) => added.has(track));
                const attributed = attributeWaveBatch(
                  accepted,
                  mood,
                  familiarArtistsRef.current,
                  undefined,
                  accepted.map((track) => combined.indexOf(track) - queueIndexRef.current - 1),
                  { source, revision: options.tasteRevision, enabled: adaptiveWave },
                );
                const byTrack = new Map(accepted.map((track, index) => [track, attributed[index]]));
                for (let i = 0; i < combined.length; i++)
                  combined[i] = byTrack.get(combined[i]) || combined[i];
                waveMemory.recordOffered(attributed);
                setQueue(combined);
                acceptedCount = accepted.length;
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
                acceptedCount +
                ', pending=' +
                (queueRef.current.length - queueIndexRef.current - 1) +
                ', artistsNext25=' +
                new Set(pending.flatMap(getWaveArtistNames)).size,
            );
          } catch (error) {
            if (!controller.signal.aborted) {
              PlaybackLogger.warn(
                '[Wave:Batch] mood=' +
                  mood +
                  ', reason=' +
                  batchKind +
                  ', status=failed; queue retained',
              );
              console.error('Error fetching wave tracks:', error);
            }
          } finally {
            if (waveControllerRef.current === controller) waveControllerRef.current = null;
          }
          batchKind = 'refresh';
        } while (isCurrent() && waveRefreshPendingRef.current);
      })();
      waveFetchPromiseRef.current = request;
      try {
        await request;
      } finally {
        if (waveFetchPromiseRef.current === request) {
          waveFetchPromiseRef.current = null;
          waveRefreshPendingRef.current = false;
          isFetchingMoreWaveRef.current = false;
        }
      }
    },
    [
      queueIndexRef,
      queueRef,
      setQueue,
      waveMemory,
      preferences,
      refreshWaveSession,
      musicOptions,
      waveSession,
      adaptiveWave,
      waveSearchOptions,
      isWaveDisliked,
      isHidden,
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
        activeMood && refreshPolicy.observe(track.id, playedSeconds, durationSeconds, reason);
      const occurrence = queueEntryKey(track) ?? String(track.id);
      waveMemory.recordPlayback(track, playedSeconds, lastFeedbackTrackRef.current !== occurrence);
      recentPlayedTracksRef.current = waveMemory.playedTracks();
      if (lastFeedbackTrackRef.current === occurrence) return;
      lastFeedbackTrackRef.current = occurrence;
      const artists = getWaveArtistKeys(track, queueRef.current.flatMap(getWaveArtistNames));
      if (!artists.length) {
        if (refresh) void fetchWaveTracks('refresh');
        return;
      }
      const session = waveSession(mood);
      const feedback = session.artistFeedback;
      const reaction = getWavePlaybackFeedback(playedSeconds, durationSeconds, reason, mood);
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
    },
    [
      reorderPending,
      logReorderError,
      queueIndexRef,
      queueRef,
      setQueue,
      waveMemory,
      preferences,
      refreshWaveSession,
      musicOptions,
      isNovelTrack,
      waveSession,
      refreshPolicy,
      fetchWaveTracks,
    ],
  );

  const handleWaveDislike = useCallback(
    (track: Track) => {
      const disliked = {
        id: track.id,
        title: track.title,
        artist: track.artist?.name || '',
        recordingId: recordingKey(track),
      };
      if (waveControllerRef.current) requestDislikes.current.set(String(track.id), disliked);
      markWaveDislike(track, (event) => {
        logWaveQuality(event);
        observeWaveQuality(track, event);
      });
      if (!isWaveActiveRef.current) return;
      const remaining = queueRef.current.filter(
        (candidate, index) =>
          index <= queueIndexRef.current || !matchesDislikedWaveTrack(candidate, disliked),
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
        getWaveArtistKeys(track, queueRef.current.flatMap(getWaveArtistNames)),
        -0.75,
      );
      waveSession().skippedTracks = rememberPositiveWaveTrack(waveSession().skippedTracks, track);
      waveSession().positiveTracks = waveSession().positiveTracks.filter(
        (candidate) => !matchesDislikedWaveTrack(candidate, disliked),
      );
      const current = queueRef.current[queueIndexRef.current];
      if (current && matchesDislikedWaveTrack(current, disliked)) {
        // The dislike already supplies feedback; the automatic next must not add another reaction.
        lastFeedbackTrackRef.current = queueEntryKey(current) ?? String(current.id);
        // The audio observer records actual listening; clicking dislike alone is not playback.
      }
      void reorderPending(false).catch(logReorderError);
    },
    [
      reorderPending,
      logReorderError,
      queueIndexRef,
      queueRef,
      setQueue,
      preferences,
      refreshWaveSession,
      musicOptions,
      isNovelTrack,
      waveSession,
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
      preferences.record(track, 1, isNovelTrack(track), 'like', waveMoodRef.current);
      refreshPolicy.accept();
      const feedback = waveSession().artistFeedback;
      rememberWaveArtistFeedback(
        feedback,
        getWaveArtistKeys(track, queueRef.current.flatMap(getWaveArtistNames)),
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
      queueIndexRef,
      queueRef,
      setQueue,
      preferences,
      refreshWaveSession,
      musicOptions,
      isNovelTrack,
      waveSession,
      refreshPolicy,
      observeWaveQuality,
    ],
  );

  useEffect(
    () => () => {
      waveRequestIdRef.current++;
      waveStartRef.current = null;
      waveControllerRef.current?.abort();
      waveControllerRef.current = null;
      waveFetchPromiseRef.current = null;
      waveRefreshPendingRef.current = false;
      refreshPolicy.reset();
      waveSessions.clear();
      isFetchingMoreWaveRef.current = false;
    },
    [refreshPolicy, waveSessions],
  );

  const prepareWave = useCallback(
    async (
      kind: WaveRequestKind,
      mood: WaveMood,
      seed: Track | undefined,
      requestedSource: MusicSource,
    ) => {
      // Own the intent and detach old bookkeeping before the asynchronous policy preflight.
      const reqId = ++waveRequestIdRef.current;
      waveControllerRef.current?.abort();
      const controller = new AbortController();
      const intent = {
        kind,
        mood,
        seed,
        source: normalizeWaveSource(requestedSource),
        sent: false,
      };
      const playback = wavePlaybackRef.current;
      const playingTrack = () =>
        playback ? playback.currentTrackRef.current : queueRef.current[queueIndexRef.current];
      const openingTrack = playingTrack();
      const keepCurrent =
        kind === 'mix' && seed && openingTrack && recordingKey(seed) === recordingKey(openingTrack);
      const ownsPlayback =
        kind === 'mix'
          ? beginPlaybackIntent(() => {
              if (!keepCurrent) controller.abort();
            })
          : undefined;
      const isCurrent = () =>
        reqId === waveRequestIdRef.current &&
        !controller.signal.aborted &&
        (kind !== 'mix' ||
          (queueEntryKey(openingTrack ?? undefined) ===
            queueEntryKey(playingTrack() ?? undefined) &&
            (keepCurrent || ownsPlayback?.())));
      waveStartRef.current = intent;
      requestDislikes.current.clear();
      waveControllerRef.current = controller;
      waveFetchPromiseRef.current = null;
      waveRefreshPendingRef.current = false;
      isFetchingMoreWaveRef.current = false;
      isWaveStartingRef.current = kind === 'station';
      setIsWaveStarting(kind === 'station' || (kind === 'mix' && !isWaveActiveRef.current));
      setWaveMood(mood);
      setWaveSourceState(intent.source);
      const finishStart = () => {
        waveStartRef.current = null;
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
        const seedTrack = seed && eligibleTaste(seed) ? seed : undefined;
        const mixSeed = kind === 'mix' && seedTrack ? normalizeWaveSeed(seedTrack) : null;
        if (kind === 'mix' && !mixSeed) {
          emitToast(t('Этот трек исключён из рекомендаций.'), 'warning', 4000);
          return;
        }
        refreshWaveSession();
        recentPlayedTracksRef.current = waveMemory.playedTracks();
        const session = waveSession(mood);
        const positiveTracks = seedTrack
          ? rememberPositiveWaveTrack(session.positiveTracks, seedTrack)
          : session.positiveTracks;
        const profile = await Promise.allSettled([platformBridge.getTasteProfile()]);
        if (!isCurrent()) return;
        const currentProfile = profile[0];
        const data =
          currentProfile.status === 'fulfilled' &&
          currentProfile.value.revision === readTastePolicy().revision
            ? currentProfile.value
            : { likes: [], artists: [], waveSeeds: [] as Track[] };
        tasteTracksRef.current = (data.waveSeeds || data.likes)
          .map(normalizeWaveSeed)
          .filter((track): track is Track => Boolean(track && eligibleTaste(track)))
          .slice(0, 54)
          .map((track) => ({ ...track, waveSeedWeight: track.waveSeedWeight ?? 2 }));
        familiarArtistsRef.current = waveFamiliarArtists(
          data.likes,
          data.artists,
          preferences.learnedTracks(eligibleTaste),
        );
        const source = intent.source;
        intent.sent = true;
        const options = waveSearchOptions(mood, source);
        const fetched = await platformBridge.getWaveBatch(
          mood,
          seedTrack
            ? [mixSeed ?? seedTrack]
            : [...positiveTracks, ...preferences.learnedTracks(eligibleTaste).slice(0, 6)],
          kind === 'station'
            ? waveExclusions(
                openingTrack ? [openingTrack] : [],
                0,
                recentPlayedTracksRef.current,
                seed,
              )
            : waveExclusions(
                queueRef.current,
                queueIndexRef.current,
                recentPlayedTracksRef.current,
                seed,
              ),
          {
            ...options,
            source,
            mixSeedId: mixSeed ? String(mixSeed.id) : undefined,
            tasteTracks: tasteTracksRef.current,
            recentTracks: recentPlayedTracksRef.current,
            offeredTracks: waveMemory.offeredTracks(),
            artistFeedback: Object.fromEntries(session.artistFeedback),
            learnedTracks: preferences.learnedTracks(eligibleTaste),
            discoveryAdjustment: preferences.discoveryAdjustment(mood),
            positiveTracks,
            skippedTracks: session.skippedTracks,
            hiddenArtistKeys: waveSessions.hiddenKeys(),
          },
          controller.signal,
        );
        if (!isCurrent()) return;
        knownRecordingsRef.current = new Set(recentPlayedTracksRef.current.map(recordingKey));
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
        const rank = () =>
          resequenceWaveQueueInWorker(
            playable,
            -1,
            mood,
            mixArtists ?? [
              ...familiarArtistsRef.current,
              ...positiveTracks.flatMap(getWaveArtistNames),
            ],
            session.artistFeedback,
            recentPlayedTracksRef.current,
            waveMemory.offeredTracks(),
            musicOptions(mood, positiveTracks, mixSeed),
          );
        const requestedNovelty = noveltyRef.current;
        let batch = await rank();
        if (!isCurrent()) return;
        if (requestedNovelty !== noveltyRef.current) batch = await rank();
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
        const boundary = createWaveShowMatcher([
          ...(kind === 'station' ? [] : protectedTracks),
          ...waveMemory.playedTracks(),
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
          const recommendations = attributeWaveBatch(
            batch.map((track): Track => ({
              ...track,
              queueEntryRole: 'wave',
              queueOrigin: { kind: 'wave' },
            })),
            mood,
            familiarArtistsRef.current,
            undefined,
            undefined,
            {
              source,
              revision: options.tasteRevision,
              enabled: adaptiveWave,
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
            waveMemory.recordOffered(recommendations);
            waveMoodRef.current = mood;
            mixSeedRef.current = mixSeed;
            updateWaveSource(source);
            resetWaveQueueModes();
            isWaveActiveRef.current = true;
            setIsWaveActive(true);
            finishStart();
            PlaybackLogger.info(
              `[Wave:Start] mode=${kind}, mood=${mood}, tracks=${recommendations.length}, artists=${new Set(recommendations.flatMap(getWaveArtistNames)).size}`,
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
            playback?.refreshWaveContinuation(keepCurrent ? mood : undefined);
          } else {
            activate();
            playTrackRef.current?.(recommendations[0], recommendations, true);
          }
        } else {
          emitToast(
            kind === 'mix'
              ? t('Не удалось загрузить микс по треку.')
              : kind === 'mood'
                ? t('Не удалось сменить настроение Моей волны.')
                : 'Не удалось загрузить треки для Моей волны. Попробуйте еще раз.',
            'error',
            4000,
          );
        }
      } catch (e) {
        if (!controller.signal.aborted) console.error('Error starting wave:', e);
        if (isCurrent()) {
          emitToast(
            kind === 'mix'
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
        if (reqId === waveRequestIdRef.current && waveStartRef.current === intent) finishStart();
        if (waveControllerRef.current === controller) waveControllerRef.current = null;
      }
    },
    [
      playTrackRef,
      waveMemory,
      preferences,
      refreshWaveSession,
      musicOptions,
      updateWaveSource,
      waveSession,
      refreshPolicy,
      adaptiveWave,
      waveSearchOptions,
      isWaveDisliked,
      queueRef,
      queueIndexRef,
      setQueue,
      setQueueIndex,
      wavePlaybackRef,
      resetWaveQueueModes,
      eligibleTaste,
      isHidden,
      waveSessions,
    ],
  );

  const requestWave = useCallback(
    (
      kind: WaveRequestKind,
      mood: WaveMood,
      seed?: Track,
      source = waveStartRef.current?.source ?? waveSourceRef.current,
    ) => {
      const pending = prepareWave(kind, mood, seed, source);
      const opening = waveStartRef.current;
      const signal = waveControllerRef.current?.signal;
      if (opening && signal) {
        opening.wait = new Promise<void>((resolve) => {
          const finish = () => {
            signal.removeEventListener('abort', finish);
            resolve();
          };
          signal.addEventListener('abort', finish, { once: true });
          void pending.then(finish, finish);
        });
      }
      return pending;
    },
    [prepareWave],
  );

  const startWave = useCallback(
    (mood: WaveMood = 'default', seed?: Track, source?: MusicSource) =>
      requestWave('station', mood, seed, source),
    [requestWave],
  );

  const startTrackMix = useCallback(
    (track: Track) => {
      const source = waveStartRef.current?.source ?? waveSourceRef.current;
      const mixSource = matchesWaveSource(track, source)
        ? source
        : normalizeWaveSource(normalizeWaveSeed(track)?.source);
      return requestWave('mix', 'default', track, mixSource);
    },
    [requestWave],
  );

  const changeWaveMood = useCallback(
    (mood: WaveMood) => {
      if (
        isWaveActiveRef.current &&
        mood === waveMoodRef.current &&
        !waveStartRef.current &&
        !mixSeedRef.current
      )
        return Promise.resolve();
      return requestWave(isWaveActiveRef.current ? 'mood' : 'station', mood);
    },
    [requestWave],
  );

  const setWaveSource = useCallback(
    (value: MusicSource) => {
      const source = normalizeWaveSource(value);
      const intent = waveStartRef.current;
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
      if (isWaveActiveRef.current) void startWave(waveMoodRef.current, undefined, source);
      else updateWaveSource(source);
    },
    [requestWave, startWave, updateWaveSource],
  );

  const stopWave = useCallback(() => {
    waveRequestIdRef.current++;
    waveStartRef.current = null;
    mixSeedRef.current = null;
    waveControllerRef.current?.abort();
    waveControllerRef.current = null;
    waveFetchPromiseRef.current = null;
    waveRefreshPendingRef.current = false;
    refreshPolicy.reset();
    isFetchingMoreWaveRef.current = false;
    waveSessions.clearHiddenArtists();
    setWaveHiddenArtists(waveSessions.hiddenArtists());
    setWaveMood(waveMoodRef.current);
    setWaveSourceState(waveSourceRef.current);
    setIsWaveStarting(false);
    isWaveStartingRef.current = false;
    setIsWaveActive(false);
    isWaveActiveRef.current = false;
  }, [refreshPolicy, waveSessions]);

  const previousTasteRevision = useRef(policy.revision);
  useEffect(() => {
    learning?.sync(policy.revision);
    const previous = previousTasteRevision.current;
    previousTasteRevision.current = policy.revision;
    if (previous === policy.revision || previous < 0 || policy.revision < 0) return;
    waveSessions.clearFeedback();
    preferences.clearObservations();
    refreshPolicy.reset();
    lastFeedbackTrackRef.current = null;
    tasteTracksRef.current = [];
    familiarArtistsRef.current = [];
    waveRequestIdRef.current++;
    const wasStarting = waveStartRef.current !== null;
    waveStartRef.current = null;
    waveControllerRef.current?.abort();
    waveControllerRef.current = null;
    waveFetchPromiseRef.current = null;
    waveRefreshPendingRef.current = false;
    isFetchingMoreWaveRef.current = false;
    if (wasStarting) {
      isWaveStartingRef.current = false;
      setIsWaveStarting(false);
      setWaveMood(waveMoodRef.current);
      setWaveSourceState(waveSourceRef.current);
    }
    if (isWaveActiveRef.current) {
      const excludedByTaste = createTasteTrackExclusionMatcher(readTastePolicy());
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
      .getTasteProfile()
      .then((data) => {
        if (disposed || data.revision !== readTastePolicy().revision) return;
        tasteTracksRef.current = (data.waveSeeds || data.likes)
          .map(normalizeWaveSeed)
          .filter((track): track is Track => Boolean(track && eligibleTaste(track)))
          .slice(0, 54)
          .map((track) => ({ ...track, waveSeedWeight: track.waveSeedWeight ?? 2 }));
        familiarArtistsRef.current = waveFamiliarArtists(
          data.likes,
          data.artists,
          preferences.learnedTracks(eligibleTaste),
        );
        if (isWaveActiveRef.current) void fetchWaveTracks('refill');
      })
      .catch(() => {});
    return () => {
      disposed = true;
    };
  }, [
    policy.revision,
    eligibleTaste,
    waveSessions,
    preferences,
    refreshPolicy,
    fetchWaveTracks,
    queueRef,
    queueIndexRef,
    setQueue,
    wavePlaybackRef,
    adaptiveWave,
    learning,
  ]);

  return {
    isWaveActive,
    isWaveStarting,
    isWaveStartingRef,
    setIsWaveActive,
    isWaveActiveRef,
    waveMood,
    waveSource,
    waveNovelty: adaptiveWave ? waveNovelty : undefined,
    waveHiddenArtists,
    setWaveNovelty,
    waveSearchOptions,
    setWaveSource,
    setWaveMood,
    waveMoodRef,
    isFetchingMoreWaveRef,
    startWave,
    startTrackMix,
    changeWaveMood,
    hideWaveArtist,
    unhideWaveArtist,
    stopWave,
    fetchMoreWaveTracks,
    recordWavePlayback,
    observeWavePlayback,
    observeWaveQuality,
    handleWaveDislike,
    handleWaveUndislike,
    handleWaveLike,
  };
}
