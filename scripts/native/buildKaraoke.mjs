import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const crate = path.join(root, 'native/karaoke');
const manifest = path.join(crate, 'Cargo.toml');
const tests = process.argv.includes('--test');
const target = 'wasm32-unknown-unknown';
const tools = path.join(root, '.tools/karaoke');
const binary = process.platform === 'win32' ? 'wasm-bindgen.exe' : 'wasm-bindgen';
const version = fs.readFileSync(manifest, 'utf8').match(/^wasm-bindgen = "=(.+)"$/m)[1];
const installed = path.join(tools, 'bin', binary);
const options = { cwd: root, windowsHide: true };

function run(command, args) {
  const result = spawnSync(command, args, { ...options, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

let cli = [installed, binary].find(
  (name) =>
    spawnSync(name, ['--version'], { ...options, encoding: 'utf8' }).stdout?.trim() ===
    'wasm-bindgen ' + version,
);
if (!cli) {
  run('cargo', [
    'install',
    '--locked',
    '--root',
    tools,
    '--version',
    version,
    '--bin',
    'wasm-bindgen',
    'wasm-bindgen-cli',
  ]);
  cli = installed;
}
run('cargo', [
  'build',
  '--manifest-path',
  manifest,
  '--target-dir',
  path.join(crate, 'target'),
  '--locked',
  '--target',
  target,
  '--lib',
  ...(tests ? ['--profile', 'test', '--features', 'probes'] : ['--release']),
]);
const artifact = path.join(
  crate,
  'target',
  target,
  tests ? 'debug' : 'release',
  'soso_karaoke.wasm',
);
run(cli, [
  '--target',
  'web',
  '--out-dir',
  path.join(root, 'build/karaoke'),
  '--out-name',
  'player',
  artifact,
]);
