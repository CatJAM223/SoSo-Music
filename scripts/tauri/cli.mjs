import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadWindowsMsvcEnvironment } from '../native/windowsMsvcEnvironment.mjs';

const require = createRequire(import.meta.url);
const env = { ...process.env };

function useLocalWindowsSdk() {
  const sdk = fileURLToPath(new URL('../../.tools/windows-sdk/', import.meta.url));
  const libraries = path.join(sdk, 'microsoft.windows.sdk.cpp.x64/c');
  const common = path.join(sdk, 'microsoft.windows.sdk.cpp/c');
  const bins = path.join(common, 'bin');
  if (!fs.existsSync(bins) || !fs.existsSync(path.join(libraries, 'um/x64/kernel32.lib'))) return;
  const versions = fs.readdirSync(bins).filter((entry) => /^\d+(\.\d+){3}$/.test(entry));
  versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  const version = versions[0];
  if (!version) return;
  const rc = path.join(bins, version, 'x64/rc.exe');
  if (!fs.existsSync(rc)) return;
  const headers = path.join(common, 'Include', version);
  env.LIB = [env.LIB, path.join(libraries, 'um/x64'), path.join(libraries, 'ucrt/x64')].join(';');
  env.INCLUDE = [
    env.INCLUDE,
    ...['ucrt', 'um', 'shared', 'winrt'].map((name) => path.join(headers, name)),
  ].join(';');
  env.RC = rc;
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  env[pathKey] = [path.dirname(rc), env[pathKey]].join(';');
}

if (process.platform === 'win32') {
  env.SOSO_COMPUTE_TOOLCHAIN = env.RUSTUP_TOOLCHAIN;
  env.RUSTUP_TOOLCHAIN = 'stable-msvc';
  loadWindowsMsvcEnvironment(env);
  if (!env.WindowsSdkDir) useLocalWindowsSdk();
}
const args = process.argv.slice(2);
const rustTest = args[0] === 'test' || args[0] === 'test-library';
const manifest =
  args[0] === 'test-library' ? 'native/library-db/Cargo.toml' : 'src-tauri/Cargo.toml';
const executable = rustTest ? 'cargo' : process.execPath;
const commandArgs = rustTest
  ? ['test', '--locked', '--manifest-path', manifest, ...args.slice(1)]
  : [require.resolve('@tauri-apps/cli/tauri.js'), ...args];

function run(program, parameters) {
  return new Promise((resolve) => {
    const child = spawn(program, parameters, { stdio: 'inherit', env });
    child.on('error', (error) => {
      console.error(error);
      resolve(1);
    });
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

let status = await run(executable, commandArgs);
if (status === 0 && args[0] === 'test' && args.length === 1) {
  status = await run('cargo', [
    'test',
    '--locked',
    '--manifest-path',
    'native/library-db/Cargo.toml',
  ]);
  if (status === 0) {
    status = await run(process.execPath, ['scripts/tauri/prepare.mjs', '--test-library']);
  }
}
process.exitCode = status;
