import { useLocale } from '../../../shared/i18n/useLocale';
import { t } from '../../../shared/i18n/locale';
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent } from 'react';
import { ArrowLeftRight, RotateCcw, Pause, Play, Square } from 'lucide-react';
import type { MusicSource, WaveMood } from '../../../shared/types';
import './WaveControl.css';

type Props = {
  mood: WaveMood;
  source: MusicSource;
  onSelectSource: (source: MusicSource) => void;
  isActive: boolean;
  isPlaying: boolean;
  isLoading: boolean;
  isStarting: boolean;
  onToggle: () => void;
  onSelectMood: (mood: WaveMood) => void;
  onReset: () => void;
};

// Shelf order also determines which illustration is used from the cover sheet.
const records = [
  {
    id: 'default',
    label: 'Поток',
    description: 'Знакомые песни и новые находки в твоих жанрах.',
    color: '#ffc260',
    ink: '#192b2d',
  },
  {
    id: 'energy',
    label: 'Бодрое',
    description: 'Самые энергичные жанры из твоей музыки.',
    color: '#f47d59',
    ink: '#491a1b',
  },
  {
    id: 'chill',
    label: 'Спокойное',
    description: 'Твои треки и находки в самых спокойных жанрах.',
    color: '#83d4c6',
    ink: '#113d44',
  },
  {
    id: 'discover',
    label: 'Открытия',
    description: 'Около 80% треков от новых для тебя артистов.',
    color: '#c0a5ec',
    ink: '#362054',
  },
  {
    id: 'mix',
    label: 'Микс',
    description: 'Примерно поровну знакомых и новых артистов.',
    color: '#f1a4b7',
    ink: '#682c41',
  },
] as const;
const sources = [
  { id: 'all', label: 'Все источники' },
  { id: 'soundcloud', label: 'SoundCloud' },
  { id: 'youtube', label: 'YouTube Music' },
] as const;
type Album = (typeof records)[number];

function recordStyle(record: Album): CSSProperties {
  const row = records.indexOf(record);
  return {
    '--row': row,
    '--paper': record.color,
    '--ink': record.ink,
    '--art-position': row * 25 + '%',
  } as CSSProperties;
}

