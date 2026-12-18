<div align="center">
  <img src="src/renderer/assets/icon.png" width="96" height="96" alt="SoSo Music icon">
  <h1>SoSo Music</h1>
  <p>Your favorites, new discoveries and lyrics in a music player for Windows and Linux.</p>
  <p><a href="https://github.com/CatJAM223/SoSo-Music/releases">Download</a> · <a href="README.ru.md">Русский</a> · <a href="https://github.com/CatJAM223/SoSo-Music/issues">Report an issue</a></p>
  <p><img src="https://img.shields.io/badge/Windows-x64-0078D4" alt="Windows x64"> <img src="https://img.shields.io/badge/version-5.1.0-eab308" alt="Version 5.1.0"> <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="MIT license"></a></p>
</div>

Search SoundCloud and YouTube Music, build a personal library, and let **My Wave** find your next track. Switch between listening, karaoke and guitar practice without leaving the player.

[Features](#features) · [Install](#install) · [Quick start](#quick-start) · [Development](#development) · [Troubleshooting](#troubleshooting)

## Features

- **Listen together.** Internet rooms for up to eight people, invitations, a shared queue and synchronized track starts. Everyone can add songs; the host controls playback.
- **Two music catalogs.** Search tracks, artists and albums on SoundCloud and YouTube Music.
- **My Wave.** Flow, Energy, Chill, Discover and Mix respond to likes, skips and listening history. Choose one catalog or combine both sources.
- **Your library.** Liked tracks, playlists, saved albums, followed artists and listening statistics. Import public playlists from Yandex Music or VK Music and review matches before saving.
- **Lyrics and guitar.** Synchronized karaoke, chord diagrams, Songsterr tabs and official music videos where available.
- **Comfortable playback.** A 10-band equalizer with presets and smooth animated transitions, crossfade, volume normalization, sleep timer, previews, queue controls and automatic recovery from temporary stream failures.
- **Offline listening.** Download available tracks and artwork. Search and new streams still require an internet connection.
- **Make it yours.** Themes, accent colors, animated backgrounds and video wallpapers. Russian and English interface, selectable in Settings.
- **Desktop integration.** Media keys, tray controls, a mini widget and optional Discord Rich Presence. Transfer library metadata to the companion phone app over local Wi-Fi.

## Install

### Windows x64

1. Download the Windows x64 setup file from the [latest published SoSo Music release](https://github.com/CatJAM223/SoSo-Music/releases/latest).
2. Run the installer and choose English or Russian. Use the accompanying SHA-256 file to verify the download.

### Linux x64

Download a `.deb` or `.AppImage` from [SoSo Music 4.3.1](https://github.com/CatJAM223/SoSo-Music/releases/tag/v4.3.1). Run the commands below in the download folder.

- **Ubuntu and Debian.** Run `sudo apt install ./SoSo-Music-4.3.1-linux-amd64.deb`, then open **SoSo Music** from the application menu.
- **Portable AppImage.** Run `chmod +x SoSo-Music-4.3.1-linux-x86_64.AppImage` and open the file.

Closing the main window on Linux exits the player. Tray behavior and global shortcuts depend on your desktop environment. Wayland may limit overlay positioning. The `.deb` installs a launcher and registers support for `sosomusic://` links with the desktop environment.

## Quick start

- Search for music and select the heart beside tracks you enjoy. Add playlists and follow artists to build your library.
- Hover over a playlist in the sidebar and select the pin to keep it at the top. Use the magnifying glass beside **Playlists** to search by name. Open **View and sort** to change the order or switch to a compact list.
- Open the record cabinet in **My Wave** to choose a mode and music source. Select a record to switch modes.
- When searching both catalogs, use **Show other sources** to pick an alternate upload when available. It replaces the original in the queue. Search matches leave your library unchanged.
- Open the current track’s **…** menu. Hiding a track from My Wave or a specific mode also applies to verified copies of the recording.
- Change the interface language using **RU / EN** in **Settings → Appearance**. The choice is remembered and applies immediately.
- Add your own Last.fm API key in **Settings → API** using the [Get a Last.fm key](https://www.last.fm/api/account/create) link, then visit **Settings → Statistics** to analyze genres. The key stays in local application settings and is excluded from source code, builds and library exports. This optional analysis sends track titles and artist names to Last.fm; liked tracks carry more weight. [How the taste profile works](docs/library-taste.md).
- Use the lyrics button for karaoke and guitar. Repeat the introductory tour from **Settings → Appearance**.

**Overlay and shortcuts:** open **Settings → Keyboard shortcuts**. Defaults: **Ctrl+Shift+Space** shows/hides the overlay; **Ctrl+Alt+Right/Left** changes tracks; **Ctrl+Alt+Space** pauses/resumes. The overlay shows artwork, track title and artist on a transparent background; all clicks pass through. An enabled overlay opens automatically when the player starts. Use **Settings → Integrations → Adjust position** to move the card, then choose **Done**. Single keys (such as F8) and combinations (such as Shift+F8 or Ctrl+Space) are supported. Disable the overlay in **Settings → Integrations** or during onboarding; playback shortcuts keep working. The position and custom shortcuts are saved locally. For games, use windowed or borderless mode; exclusive fullscreen may hide the overlay.

**Updates:** the running app checks stable GitHub Releases about every 90 seconds and shows the new version without interrupting playback. Later dismisses that version; downloading opens its release page. Network failures and rate limits reduce check frequency. Existing 3.0.5 builds require a manual check to obtain this feature.

The player restores your last track, position and queue. Playback resumes when you press Play.

**Local wallpapers:** after the security update, reselect your existing file in Appearance settings once. Access to the selected file persists across restarts; arbitrary local paths are no longer accepted.

### Private mode and library snapshots on Windows

Enable **Settings → Overview → Private mode**, quit from the tray and reopen the player. Local playback and listening history remain available. Online providers, remote artwork, update checks, listening rooms, network sync and playback logging are disabled. Discord keeps its own settings.

The player keeps up to three rotating database snapshots plus one separate copy before a library import. These files share the profile drive. Keep an independent backup for disk failure.

### Accounts and library transfer

YouTube may request sign-in or verification. Connect an account in **Settings → Integrations**. **Refresh session** keeps your sign-in and requests fresh stream data. A YouTube Data API key is optional and used for official video search, not ordinary music playback.

Wi-Fi library transfer requires a client that supports the **SM2** secure QR code. Open **Settings → Data → Sync** on your PC, scan the code on your own device, and confirm the transfer direction on the PC. Keep the QR code private. The copy includes search history and taste exclusions. Audio files and account cookies are excluded. JSON backup export remains available for older clients.

## Development

### Independent implementation

SoSo Music's features are implemented independently for the application's own architecture.

See the release notes for the [5.1.0 changes](docs/releases/v5.1.0.md) and [5.0.0 measurements](docs/releases/v5.0.0.md).

[Implementation status and validation](docs/player-improvements.md).

### Requirements

- Windows x64 with WebView2, the MSVC C++ build tools and Windows SDK.
- **Node.js 24+** and npm.
- Stable Rust with the **wasm32-unknown-unknown** target for the compute module and karaoke.

```powershell
rustup toolchain install stable-msvc --profile minimal
rustup target add wasm32-unknown-unknown --toolchain stable-msvc
npm ci
npm run dev
```

In PowerShell, use `npm.cmd` if your execution policy blocks `npm.ps1`.

`native/karaoke` owns the karaoke view and timing. `src-tauri/src/lyrics.rs` handles lyric lookup and caching. On the first build or test run, Cargo installs the pinned `wasm-bindgen-cli` in `.tools/karaoke` if the matching version is missing from PATH. Run `npm run test:desktop-ui` to exercise the screen separately.

### Build

```powershell
npm run tauri:build -- --bundles nsis
```

The Windows installer is written to `src-tauri/target/release/bundle/nsis/`. On Linux x64, install the [Tauri system prerequisites](https://v2.tauri.app/start/prerequisites/#linux) and GStreamer media plugins, then run `npm run build:linux` for Debian and AppImage bundles with checksums in `release/`.

### Checks

| Command                                | Purpose                                           |
| -------------------------------------- | ------------------------------------------------- |
| `npm run lint`                         | TypeScript type checking                          |
| `npm run format:check`                 | Formatting                                        |
| `npm run architecture:check`           | Native service and renderer dependency boundaries |
| `npm test`                             | Node tests with Rust/WASM and native SQLite       |
| `npm run test:desktop-ui`              | Chromium UI scenarios, settings and onboarding    |
| `npm run test:player-state`            | Player state and lifecycle checks                 |
| `npm run test:audio-transitions`       | Real audio transitions                            |
| `npm run test:ui-performance`          | Large library responsiveness                      |
| `npm run release:check`                | Version and release metadata consistency          |
| `npm run test:desktop-bootstrap`       | Built Tauri app, WebView2 bridge and SQLite       |
| `npm run test:integration-sensitivity` | Deliberate player UI regression                   |
| `npm run test:production`              | Build and open an isolated Tauri smoke-test app   |
| `npm run test:all`                     | Complete local validation suite                   |
| `npm run tauri:test`                   | Tauri, Rust compute core and SQLite checks        |

See [CONTRIBUTING.md](CONTRIBUTING.md) before submitting changes. Browser fixtures use Microsoft Edge on Windows and Playwright Chromium on Linux. For Linux browser tests, run `npx playwright-core install --with-deps chromium`. Test outputs and local builds go into ignored folders.

### CI and releases

GitHub Actions runs `test:all`, including formatting, types, architecture, Node, Chromium UI and regression sensitivity checks. An isolated Tauri build verifies WebView2 and native SQLite. Per-step logs are written to `scratch/check-logs` and uploaded on CI failures. Documentation-only and empty pushes do not start CI; newer runs cancel outdated ones.

Run **Desktop release** manually for a Windows installer artifact. A tag matching the package version, such as `v5.1.0`, publishes the Windows installer with its SHA-256 checksum and release notes. The Linux workflow builds Tauri Debian and AppImage packages.

### Project layout

```text
src-tauri/          Tauri desktop, Windows installer and native integrations
src/desktop/main/   Desktop services and the Node sidecar
src/desktop/ui/     Desktop screens and components
src/renderer/      Renderer entry point and global styles
src/shared/        Player logic, components, contracts and localization
native/            Rust/WASM compute sources
public/            Runtime assets and bundled font licenses
scripts/           Build, release and verification tools
tests/             Regression tests and fixtures
docs/              Focused technical documentation
```

The Windows app uses Tauri, WebView2, React, TypeScript, Vite, Rust/WASM, SQLite and hls.js. Lyrics and metadata depend on external services. Failed initialization or a startup exceeding 15 seconds shows retry and window-reload actions without resetting data.

Generate a local startup, buffering and recovery report with `npm run report:playback -- "path/playback.log" "path/playback.old.log"`. Open the logs through data settings. Reports use the new `[Playback:Quality]` events, omit track titles and URLs, and count user cancellations separately. See [player reliability and Rust measurements](docs/reliability-2026-10-27.md).

Wave outcome report: `npm run report:wave -- "path/playback.log" "path/playback.old.log"`. Run `npm run eval:wave-identity` for a deterministic canonical-identity check using the production Rust ranker. See [engine, recording model and Wave measurement](docs/player-engine-domain-wave-2026-10-27.md); synthetic checks do not establish listener-preference gains.

## Troubleshooting

| Symptom                        | What to try                                                                                                                                                 |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A track is waiting to load     | Temporary failures retry automatically while keeping your position. Check your connection if waiting continues.                                             |
| YouTube requests verification  | Open its account window in Integrations and finish verification. Try Refresh session if already connected. Google may restrict sign-in in embedded windows. |
| No results from a catalog      | Check the connection and try another source. Availability depends on the provider and region.                                                               |
| The packaged app will not open | Extract the entire ZIP and keep all application resources together.                                                                                         |
| A build fails with EPERM       | Close processes using build output files, then retry.                                                                                                       |

[Report a bug](https://github.com/CatJAM223/SoSo-Music/issues) with the app version, operating system version, reproduction steps, expected behavior and relevant log lines from **Settings → Data → Open logs**. Remove cookies, tokens and pairing codes before sharing diagnostics.

## Contact

For ideas, bug reports, or contributions, contact **[@Jopanikita838](https://t.me/Jopanikita838)** on Telegram. You can also [open a GitHub issue](https://github.com/CatJAM223/SoSo-Music/issues).

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for current changes and the preserved development history. Source changes and published releases may differ; downloadable packages are listed in Releases.

## License

Copyright **CatJAM223**. Released under the [MIT License](LICENSE); see also the [usage notice](USAGE_NOTICE.txt). Bundled font licenses are in [public/fonts](public/fonts). The player license does not grant rights to music or other third-party content.
