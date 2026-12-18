import { useCallback, useEffect, useState } from 'react';
import { createWaveLearning } from '../services/waveLearning.ts';
import type { WaveQualityEvent } from '../services/waveQuality.ts';
import type { MusicSource, Track, WaveMood } from '../types/index.ts';
import { isTasteEligible } from '../utils/tastePolicy.ts';
import { readTastePolicy } from './useTastePolicy.ts';

export function useWaveLearning(revision: number) {
  const [learning] = useState(() => createWaveLearning());
  useEffect(() => {
    window.addEventListener('pagehide', learning.flush);
    return () => {
      window.removeEventListener('pagehide', learning.flush);
      learning.flush();
    };
  }, [learning]);
  const observeWaveQuality = useCallback(
    (track: Track, event: WaveQualityEvent) => {
      if (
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
        novelty: 'balanced' as const,
        methodScores: learning.scores(mood, source, tasteRevision),
      };
    },
    [learning],
  );
  useEffect(() => learning.sync(revision), [learning, revision]);
  return { observeWaveQuality, waveSearchOptions };
}
