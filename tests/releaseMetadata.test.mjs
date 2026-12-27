import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { versionInfo } = require('../scripts/release/version.cjs');
test('Release versions produce desktop artifact names and reject invalid versions', () => {
  const versions = ['2.9.3', '2.9.4', '2.10.0', '3.0.0'].map(versionInfo);
  assert.equal(versions[0].windowsInstaller, 'SoSo-Music-2.9.3-windows-x64-setup.exe');
  assert.equal(versions[0].linuxDeb, 'SoSo-Music-2.9.3-linux-amd64.deb');
  assert.equal(versions[0].linuxAppImage, 'SoSo-Music-2.9.3-linux-x86_64.AppImage');
  for (const value of [
    '../2.9.3',
    'v2.9.3',
    '2.09.3',
    '2.9.3-beta',
    '0.0.0',
    '2.1000.0',
    '2101.0.0',
  ])
    assert.throws(() => versionInfo(value));
});
