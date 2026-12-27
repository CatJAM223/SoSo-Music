import { personalWave } from '../services/wavePersonal';
import { emitToast } from '../context/ToastContext';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MoreHorizontal } from 'lucide-react';
import { useLocale } from '../i18n/useLocale';
import { t } from '../i18n/locale';
import { useTastePolicy, setTasteExcluded } from '../hooks/useTastePolicy';
import { tasteContextId, tasteTrackId } from '../utils/tastePolicy';
import type { TasteExclusionScope } from '../types/tastePolicy';
import type { Track } from '../types';
import { useAudioControls, useAudioState } from '../context/AudioContext';
import { getWaveArtistNames, normalizeWaveArtist } from '../utils/waveIdentity';
import { isYouTubeItemDisabled } from '../services/youtubeAvailability';

const actionClass =
  'w-full text-left rounded-lg p-2 text-sm hover:bg-slate-100 dark:hover:bg-zinc-800 focus-visible:bg-slate-100 dark:focus-visible:bg-zinc-800';

export function TasteContextMenu({
  scope,
  id,
  label,
  onAdd,
  onRemove,
  track,
  player = false,
}: {
  scope: TasteExclusionScope;
  id: string | number;
  label: string;
  onAdd?: () => void;
  onRemove?: () => void;
  track?: Track;
  player?: boolean;
}) {
  useLocale();
  const { isWaveActive, waveMood, waveHiddenArtists = [] } = useAudioState();
  const { startTrackMix, hideWaveArtist, unhideWaveArtist, stopWave } = useAudioControls();
  const policy = useTastePolicy(),
    key = scope === 'track' ? tasteTrackId(id) : tasteContextId(id);
  const excluded = policy.exclusions.some((row) => row.scope === scope && row.id === key);
  const [open, setOpen] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [position, setPosition] = useState({ left: 8, top: 8 });
  const popupId = useId();
  const popup = useRef<HTMLDivElement>(null),
    button = useRef<HTMLButtonElement>(null),
    mounted = useRef(true);
  const closeAndFocus = () => {
    setOpen(false);
    button.current?.focus({ preventScroll: true });
  };
  const rules = track && open ? personalWave.read(track) : undefined;
  const blocked = rules?.blocked?.includes(waveMood);
  const hidden = (rules?.until || 0) > Date.now();
  const modeName = waveMood
    ? {
        chill: t('Спокойное'),
        energy: t('Бодрое'),
        default: t('Поток'),
        mix: t('Микс'),
        discover: t('Открытия'),
        favorites: t('Избранное'),
      }[waveMood]
    : '';
  function changeRule(days?: number) {
    if (!track) return;
    const before = personalWave.read(track);
    if (days === undefined) personalWave.toggle(track, waveMood);
    else personalWave.hide(track, days);
    closeAndFocus();
    window.dispatchEvent(new Event('soso:wave-rule'));
    emitToast(t('Настройки волны обновлены'), 'success', 6000, {
      label: t('Отменить'),
      run: () => {
        const current = personalWave.read(track);
        personalWave.save(track, {
          ...current,
          ...(days === undefined ? { blocked: before.blocked } : { until: before.until }),
        });
        window.dispatchEvent(new Event('soso:wave-rule'));
      },
    });
  }
  const artists = open && track && isWaveActive ? getWaveArtistNames(track) : [];
  const hiddenKeys = new Set(open ? waveHiddenArtists.map(({ key }) => key) : []);
  const availableArtists = artists.filter((artist) => !hiddenKeys.has(normalizeWaveArtist(artist)));
  const hiddenArtists = player
    ? waveHiddenArtists
    : waveHiddenArtists.filter(({ key }) =>
        artists.some((name) => normalizeWaveArtist(name) === key),
      );
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useLayoutEffect(() => {
    if (!open) return;
    const rect = button.current?.getBoundingClientRect();
    if (rect)
      setPosition({
        left: Math.max(8, Math.min(rect.right - 256, window.innerWidth - 264)),
        top: Math.max(
          8,
          Math.min(rect.bottom + 6, window.innerHeight - (popup.current?.offsetHeight ?? 0) - 8),
        ),
      });
    popup.current
      ?.querySelector<HTMLButtonElement>('button:not([disabled])')
      ?.focus({ preventScroll: true });
  }, [open, id]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (
        !popup.current?.contains(event.target as Node) &&
        !button.current?.contains(event.target as Node)
      )
        setOpen(false);
    };
    const close = () => setOpen(false);
    const scroll = (event: Event) => {
      if (!(event.target instanceof Node) || !popup.current?.contains(event.target)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        button.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    window.addEventListener('scroll', scroll, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
      window.removeEventListener('scroll', scroll, true);
      window.removeEventListener('resize', close);
    };
  }, [open]);
  const action = excluded ? t('Снова учитывать во вкусе') : t('Не учитывать во вкусе');
  const actionsLabel = player ? t('Действия с текущим треком') : t('Настройки вкуса');
  return (
    <div className="shrink-0" onClick={(event) => event.stopPropagation()}>
      <button
        ref={button}
        type="button"
        aria-label={actionsLabel}
        aria-expanded={open}
        aria-controls={open ? popupId : undefined}
        title={excluded ? t('Исключено из профиля вкуса') : actionsLabel}
        className="p-2 rounded-full hover:bg-slate-200 dark:hover:bg-zinc-700"
        onClick={() => {
          setOpen((value) => !value);
          setError('');
        }}
      >
        <MoreHorizontal size={16} />
      </button>
      {open &&
        createPortal(
          <div
            ref={popup}
            id={popupId}
            role="group"
            aria-label={actionsLabel}
            style={{
              position: 'fixed',
              left: position.left,
              top: position.top,
              zIndex: 10000,
              width: 256,
              maxHeight: 'calc(100vh - 16px)',
              overflowY: 'auto',
            }}
            onClick={(event) => event.stopPropagation()}
            className="p-2 rounded-xl bg-white dark:bg-zinc-900 border border-slate-300 dark:border-zinc-700 shadow-xl"
          >
            {onAdd && (
              <button
                type="button"
                className={actionClass}
                onClick={() => {
                  setOpen(false);
                  onAdd();
                }}
              >
                {t('Добавить в плейлист')}
              </button>
            )}
            {onRemove && (
              <button
                type="button"
                className={actionClass}
                onClick={() => {
                  closeAndFocus();
                  onRemove();
                }}
              >
                {t('Убрать из плейлиста')}
              </button>
            )}
            {track && !isYouTubeItemDisabled(track) && (
              <button
                type="button"
                className={actionClass}
                onClick={() => {
                  closeAndFocus();
                  void startTrackMix(track);
                }}
              >
                {t('Микс по треку')}
              </button>
            )}
            {track && isWaveActive && waveMood && (
              <button type="button" className={actionClass} onClick={() => changeRule()}>
                {blocked
                  ? t('Вернуть в режим «{0}»', modeName)
                  : t('Не подходит для режима «{0}»', modeName)}
              </button>
            )}
            {track &&
              (hidden ? (
                <button type="button" className={actionClass} onClick={() => changeRule(0)}>
                  {t('Снова предлагать в волне')}
                </button>
              ) : (
                <>
                  <button type="button" className={actionClass} onClick={() => changeRule(7)}>
                    {t('Скрыть из волны на неделю')}
                  </button>
                  <button type="button" className={actionClass} onClick={() => changeRule(30)}>
                    {t('Скрыть из волны на 30 дней')}
                  </button>
                </>
              ))}
            {availableArtists.map((artist) => (
              <button
                type="button"
                key={artist}
                className={actionClass}
                onClick={() => {
                  closeAndFocus();
                  hideWaveArtist(artist);
                }}
              >
                {t('Скрыть {0} до конца сессии', artist)}
              </button>
            ))}
            {hiddenArtists.map(({ key, name }) => (
              <button
                type="button"
                key={key}
                className={actionClass}
                onClick={() => {
                  closeAndFocus();
                  unhideWaveArtist(key);
                }}
              >
                {t('Снова рекомендовать {0}', name)}
              </button>
            ))}
            {player && isWaveActive && (
              <button
                type="button"
                className={actionClass}
                onClick={() => {
                  closeAndFocus();
                  stopWave();
                }}
              >
                {t('Завершить Мою волну')}
              </button>
            )}
            <button
              type="button"
              disabled={busy || policy.revision < 0 || !key}
              aria-pressed={excluded}
              className={actionClass + ' disabled:opacity-50'}
              onClick={async () => {
                setBusy(true);
                setError('');
                try {
                  await setTasteExcluded({
                    scope,
                    id: key,
                    label,
                    excluded: !excluded,
                    ...(scope === 'track' && !excluded && track?.artist?.name
                      ? {
                          recording: {
                            title: track.title,
                            artist: track.artist.name,
                            duration: track.duration,
                          },
                        }
                      : {}),
                  });
                  if (mounted.current) {
                    closeAndFocus();
                  }
                } catch {
                  if (mounted.current) setError(t('Не удалось изменить настройку вкуса.'));
                } finally {
                  if (mounted.current) setBusy(false);
                }
              }}
            >
              {action}
            </button>
            {error && (
              <p role="alert" className="p-2 text-xs text-red-500">
                {error}
              </p>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
