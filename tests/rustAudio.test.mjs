import test from 'node:test';
import assert from 'node:assert/strict';
import { RustLoudnessMeter, createAudioCore } from '../src/shared/compute/audioCore.ts';
import { scoreImportCandidate } from '../src/shared/services/playlistImport.ts';
import { scoreImportCandidate as oldScore } from './fixtures/importBeforeRust.ts';
const tone = (amplitude, frequency = 997, seconds = 4) =>
  Float32Array.from(
    { length: 48000 * seconds },
    (_, i) => amplitude * Math.sin((2 * Math.PI * frequency * i) / 48000),
  );
function measure(channels, quantum = 128) {
  const meter = new RustLoudnessMeter(channels.length, 48000, Math.max(quantum, 128));
  for (let at = 0; at < channels[0].length; at += quantum)
    meter.push(channels.map((channel) => channel.subarray(at, at + quantum)));
  meter.gap();
  return meter.read();
}
const near = (a, b, tolerance = 0.1) => assert.ok(Math.abs(a - b) < tolerance, `${a} ~= ${b}`);
test('Rust BS.1770: 997 Hz mono calibration and stereo summation', () => {
  const samples = tone(1),
    mono = measure([samples]),
    stereo = measure([samples, samples]);
  near(mono.lufs, -3.01, 0.03);
  near(stereo.lufs, 0, 0.03);
  near(mono.truePeakDb, 0, 0.15);
  near(stereo.lufs - mono.lufs, 10 * Math.log10(2), 1e-7);
});
test('Rust BS.1770: streaming block sizes, amplitude differences and silence gating', () => {
  const a = tone(0.3),
    b = tone(0.03),
    loud = measure([a, a]),
    quiet = measure([b, b]);
  near(loud.lufs - quiet.lufs, 20, 0.001);
  near(loud.lufs + loud.gainDb, -14, 0.001);
  near(quiet.lufs + quiet.gainDb, -16, 0.001);
  const inRange = tone(10 ** (-15 / 20));
  const unchanged = measure([inRange, inRange]);
  near(unchanged.lufs, -15, 0.03);
  assert.equal(unchanged.gainDb, 0);
  near(measure([a, a], 511).lufs, loud.lufs, 1e-8);
  const tail = new Float32Array(48000 * 12);
  tail.set(a);
  // Only four transitional overlap windows can affect the gated mean.
  near(measure([tail, tail]).lufs, loud.lufs, 0.3);
  const silence = measure([new Float32Array(48000 * 4)]);
  assert.ok(Number.isNaN(silence.gainDb));
  assert.equal(silence.blocks, 0);
  const short = measure([tone(0.1, 997, 1)]);
  assert.ok(Number.isNaN(short.gainDb));
});
test('Rust true peak: reconstructs intersample peaks and limits the normalization boost', () => {
  const samples = Float32Array.from(
    { length: 48000 * 4 },
    (_, i) => 0.9 * Math.sin(2 * Math.PI * 0.25 * i + Math.PI / 4),
  );
  const stats = measure([samples]);
  const samplePeak = 20 * Math.log10(Math.max(...samples.subarray(0, 1000).map(Math.abs)));
  assert.ok(stats.truePeakDb > samplePeak + 2.5);
  near(stats.truePeakDb, 20 * Math.log10(0.9), 0.3);
  const transient = tone(0.001);
  transient[48000 * 2] = 0.99;
  const peaked = measure([transient]);
  assert.ok(peaked.gainDb <= -1 - peaked.truePeakDb + 1e-8);
});
test('Rust loudness: gaps discard incomplete windows and invalid data cannot produce a boost', () => {
  const m = new RustLoudnessMeter(1),
    s = tone(0.1, 997, 0.2);
  for (let at = 0; at < s.length; at += 128) m.push([s.subarray(at, at + 128)]);
  m.gap();
  for (let at = 0; at < s.length; at += 128) m.push([s.subarray(at, at + 128)]);
  assert.equal(m.read().blocks, 0);
  const bad = new Float32Array([NaN]);
  assert.throws(() => m.push([bad]));
  assert.ok(Number.isNaN(m.read().gainDb));
  assert.throws(() => new RustLoudnessMeter(2, 24000));
  assert.throws(() => new RustLoudnessMeter(3));
  const e = createAudioCore();
  assert.equal(e.loudness_push(4), -1);
});

test('Rust import scorer: matches the independent historical scorer across metadata/version/duration edges', () => {
  const titles = [
    'Hate',
    'No Idea',
    'Король и Шут',
    'Капитан',
    'Don Toliver - No Idea (Official Audio)',
    'f**k love',
    'fucking love',
    'foo foo bar',
    '𐐀𐐨abcd Love',
    'Song live',
    'Song remix',
    'Song sped up',
    'Song slowed reverb',
    'Song акустика',
  ];
  const artists = [
    'Don Toliver',
    'ThxSoMuch',
    'Король и Шут',
    'Miyagi',
    'Don Toliver - Topic',
    'Uploader',
    'Don Toliver, Friend',
  ];
  let pairs = 0;
  for (let i = 0; i < titles.length; i++)
    for (let j = 0; j < titles.length; j++)
      for (const duration of [0, 8, 35, 180, 187, 240]) {
        const original = {
          id: 'o',
          title: titles[i],
          artist: artists[i % artists.length],
          duration,
        };
        const candidate = {
          id: 'yt_12345678901',
          source: 'youtube',
          title: titles[j],
          artist: { name: artists[j % artists.length] },
          duration: 180,
        };
        assert.deepEqual(scoreImportCandidate(original, candidate), oldScore(original, candidate));
        pairs++;
      }
  assert.equal(pairs, 1176);
});
