[Documentation](README.md) / Development · [Русское руководство](../README.ru.md#разработка)

# Build, test and diagnose SoSo Music

Use the repository root for all commands. Install **Node.js 24 or newer**, npm and stable Rust with Cargo and rustup. The [package scripts](../package.json) and [CI workflow](../.github/workflows/ci.yml) define the checks used by this branch.

## Windows x64

Install WebView2, Visual Studio Build Tools with **Desktop development with C++** and a Windows SDK. In PowerShell, run

```powershell
rustup toolchain install stable-msvc --profile minimal
rustup target add wasm32-unknown-unknown --toolchain stable-msvc
npm ci
npm run dev
```

If PowerShell blocks `npm.ps1`, use `npm.cmd`. The [Tauri wrapper](../scripts/tauri/cli.mjs) selects MSVC on Windows. If you use another default Rust toolchain for compute builds, install the WASM target for that toolchain too.

To build the installer, run `npm run tauri:build -- --bundles nsis`. Look in `src-tauri/target/release/bundle/nsis/`. The [release workflow](../.github/workflows/release.yml) assigns the download filename and creates its SHA-256 file.

## Linux x64

Build on a Linux x64 host. The following packages match the [Ubuntu 24.04 CI job](../.github/workflows/linux.yml). Start with a working C/C++ toolchain, pkg-config, Node.js and stable Rust.

```bash
sudo apt-get update
sudo apt-get install -y libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev \
  libxdo-dev libssl-dev patchelf libfuse2t64 xdg-utils gstreamer1.0-plugins-good gstreamer1.0-libav
rustup target add wasm32-unknown-unknown
npm ci
npm run dev
```

For distributable packages, run

```bash
npm run build:linux
(cd release && sha256sum --strict --check -- *-linux-*.sha256)
```

The [packager](../scripts/release/buildLinux.cjs) writes a Debian package, an AppImage and their checksums to `release/`. Browser tests on Linux also need Chromium. Install it with `npx playwright-core install --with-deps chromium`.

## What gets built

The [Tauri configuration](../src-tauri/tauri.conf.json) runs [prepare.mjs](../scripts/tauri/prepare.mjs) for development and packaging. The initial build downloads Rust dependencies and may install a pinned `wasm-bindgen-cli` under `.tools/karaoke/`. Allow time for this step on a clean checkout.

| Component | Source | Useful output |
| --- | --- | --- |
| Ranking and audio computations | [compute-core](../native/compute-core/) | `public/compute/soso-core.wasm` |
| Karaoke view | [karaoke](../native/karaoke/) | `build/karaoke/player.js` and `player_bg.wasm` |
| Library access | [library-db](../native/library-db/) | Native Rust library and Node binding |
| Room transport | [listening-rooms](../native/listening-rooms/) | `build/native/soso-rooms` or `soso-rooms.exe` |
| Catalog services | [Node entry point](../src/desktop/main/tauriRuntime.ts) | Staged Node runtime and services under `build/tauri/runtime/` |

`npm run build:renderer` builds the web interface only. Use `npm run dev` to exercise the desktop bridge. If generated karaoke imports are missing during a type check, run `npm run build:karaoke`. Rebuild the compute module after changing Rust ranking code.

## Checks

Start with the checks closest to your change. For a Windows run matching CI, use `npm run test:all` followed by `npm run test:production`. The second command launches a separate Tauri build with a temporary profile. Review the [complete sequence](../scripts/testing/runAllChecks.mjs) and [desktop smoke test](../scripts/testing/testDesktopBootstrap.mjs).

| Scope | Command | What it covers |
| --- | --- | --- |
| Static analysis | `npm run lint` | TypeScript and Oxlint, including hooks and JSX keys |
| Formatting | `npm run format:check` | Prettier on source files, tests, scripts and configured root files |
| Boundaries | `npm run architecture:check` | Imports across shared, desktop and native modules |
| Node | `npm test` | WASM, karaoke fixtures, native SQLite test binding and isolated Node tests |
| Native code | `npm run tauri:test` | Tauri, compute, karaoke, library and Node binding checks |
| Interface | `npm run test:desktop-ui`, `npm run test:ui-interactions` | Chromium screens and input handling |
| UI lifecycle | `npm run test:settings-lifecycle`, `npm run test:ui-performance` | Repeated settings visits and large libraries |
| Audio | `npm run test:player-state`, `npm run test:audio-transitions`, `npm run test:playback-quality` | Player lifecycle, transitions and normalization |
| Rooms | `npm run test:rooms`, `npm run test:rooms-ui`, `npm run test:rooms-playback` | Rust relay, controls and two browser players |
| Packaging | `npm run release:check` | Version metadata, changelog and release notes |
| Desktop | `npm run test:production` | Alias of `test:desktop-bootstrap`, including WebView2 and SQLite |

> [!IMPORTANT]
> Run `npm test` and `npm run build:renderer` sequentially in the same checkout. Both write `build/karaoke/player.js`. The production build omits test exports such as `inspect_timeline`. If a test reports a missing export, let the build finish and rerun `npm test` to recreate the test module.

Windows browser checks use Edge by default. For failures in `test:all`, open `scratch/check-logs/` and inspect the first failed step. The CI job uploads failure diagnostics for seven days. Documentation-only changes normally skip this workflow.

## Recommendation checks

Build the module first. This focused example uses the same [offline environment](../tests/helpers/offlineEnvironment.mjs) as the Node suite. It blocks unmocked external fetches and loads the WASM binary from the working tree.

```sh
npm run build:compute
node --experimental-strip-types --import ./tests/helpers/offlineEnvironment.mjs --test tests/waveModes.test.mjs tests/waveQuality.test.mjs tests/waveSessionIntegration.test.mjs tests/catalogMetadata.test.mjs tests/adaptiveCatalog.test.mjs tests/waveListeningBias.test.mjs tests/waveMoodFallback.test.mjs tests/waveRefreshPolicy.test.mjs
```

Use `npm run eval:wave-identity` for recording identity and `npm run bench:wave-full` for end-to-end compute cost. [Selection rules and test cases in Russian](recommendations.md).

## Local reports

Open **Settings → Data → Open logs** in the app you tested. Use files from that profile. A checkout's `logs/` directory may contain test output. Private mode suppresses new playback logs.

Replace the paths in the commands below. If rotation has occurred, supply `playback.old.log` before `playback.log` so events stay in time order. Omit the old file if it does not exist.

```sh
npm run report:playback -- "path/to/playback.log"
npm run build:compute
npm run report:wave -- "path/to/playback.log"
```

| Report | Read first | Interpretation |
| --- | --- | --- |
| [Playback](../src/shared/utils/playbackQualityReport.ts) | `latencySamples`, `startupMedianMs`, `startupP95Ms` | Startup ends at the media element's `playing` event. Buffering excludes initial loading. Cancellations and incomplete requests are counted separately |
| [Wave](../src/shared/services/waveQuality.ts) | `eligibleOutcomes`, `earlySkipRate`, `completionRate`, `duplicateOfferRate` | Compare like groups by ranker, mode and daily surface. Errors, interruptions and incomplete episodes are excluded from listening rates |

**Empty output?** Check for `[Playback:Quality]` or `[Wave:Quality]` events in the selected log. A file with zero matching events gives no evidence about reliability or recommendation quality. A `null` rate means the report lacks eligible observations.

Review any excerpts before sharing. Omit account data, signed links, pairing codes, room invitations and personal listening history. See [Contributing](../CONTRIBUTING.md#reporting-bugs).

## Release workflow

Use [the release checklist](../CONTRIBUTING.md#before-submitting) for version changes. A manual **Desktop release** run produces a Windows artifact. A matching version tag triggers publication of the Windows installer, checksum and release notes. The separate Linux CI job stores packages as **SoSo-Music-linux-x64** artifacts for 14 days. The two workflows have different distribution paths.
