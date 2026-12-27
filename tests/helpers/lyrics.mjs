import fs from 'node:fs';
import {
  initSync,
  inspect_timeline,
  inspect_wait,
  parse_request,
} from '../../build/karaoke/player.js';

initSync({
  module: fs.readFileSync(new URL('../../build/karaoke/player_bg.wasm', import.meta.url)),
});
const query = (op, values) => JSON.parse(parse_request(JSON.stringify({ op, ...values })));
export const cleanLyricText = (text) => query('clean', { text: text || '' });
export const getLyricsTitleMatchScore = (candidate, target) =>
  query('title_score', { candidate, target });
export const getKaraokeWaitFrame = (...args) => JSON.parse(inspect_wait(...args));
export const buildKaraokeLinesWithBreaks = (lines) =>
  JSON.parse(inspect_timeline(JSON.stringify(lines)));
export const matchChords = (lines, tab) =>
  query('chords', { lines: lines.map((l) => l.text), tab });
export const LyricsService = {
  parseLrc: (content) => query('parse_lrc', { content: content || '' }),
  parsePlainLyrics: (content) => query('parse_plain', { content: content || '' }),
  versionPenalty: (name) => query('version_penalty', { name: name || '' }),
  applyAutoAlignment(lines, source, track) {
    const times = query('align', { lines, source, track });
    return times ? lines.map((line, i) => ({ ...line, ...times[i] })) : lines;
  },
  scoreLyricsCandidate(c, title, artist, duration) {
    return query('score', {
      candidate: {
        title: c.trackName || '',
        artist: c.artistName || '',
        duration: Number(c.duration) || null,
        synced: Boolean(c.syncedLyrics),
        plain: Boolean(c.plainLyrics),
      },
      title,
      artist,
      duration,
    });
  },
};
