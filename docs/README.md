[SoSo Music](../README.ru.md) / Документация · [English overview](../README.md) · [Build and test guide](development.md)

# Документация SoSo Music

Если вы слушаете музыку, начните с [краткого руководства](../README.ru.md#быстрый-старт). Если меняете код, откройте [инструкции по сборке](development.md) и [правила участия](../CONTRIBUTING.md).

## По задаче

| Хочу разобраться | Что открыть |
| --- | --- |
| Почему в очереди повторяется артист или жанр | [Путь трека от запроса до очереди](recommendations.md), [правила выбора](recommendations.md#как-меняется-подборка) |
| Какие данные получает Last.fm и что меняет ключ | [Жанровый профиль](library-taste.md) |
| Как пригласить друзей и что синхронизируется | [Комнаты](listening-rooms-prototype.md) |
| Как вернуть медиатеку после импорта | [Снимки базы и приватный режим Windows](windows-privacy-recovery.ru.md) |
| Как воспроизвести ошибку плеера | [Диагностика запуска и буферизации](development.md#local-reports) |
| Как проверить изменения перед отправкой | [Проверки по подсистемам](development.md#checks), [границы модулей](code-quality.md) |
| Что вошло в конкретную версию | [История изменений](../CHANGELOG.md), [заметки к выпускам](releases/), [архив](changelog-archive.ru.md) |

## Как устроен плеер

```mermaid
flowchart LR
    UI["React и WebView"] --> Engine["Движок плеера"]
    UI --> Bridge["Интерфейс команд"]
    Engine --> Bridge
    Engine --> Compute["Rust / WASM"]
    UI --> Karaoke["Караоке / WASM"]
    Bridge --> Tauri["Tauri"]
    Tauri --> Native["Медиа, окна, текст и офлайн"]
    Tauri --> Rooms["Процесс комнат"]
    Tauri --> Library["Библиотека SQLite"]
    Tauri --> Node["Сервисы Node.js"]
    Node --> Library
    Node --> Compute
    Node --> Catalog["Поиск и музыкальные каталоги"]
```

Схема показывает ответственность модулей. Для примера возьмём поиск и запуск песни.

1. [Экран поиска](../src/desktop/ui/pages/SearchView.tsx) получает данные через [общий интерфейс](../src/shared/bridge/platformBridge.ts). [Команды](../src/shared/bridge/desktopApi.ts) связывают методы с каналами приложения.
2. [Tauri](../src-tauri/src/desktop.rs) маршрутизирует команды. [Процесс Node.js](../src/desktop/main/tauriRuntime.ts) регистрирует обработчики каталогов. [Агрегатор](../src/desktop/main/services/musicAggregator.ts) объединяет ответы провайдеров.
3. [Движок](../src/shared/services/playbackEngine.ts) управляет очередью и отменой операций. [Выбор источника](../src/shared/services/playbackSources.ts) и [загрузка](../src/shared/services/playbackSourceLoader.ts) разделены. Если трек найден, но молчит, начните с этих двух модулей.
4. [События аудио](../src/shared/services/playbackAudioEvents.ts) обновляют состояние. [Учёт прослушивания](../src/shared/services/listeningTracker.ts) фиксирует прогресс. За хранение медиатеки отвечает [библиотека SQLite](../native/library-db/).

### Где менять код

| Изменение | Точка входа |
| --- | --- |
| Страницы, навигация, общие компоненты | [Интерфейс ПК](../src/desktop/ui/), [общие компоненты](../src/shared/components/), [переводы](../src/shared/i18n/) |
| Сортировка и распознавание записей | [Адаптеры TypeScript](../src/shared/compute/), [вычислительное ядро](../native/compute-core/src/) |
| Караоке, гитара и видео | [NowPlayingPanel](../src/shared/components/NowPlayingPanel.tsx), [караоке](../native/karaoke/), [поиск текста](../src-tauri/src/lyrics.rs) |
| Протокол комнат и права участников | [Команды Tauri](../src-tauri/src/rooms.rs), [модель комнаты](../native/listening-rooms/src/domain.rs) |
| Сборка и доставка | [Подготовка ресурсов](../scripts/tauri/prepare.mjs), [скрипты выпуска](../scripts/release/), [GitHub Actions](../.github/workflows/) |

## История и измерения

Руководства выше описывают рабочие исходники. Датированные отчёты фиксируют результаты конкретной версии, окружения и набора данных. При сравнении повторите измерение на той же нагрузке.

- [Выпуск 5.1.1](releases/v5.1.1.md), [выпуск 5.1.0](releases/v5.1.0.md) и [измерения Windows 5.0.0](benchmarks/windows-5.0.0.json).
- [Проверка интерфейса на 12 размерах окна](ui-audit-2026-12-15/README.md).
- [Контрольная версия «Волны» 4.1.1](wave-baseline-4.1.1.md) и [исходные замеры](benchmarks/).
- [Ранние улучшения плеера](player-improvements.md), [исследование воспроизведения](playback-verification-2026-11-05.md) и [модель записей в октябре 2026 года](player-engine-domain-wave-2026-10-27.md).

При изменении поведения обновляйте соответствующее руководство и обе версии README. Результаты экспериментов сохраняйте отдельно с указанием версии, условий и команды запуска.
