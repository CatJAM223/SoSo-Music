import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
// Use the project's playback and Wave fixtures without registering their test suites.
// Audio and bridge events here are synthetic. Each script creates its own SQLite database.
fs.mkdirSync('scratch', { recursive: true });
const dir = fs.mkdtempSync('scratch/wave-evidence-');
async function loadFixture(name, sections, exported) {
  const file = fs.readFileSync('tests/' + name + '.test.mjs', 'utf8');
  const code = sections
    .map(([first, after]) => {
      const begin = file.indexOf(first),
        end = file.indexOf(after, begin + 1);
      assert.ok(begin >= 0 && end > begin, 'Test harness changed: ' + name);
      return file.slice(begin, end);
    })
    .join('\n')
    .replaceAll("'../src/", "'../../src/")
    .replaceAll("'./fixtures/", "'../../tests/fixtures/")
    .replaceAll("'./helpers/", "'../../tests/helpers/");
  const out = path.resolve(dir, name + '.mjs');
  fs.writeFileSync(out, code + '\nexport { ' + exported + ' };');
  return import(pathToFileURL(out));
}
const { fixture, track } = await loadFixture(
  'playbackLifecycle',
  [['import ', "test('An access error"]],
  'fixture,track',
);
const { waveHarness } = await loadFixture(
  'waveSessionIntegration',
  [
    ['import ', "test('Source selections"],
    ['function waveHarness(', "test('A mix from the playing"],
  ],
  'waveHarness',
);
export { fixture, track, waveHarness, dir, loadFixture };
