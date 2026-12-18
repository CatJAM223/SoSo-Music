import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LyricsService,
  getLyricsTitleMatchScore,
  matchChords,
  buildKaraokeLinesWithBreaks,
} from './helpers/lyrics.mjs';
const lrc = '[00:10.00] One\n[00:20.00] Two\n[00:30.00] Three\n[00:40.00] Four';
function segments(line, time) {
  const rows = buildKaraokeLinesWithBreaks(
    time === undefined ? [line] : [line, { time, text: 'next' }],
  );
  return rows.find((r) => !r.isInstrumentalBreak).words;
}

test('Karaoke retains a timed instrumental pause through alignment and chord matching', () => {
  const lines = LyricsService.parseLrc(
    '[00:14.00] One\n[00:16.00]\n[00:18.00]\n[00:30.00] Two\n[00:45.00] Three\n[01:00.00] Four',
  );
  assert.equal(lines.length, 4);
  const shifted = LyricsService.applyAutoAlignment(lines, 100, 103);
  assert.equal(matchChords(shifted, '[ch]C[/ch]\nOne')[0], '[ch]C[/ch]');
  const items = buildKaraokeLinesWithBreaks(shifted);
  assert.deepEqual(
    items.map(({ time, isInstrumentalBreak }) => [time, isInstrumentalBreak]),
    [
      [0, true],
      [17, false],
      [19, true],
      [33, false],
      [48, false],
      [63, false],
    ],
  );
});

test('Enhanced LRC keeps syllables, spaces and repeats through Unicode cleanup and alignment', () => {
  const lines = LyricsService.parseLrc(
    '[offset:+250]\n[00:10][00:20]<00:10>🎵 <00:10.4>ве<00:11>сна<00:12>\n[00:30]Next\n[00:40]End',
  );
  const shifted = LyricsService.applyAutoAlignment(lines, 100, 103);
  const items = buildKaraokeLinesWithBreaks(shifted);
  assert.deepEqual(
    items.slice(1, 3).map((line) => line.time),
    [13.25, 23.25],
  );
  for (const line of items.slice(1, 3)) {
    const parts = line.words;
    assert.deepEqual(
      parts.map(({ word }) => word),
      ['🎵 ', 'ве', 'сна'],
    );
    assert.deepEqual(
      parts.map(({ end }) => Math.round(end * 100)),
      [40, 100, 200],
    );
  }
});

test('Duet tags switch sides without shifting the first word or its timestamp', () => {
  const lines = LyricsService.parseLrc(
    '[00:01]M: One\n[00:03]F: <00:03.5>Two <00:04>three\n[00:05]Four\n[00:07]D: Both',
  );
  const items = buildKaraokeLinesWithBreaks(lines);
  assert.deepEqual(
    items.map((line) => line.right),
    [false, true, true, false],
  );
  assert.equal(items[1].text, 'Two three');
  assert.deepEqual(items[1].words[0], {
    word: 'Two ',
    start: 0.5,
    end: 1,
  });
});

test('Estimated fills respect the next line, explicit stops and malformed cues', () => {
  const [line] = LyricsService.parseLrc('[00:01]<00:02.5>Я <00:01.5>пою');
  assert.equal(line.cues, undefined);
  const parts = segments(line, 2);
  assert.equal(parts[0].start, 0);
  assert.equal(parts[0].end, parts[1].start);
  assert.equal(parts[1].end, 1);
  assert.equal(segments({ ...line, endTime: 1.5 }, 2).at(-1).end, 0.5);
  assert.ok(Number.isFinite(segments(line).at(-1).end));
});

test('Fast phrases keep their local pace across a long pause and release the last word early', () => {
  const lines = buildKaraokeLinesWithBreaks(
    [0, 1.2, 2.4, 9.6, 10.8].map((time) => ({ time, text: 'Scream it out again' })),
  );
  const beforeRest = lines[2].words;
  assert.ok(Math.abs(beforeRest.at(-1).end - 1.2) < 0.01);
  assert.ok(beforeRest[0].end < 0.3, 'a long monosyllable must not delay the next word');
  const regular = lines[0].words;
  assert.ok(regular.at(-1).end < 1.2);
});

test('A single unmarked word does not drag out through a break or override word cues', () => {
  const line = { time: 12, text: 'Стой!' };
  assert.ok(segments(line, 22)[0].end < 0.7);
  const cues = [
    { index: 0, offset: 0 },
    { index: 5, offset: 2 },
  ];
  assert.equal(segments({ ...line, cues }, 22)[0].end, 2);
});

test('Karaoke matching: short and empty titles cannot identify another song by artist/duration', () => {
  for (const title of ['Я', 'Ты', 'ABC', '', '!!!']) {
    const candidate = {
      trackName: 'Совсем другая песня ABC',
      artistName: 'Artist',
      duration: 200,
      syncedLyrics: lrc,
    };
    assert.equal(LyricsService.scoreLyricsCandidate(candidate, title, 'Artist', 200), -999);
  }
  assert.ok(
    LyricsService.scoreLyricsCandidate(
      { trackName: 'Я', artistName: 'Artist', duration: 200, syncedLyrics: lrc },
      'Я',
      'Artist',
      200,
    ) >= 500,
  );
  assert.equal(getLyricsTitleMatchScore('СДВГ', 'сдвг'), 500);
  assert.equal(getLyricsTitleMatchScore('Long song (2011 Remaster)', 'Long song'), 250);
});
