'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { readVersion } = require('./version.cjs');

async function main() {
  if (process.platform !== 'linux' || process.arch !== 'x64')
    throw new Error('The Linux x64 release must be built on a Linux x64 host.');
  const root = path.resolve(__dirname, '../..');
  const result = spawnSync(process.execPath, ['scripts/tauri/cli.mjs', 'build', '--bundles', 'deb,appimage'], {
    cwd: root,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Tauri build exited with ${result.status}`);

  const info = readVersion(root);
  const bundle = path.join(root, 'src-tauri/target/release/bundle');
  const release = path.join(root, 'release');
  fs.mkdirSync(release, { recursive: true });
  for (const [kind, suffix, name] of [
    ['deb', `_${info.version}_amd64.deb`, info.linuxDeb],
    ['appimage', `_${info.version}_amd64.AppImage`, info.linuxAppImage],
  ]) {
    const directory = path.join(bundle, kind);
    const candidates = fs.readdirSync(directory).filter((entry) => entry.endsWith(suffix));
    if (candidates.length !== 1) throw new Error(`Expected one ${kind} bundle for ${info.version}`);
    const target = path.join(release, name);
    fs.copyFileSync(path.join(directory, candidates[0]), target);
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(target)) hash.update(chunk);
    fs.writeFileSync(target + '.sha256', `${hash.digest('hex')}  ${name}\n`);
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
