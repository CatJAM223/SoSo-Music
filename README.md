<div align="center">
  <img src="src/renderer/assets/icon.png" width="82" height="82" alt="">
  <h1>SoSo Music</h1>
  <p>SoundCloud and YouTube Music in one desktop player for Windows and Linux.<br>Build a library, start My Wave or invite friends to listen together.</p>
  <p>
    <a href="https://github.com/CatJAM223/SoSo-Music/releases/latest"><strong>Download for Windows</strong></a> ·
    <a href="#linux-x64">Linux</a> ·
    <a href="docs/README.md">Documentation</a> ·
    <a href="README.ru.md">Русский</a>
  </p>
  <p>
    <a href="https://github.com/CatJAM223/SoSo-Music/actions/workflows/ci.yml"><img src="https://github.com/CatJAM223/SoSo-Music/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI · main"></a>
    <a href="https://github.com/CatJAM223/SoSo-Music/releases"><img src="https://img.shields.io/github/v/release/CatJAM223/SoSo-Music?color=36b776" alt="Release"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-446b99" alt="MIT"></a>
  </p>
  <img src="docs/images/wave-en.png" width="792" alt="My Wave turntable with five records and a catalog selector">
</div>

[Install](#install) · [Quick start](#quick-start) · [My Wave](#my-wave) · [Rooms](#rooms) · [Your data](#your-data) · [Development](#development) · [Help](#troubleshooting)

## Install

### Windows x64

1. Open the [latest release](https://github.com/CatJAM223/SoSo-Music/releases/latest) and download the file ending in `-windows-x64-setup.exe`.
2. To verify the download, compare the output of `Get-FileHash` in PowerShell with the accompanying `.sha256` file. Run the installer and choose English or Russian.

Outside private mode, the player checks GitHub for stable releases. **Later** dismisses the notification for that version. Download updates from the release page.

### Linux x64

The [CI workflow](https://github.com/CatJAM223/SoSo-Music/actions/workflows/ci.yml) builds Tauri packages for Linux. Sign in to GitHub, open a successful run and download **SoSo-Music-linux-x64** under **Artifacts**. Artifacts expire after 14 days. You can also [build from source](docs/development.md#linux-x64).

Extract one build into its own folder and choose one of the following formats.

```bash
# Ubuntu / Debian
sudo apt install ./SoSo-Music-*-linux-amd64.deb

# AppImage
chmod +x ./SoSo-Music-*-linux-x86_64.AppImage
./SoSo-Music-*-linux-x86_64.AppImage
```

The [4.3.1 packages](https://github.com/CatJAM223/SoSo-Music/releases/tag/v4.3.1) are for an older version of the player. Tray controls and global shortcuts depend on your desktop environment. Wayland may limit overlay positioning.

## Quick start

1. **Find a song.** Search SoundCloud, YouTube Music or both. If several uploads match, use **Show other sources** to replace the track in the queue. Copies stay separate in your library.
2. **Build your library.** Select the heart beside a track, save an album or import a public playlist from Yandex Music or VK Music. Review the matches before saving.
3. **Keep listening.** Open **… → Mix from this track** to explore music around a single song. Start My Wave from Home for recommendations based on your library.

The player remembers your last track, position and queue. Press Play to resume.

## My Wave

Open the cabinet on the right, pick a record and choose a catalog at the bottom. Use the arrow keys to navigate records. The two-arrow button swaps the cabinet and turntable.

| Record | What to expect |
| --- | --- |
| Flow | Familiar tracks and new finds in styles you like |
| Energy | More upbeat music from your preferred genres |
| Chill | Quieter tracks from your library and similar music |
| Discover | Mostly artists you haven't heard before |
| Mix | Familiar and new artists with more frequent changes of style |

Use the **…** menu to hide a song for a week, 30 days or just the current mode. The rule applies to linked copies. Loading failures don't count as skips.

[How the queue is built (RU)](docs/recommendations.md) · [Optional Last.fm analysis (RU)](docs/library-taste.md)

## Rooms

Open **Listen together → Create a room** and enter your name and the room name. The player connects over the internet automatically. Share the invitation privately so friends can paste it into **Join a room**.

Up to eight people can add tracks to the shared queue. The host controls playback. When another song is queued, members can vote to skip the current one. It takes more than half of the room to skip.

Each player fetches its own audio, so a track may be available to only some participants. The room closes when the host leaves. [How rooms work (RU)](docs/listening-rooms-prototype.md).

## Features

| Task | Where to start |
| --- | --- |
| Organize playlists | Pin a playlist in the sidebar. Select tracks with `Ctrl` or `Shift`. Clear the filter and switch to playlist order to drag a selection |
| Listen offline | Download available tracks ahead of time. Search and new streams require a connection |
| Tune the sound | Try a preset on the 10-band equalizer, adjust crossfade and enable volume normalization |
| Sing or play along | Open lyrics for synchronized karaoke, chord diagrams, Songsterr tabs and videos where available |
| Control playback from the desktop | Use media keys, the tray, the mini widget or the overlay. Discord Rich Presence is optional |
| Change the look | Open **Settings → Appearance** for themes, animated backgrounds, video wallpapers, RU / EN and the introductory tour |

<details>
<summary><strong>Keyboard shortcuts and overlay</strong></summary>

| Default shortcut | Action |
| --- | --- |
| `Ctrl+Alt+Space` | Play or pause |
| `Ctrl+Alt+←` / `Ctrl+Alt+→` | Previous or next track |
| `Ctrl+Shift+Space` | Toggle the overlay |

Reassign keys in **Settings → Keyboard shortcuts**. To move the overlay, open **Settings → Integrations → Adjust position**, drag the card and choose **Done**. If an exclusive fullscreen game hides the overlay, try borderless mode.

</details>

## Your data

**Private mode on Windows.** Enable it in **Settings → Overview**, quit via **Exit** in the tray and relaunch. Local music and listening history remain available. The player disables online catalogs, remote artwork, update checks, rooms, network sync and new playback logs. Discord keeps its own settings.

**Backups.** On Windows, the player keeps up to three rotating database snapshots and a separate pre-import snapshot. Keep an independent copy on another drive for disk failure. [Recovery guide (RU)](docs/windows-privacy-recovery.ru.md).

<details>
<summary><strong>Wi-Fi transfer and JSON export</strong></summary>

Open **Settings → Data → Sync**. Scan the QR code on a device with an SM2-compatible client and confirm the transfer direction on your PC. Keep the code private. The copy includes search history and taste exclusions. Audio files and account cookies stay on the device. JSON export is available for older clients.

</details>

<details>
<summary><strong>YouTube and Last.fm</strong></summary>

YouTube may require sign-in under **Settings → Integrations**. A YouTube Data API key is optional and used for official video search.

For genre analysis, add a [Last.fm API key](https://www.last.fm/api/account/create) in **Settings → API** and open **Settings → Statistics**. Analysis sends track titles and artist names to Last.fm. The key stays in local settings and is excluded from library exports. My Wave also works without a key.

</details>

## Development

On Windows x64, install Node.js 24+, npm, rustup, the MSVC C++ build tools, Windows SDK and WebView2. Run these commands from the repository root.

```powershell
rustup toolchain install stable-msvc --profile minimal
rustup target add wasm32-unknown-unknown --toolchain stable-msvc
npm ci
npm run dev
```

[Build and test](docs/development.md) · [Architecture](docs/README.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md)

## Troubleshooting

| Symptom | First step |
| --- | --- |
| A track won't start | Check your connection and look for another upload in combined search |
| YouTube requests sign-in again | Choose **Refresh session** in Integrations to keep your sign-in |
| A local wallpaper disappeared after an update | Select the file again under Appearance |
| Online features are unavailable | Check private mode and fully restart the app after changing it |
| The Rust module won't load | Retry from the startup screen. For local builds, check [WASM setup](docs/development.md) |

[Report a bug](https://github.com/CatJAM223/SoSo-Music/issues) · [Discuss an idea on Telegram](https://t.me/Jopanikita838)

Include the app and OS versions, reproduction steps, expected behavior and actual result. If needed, use **Settings → Data → Open logs** and include only relevant lines. Remove personal data, cookies, tokens and invitations.

## License

© CatJAM223 · [MIT](LICENSE) · [Usage notice](USAGE_NOTICE.txt) · [Font licenses](public/fonts)

The application license grants no rights to music or other third-party content.