export function WaveControl({
  mood,
  source,
  onSelectSource,
  isActive,
  isPlaying,
  isLoading,
  isStarting,
  onToggle,
  onSelectMood,
  onReset,
}: Props) {
  useLocale();
  const id = useId();
  const root = useRef<HTMLElement>(null);
  const door = useRef<HTMLButtonElement>(null);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const focusOnOpen = useRef(false);
  const [isOpen, setOpen] = useState(false);
  const [swapped, setSwapped] = useState(false);
  const [exchange, setExchange] = useState<{ record: Album; incoming: boolean } | null>(null);
  const current = records.find((record) => record.id === mood) ?? records[0];
  // The audio engine accepts the latest choice immediately. If its predecessor
  // has already left the shelf, rewind that same case before fetching another.
  useLayoutEffect(() => {
    if (!exchange?.incoming || !root.current) return;
    const direction = current === exchange.record ? 1 : -1;
    for (const animation of root.current.getAnimations({ subtree: true })) {
      if (
        animation instanceof CSSAnimation &&
        (animation.animationName === 'wave-move-cover' ||
          animation.animationName === 'wave-move-record')
      ) {
        animation.updatePlaybackRate(direction);
      }
    }
  }, [current, exchange]);
  const currentLabel = mood === 'favorites' ? t('Избранное') : t(current.label);
  const playing = isActive && isPlaying;
  const toggleLabel = isLoading
    ? t('Отменить загрузку волны')
    : playing
      ? t('Приостановить волну')
      : t('Включить волну');
  const doorLabel = isOpen ? t('Закрыть шкафчик') : t('Открыть шкафчик с режимами волны');
  const swapLabel = t('Поменять местами проигрыватель и шкафчик');
  const resetLabel = t('Сбросить волну: новая подборка');
  const close = () => {
    setOpen(false);
    setExchange(null);
    door.current?.focus({ preventScroll: true });
  };

  useLayoutEffect(() => {
    if (isOpen && focusOnOpen.current) {
      focusOnOpen.current = false;
      buttons.current[records.indexOf(current)]?.focus({ preventScroll: true });
    }
  }, [isOpen, current]);

  useEffect(() => {
    if (!isOpen) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) {
        setOpen(false);
        setExchange(null);
      }
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      close();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [isOpen]);

  function navigate(event: KeyboardEvent<HTMLButtonElement>, i: number) {
    const count = records.length;
    const next = {
      ArrowDown: (i + 1) % count,
      ArrowRight: (i + 1) % count,
      ArrowUp: (i + count - 1) % count,
      ArrowLeft: (i + count - 1) % count,
      Home: 0,
      End: count - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    buttons.current[next]?.focus();
  }

  function choose(record: Album) {
    if (record.id === mood) {
      if (!playing && !isLoading) onToggle();
      return;
    }
    if (
      !exchange &&
      current !== record &&
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      setExchange({ record: current, incoming: false });
    }
    onSelectMood(record.id);
    if (isActive && !isPlaying && !isLoading) onToggle();
  }

  return (
    <section
      ref={root}
      className="wave-control"
      aria-labelledby={id + '-title'}
      data-settings-open={isOpen}
      data-swapped={swapped}
      data-playing={playing}
      data-changing={!!exchange}
      data-mood={mood}
      style={recordStyle(current)}
    >
      <h1 className="wave-control-heading" id={id + '-title'}>
        {t('Моя волна')}
      </h1>
      <div className="wave-scene">
        <div className="wave-control-stage">
          <div className="wave-turntable">
            <button
              className="wave-deck"
              type="button"
              onClick={onToggle}
              aria-label={toggleLabel}
              aria-description={currentLabel}
              aria-busy={isLoading}
            >
              {!exchange && <span className="wave-record" aria-hidden="true" />}
              <span className="wave-spindle" aria-hidden="true" />
              {!exchange && (
                <span className="wave-action" aria-hidden="true">
                  {isLoading ? <Square /> : playing ? <Pause /> : <Play />}
                </span>
              )}
              <span className="wave-action-hint" aria-hidden="true">
                {toggleLabel}
              </span>
              <span className="wave-arm" aria-hidden="true" />
            </button>
            <div className="wave-deck-controls">
              <button
                type="button"
                className="wave-reset"
                title={resetLabel}
                aria-label={resetLabel}
                disabled={isLoading || !!exchange}
                onClick={onReset}
              >
                <RotateCcw aria-hidden="true" />
              </button>
              <button
                type="button"
                className="wave-swap"
                title={swapLabel}
                aria-label={swapLabel}
                aria-pressed={swapped}
                disabled={!!exchange}
                onClick={() => setSwapped(!swapped)}
              >
                <ArrowLeftRight aria-hidden="true" />
              </button>
            </div>
          </div>
          <span role="status" className="sr-only">
            {isStarting || isLoading
              ? t('Подбираю трек…')
              : exchange
                ? t('Меняем пластинку…')
                : currentLabel}
          </span>
          <div className="wave-cabinet">
            <div className="wave-door-track">
              <div className="wave-door">
                <button
                  ref={door}
                  type="button"
                  className="wave-settings"
                  aria-label={doorLabel}
                  aria-expanded={isOpen}
                  aria-controls={id + '-modes ' + id + '-sources'}
                  onClick={(event) => {
                    if (isOpen) close();
                    else {
                      focusOnOpen.current = event.detail === 0;
                      setOpen(true);
                    }
                  }}
                >
                  <span>{t('режимы волны')}</span>
                </button>
              </div>
            </div>
            <div
              id={id + '-modes'}
              className="wave-modes"
              role="group"
              aria-label={t('Режимы моей волны')}
              inert={!isOpen}
            >
              {records.map((record, i) => (
                <Fragment key={record.id}>
                  <button
                    ref={(el) => {
                      buttons.current[i] = el;
                    }}
                    type="button"
                    className="wave-sleeve"
                    data-wave-mode={record.id}
                    data-moving={
                      exchange?.record === record ? (exchange.incoming ? 'in' : 'out') : undefined
                    }
                    aria-pressed={record.id === mood}
                    aria-label={t(record.label)}
                    aria-describedby={id + '-' + record.id}
                    style={recordStyle(record)}
                    onKeyDown={(event) => navigate(event, i)}
                    onClick={() => choose(record)}
                  >
                    <span>{t(record.label)}</span>
                  </button>
                  <div
                    className="wave-mode-tip"
                    role="tooltip"
                    id={id + '-' + record.id}
                    style={recordStyle(record)}
                  >
                    {t(record.description)}
                  </div>
                </Fragment>
              ))}
            </div>
            <div
              className="wave-sources"
              id={id + '-sources'}
              role="group"
              aria-label={t('Источник моей волны')}
              inert={!isOpen}
            >
              {sources.map((option) => (
                <button
                  type="button"
                  key={option.id}
                  data-wave-source={option.id}
                  aria-label={t(option.label)}
                  aria-pressed={source === option.id}
                  onClick={() => onSelectSource(option.id)}
                >
                  {option.id === 'all' ? t('Все') : option.label}
                </button>
              ))}
            </div>
          </div>
          {exchange && (
            <div
              key={exchange.incoming ? 'incoming-' + exchange.record.id : 'outgoing'}
              aria-hidden="true"
              className="wave-transfer"
              data-incoming={exchange.incoming}
              style={recordStyle(exchange.record)}
            >
              <div className="wave-jacket">
                <div className="wave-jacket-face">{t(exchange.record.label)}</div>
                <div className="wave-jacket-spine">{t(exchange.record.label)}</div>
                <div className="wave-jacket-side" />
                <div className="wave-jacket-side wave-jacket-side-right" />
              </div>
              <div
                className="wave-record"
                onAnimationEnd={(event) => {
                  if (event.animationName !== 'wave-move-record') return;
                  setExchange(
                    exchange.incoming && current === exchange.record
                      ? null
                      : { record: current, incoming: true },
                  );
                }}
              />
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
