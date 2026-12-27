[Документация](README.md) / Качество кода

# Границы модулей и проверка изменений

Перед правкой определите, кто принимает решение, кто хранит состояние и какой тест заметит регрессию. [Схема приложения](README.md#как-устроен-плеер) показывает связь React, Tauri, Node.js и Rust.

## Базовые проверки

```sh
npm run lint
npm run format:check
npm run architecture:check
```

`lint` запускает проверку типов и Oxlint, включая правила React Hooks и ключи JSX. Формат задаёт [Prettier](../.prettierrc.json). Команда `format:check` проверяет файлы без записи, `npm run format` меняет их на диске. Состав проверок для конкретной задачи приведён в [руководстве разработчика](development.md#checks).

## Как искать причину ошибки воспроизведения

| Симптом | С чего начать | Что должно сохраниться |
| --- | --- | --- |
| После быстрого переключения заиграл прежний трек | [Отмена запросов](../src/shared/services/playbackTaskScope.ts), [движок](../src/shared/services/playbackEngine.ts) | Поздний ответ не заменяет новый источник. Пауза отменяет незавершённую загрузку |
| Аудио не запускается | [Источник](../src/shared/services/playbackSources.ts), [загрузчик](../src/shared/services/playbackSourceLoader.ts), [HLS](../src/shared/services/hlsAudio.ts), [прямой поток](../src/shared/services/progressiveAudio.ts) | Начальная позиция и общий лимит ожидания учитываются при смене потока |
| Воспроизведение остановилось после старта | [Декодер](../src/shared/services/decoderProgress.ts), [буферизация](../src/shared/services/stallRecovery.ts), [восстановление](../src/shared/services/playbackRecoveryController.ts) | Временный сбой сохраняет позицию и не ухудшает профиль вкуса |
| Очередь изменилась в момент перехода | [Очередь](../src/shared/services/playbackQueue.ts), [переходы](../src/shared/services/trackTransitions.ts) | После ожидания проверяется актуальность записи и освобождается предыдущий источник |
| На экране старые данные или неверное время | [Состояние](../src/shared/services/playbackState.ts), [события](../src/shared/services/playbackAudioEvents.ts), [учёт времени](../src/shared/services/listeningTracker.ts) | Подписки снимаются при смене аудиоэлемента. История учитывает фактическое прослушивание |

## Другие подсистемы

- **Поиск.** [Каталог YouTube](../src/desktop/main/services/youtubeCatalogSearch.ts), [релизы артиста](../src/desktop/main/services/youtubeArtistCatalog.ts) и [альбомы](../src/desktop/main/services/youtubeAlbumCatalog.ts) разделены. При изменении пагинации проверьте [общий клиент](../src/desktop/main/services/youtubeCatalogClient.ts). Для жанров проверьте [метаданные](../src/shared/utils/genreSearch.ts) и [состав каталога](../src/shared/services/genreCatalog.ts).
- **Волна.** Отменой управляет [waveRequests](../src/shared/services/waveRequests.ts). При изменении рекомендаций проверяйте отдельно [сбор кандидатов, оценку и перестановки](recommendations.md). При смене режима или источника старый запрос теряет право менять очередь.
- **Тексты и видео.** [NowPlayingPanel](../src/shared/components/NowPlayingPanel.tsx) связывает состояние плеера с [представлением караоке на Rust](../native/karaoke/). [Поиск и кэш текста](../src-tauri/src/lyrics.rs) находятся в Tauri. [Гитара](../src/shared/components/useGuitarPanel.tsx) и [видео](../src/shared/hooks/useTrackVideo.ts) имеют отдельный жизненный цикл.
- **Настройки.** [SettingsModal](../src/desktop/ui/components/modals/SettingsModal.tsx) отвечает за навигацию. Проверяйте очистку подписок при закрытии, повторное открытие, управление клавиатурой и обе [локализации](../src/shared/i18n/). Названия песен и пользовательских плейлистов сохраняются в исходном виде.
- **Данные.** [Обработчики Tauri](../src-tauri/src/desktop.rs) и [процесс сервисов](../src/desktop/main/tauriRuntime.ts) используют [нативную библиотеку](../native/library-db/). Проверяйте, что связанные изменения медиатеки сохраняются вместе, а интерфейс обновляется после успешной записи.

## Как проверять поведение

1. Воспроизведите проблему на изолированных данных. Проверьте обычный случай и отмену во время ожидания.
2. Если тесту нужен фрагмент исходника, используйте [TypeScript AST](../tests/helpers/sourceInspection.mjs). Привязка к номеру строки или пробелам ломается после форматирования.
3. При переносе вычислений в Rust оставьте одну рабочую реализацию. Сравните результаты на тех же входных данных и измерьте полную стоимость вызова с упаковкой. [Правила миграции](../CONTRIBUTING.md#moving-computations-to-rust).
4. В описании изменения укажите проверенные сценарии и ограничения. Локальные заглушки позволяют проверить обработку ошибок, а доступность внешнего каталога требует отдельной проверки.
