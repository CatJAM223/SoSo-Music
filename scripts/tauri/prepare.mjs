import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildServices } from './buildServices.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const runtime = path.join(root, 'build/tauri/runtime');
const windows = process.platform === 'win32';
const node = windows ? 'node.exe' : 'node';
const rooms = windows ? 'soso-rooms.exe' : 'soso-rooms';
const dev = process.argv.includes('--dev');
const buildFixture = process.argv.includes('--build-fixture');
const testLibrary = buildFixture || process.argv.includes('--test-library');
const libraryTarget = path.join(root, 'native/library-db/target');
// Keep writable test artifacts out of the directory used for packaging.
const target = testLibrary ? path.join(libraryTarget, 'fixture') : libraryTarget;
const libraryFile = windows
  ? 'soso_library_db.dll'
  : process.platform === 'darwin'
    ? 'libsoso_library_db.dylib'
    : 'libsoso_library_db.so';

function run(args, env = process.env, executable = process.execPath) {
  const result = spawnSync(executable, args, { cwd: root, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const computeEnv = { ...process.env };
if (windows) {
  if (computeEnv.SOSO_COMPUTE_TOOLCHAIN) {
    computeEnv.RUSTUP_TOOLCHAIN = computeEnv.SOSO_COMPUTE_TOOLCHAIN;
  } else {
    delete computeEnv.RUSTUP_TOOLCHAIN;
  }
}
if (!buildFixture) run(['scripts/native/buildComputeCore.mjs'], computeEnv);
run(
  [
    'build',
    '--locked',
    '--release',
    '--features',
    testLibrary ? 'node-test' : 'node',
    '--manifest-path',
    'native/library-db/Cargo.toml',
    '--target-dir',
    target,
  ],
  process.env,
  'cargo',
);

const library = path.join(target, 'release', libraryFile);
if (testLibrary) {
  const testRuntime = path.join(libraryTarget, 'test-runtime');
  await fs.mkdir(testRuntime, { recursive: true });
  await fs.copyFile(library, path.join(testRuntime, 'library-db.node'));
  if (buildFixture) process.exit(0);
  run(
    [
      '--experimental-strip-types',
      '--import',
      './tests/helpers/offlineEnvironment.mjs',
      '--test',
      'tests/database.test.mjs',
      'scripts/testing/testNativeLibraryDatabase.mjs',
    ],
    { ...process.env, SOSO_TEST_NATIVE_RUNTIME: testRuntime },
  );
  process.exit(0);
}

run(['scripts/native/buildKaraoke.mjs'], computeEnv);
run(['scripts/native/buildListeningRooms.mjs'], computeEnv);
await fs.mkdir(runtime, { recursive: true });
await buildServices(runtime);
for (const [source, destination] of [
  [process.execPath, node],
  ['build/native/' + rooms, rooms],
  ['public/compute/soso-core.wasm', 'soso-core.wasm'],
  [library, 'library-db.node'],
]) {
  const target = path.join(runtime, destination);
  const input = path.resolve(root, source);
  const [original, staged] = await Promise.all([fs.stat(input), fs.stat(target).catch(() => null)]);
  if (!staged || original.size !== staged.size || original.mtimeMs > staged.mtimeMs) {
    await fs.copyFile(input, target);
  }
}
await fs.rm(path.join(runtime, 'sql-wasm.wasm'), { force: true });
await fs
  .copyFile(
    path.join(path.dirname(process.execPath), 'LICENSE'),
    path.join(runtime, 'node-LICENSE'),
  )
  .catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });

run(['node_modules/vite/bin/vite.js', ...(dev ? [] : ['build']), '--mode', 'tauri']);
