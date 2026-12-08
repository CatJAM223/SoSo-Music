import type { LyricsLine } from '../types/index.ts';
import { runJsonCompute } from '../compute/jsonCompute.ts';

export function cleanLyricText(rawText: string): string {
  return runJsonCompute('lyrics', { op: 'clean', text: rawText || '' });
}

export interface KaraokeLine {
  id: string;
  time: number;
  text: string;
  chords?: string;
  isInstrumentalBreak: boolean;
}

export function buildKaraokeLinesWithBreaks(
  lines: readonly (LyricsLine & { chords?: string })[],
): KaraokeLine[] {
  const list: KaraokeLine[] = [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    const previousLine = lines[lineIndex - 1];

    // Line timestamps mark onsets. A gap between onsets says nothing about where singing ends.
    if (lineIndex === 0 && line.time > 7) {
      list.push({
        id: 'break-intro',
        time: 0,
        text: '• • •',
        isInstrumentalBreak: true,
      });
    } else if (
      previousLine?.endTime !== undefined &&
      previousLine.endTime > previousLine.time &&
      previousLine.endTime < line.time
    ) {
      list.push({
        id: `break-${lineIndex}`,
        time: previousLine.endTime,
        text: '• • •',
        isInstrumentalBreak: true,
      });
    }

    list.push({
      id: `lyric-${line.time}-${lineIndex}`,
      time: line.time,
      text: line.text,
      chords: line.chords,
      isInstrumentalBreak: false,
    });
  }
  return list;
}

export function alignLyricsWithChords(
  timedLines: LyricsLine[],
  chordTab: string,
): (LyricsLine & { chords: string })[] {
  if (!timedLines?.length) return [];
  const chords = runJsonCompute<string[]>('lyrics', {
    op: 'chords',
    lines: timedLines.map(({ text }) => text || ''),
    tab: chordTab || '',
  });
  return timedLines.map((line, index) => ({ ...line, chords: chords[index] }));
}
