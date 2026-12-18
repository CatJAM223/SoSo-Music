import { SettingsEqualizer } from './SettingsEqualizer';
import { t } from '../../../../shared/i18n/locale';
import { useState } from 'react';
import { useAudioControls, useAudioState } from '../../../../shared/context/AudioContext';

export function SettingsAudio() {
  const { setCrossfadeDuration, toggleVolumeNormalization } = useAudioControls();
  const { crossfadeDuration, isVolumeNormalizationEnabled } = useAudioState();
  const [isKaraokeChordsEnabled, setIsKaraokeChordsEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem('soso_karaoke_chords') === 'true';
    } catch {
      return false;
    }
  });

  const toggleKaraokeChords = () => {
    setIsKaraokeChordsEnabled((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('soso_karaoke_chords', String(next));
        window.dispatchEvent(
          new CustomEvent('soso:settings-changed', {
            detail: { key: 'soso_karaoke_chords', value: next },
          }),
        );
      } catch {}
      return next;
    });
  };

  const [guitarMode, setGuitarMode] = useState<'chords' | 'tabs'>(() => {
    try {
      return (localStorage.getItem('soso_guitar_mode') as 'chords' | 'tabs') || 'chords';
    } catch {
      return 'chords';
    }
  });

  const handleSetGuitarMode = (mode: 'chords' | 'tabs') => {
    setGuitarMode(mode);
    try {
      localStorage.setItem('soso_guitar_mode', mode);
      window.dispatchEvent(
        new CustomEvent('soso:settings-changed', {
          detail: { key: 'soso_guitar_mode', value: mode },
        }),
      );
    } catch {}
  };

  const [isFindClipsEnabled, setIsFindClipsEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem('soso_find_clips') !== 'false';
    } catch {
      return true;
    }
  });

  const toggleFindClips = () => {
    setIsFindClipsEnabled((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('soso_find_clips', String(next));
        window.dispatchEvent(
          new CustomEvent('soso:settings-changed', {
            detail: { key: 'soso_find_clips', value: next },
          }),
        );
      } catch {}
      return next;
    });
  };

  return (
    <div className="settings-detail animate-fade-in">
      <section className="settings-detail-section">
        <h3>{t('Звук')}</h3>
        <div className="settings-row">
          <div className="settings-row-copy">
            <strong>{t('Одинаковая громкость')}</strong>
            <span>{t('Целевой диапазон −16…−14 LUFS с защитой от пиков')}</span>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={isVolumeNormalizationEnabled}
            aria-label={t('Одинаковая громкость')}
            className={'settings-switch ' + (isVolumeNormalizationEnabled ? 'enabled' : '')}
            onClick={toggleVolumeNormalization}
          >
            <span />
          </button>
        </div>
        <div className="settings-row">
          <div className="settings-row-copy">
            <strong>{t('Плавный переход')}</strong>
          </div>
          <div className="settings-row-control settings-range-control">
            <input
              type="range"
              min="0"
              max="12"
              step="1"
              value={crossfadeDuration}
              onChange={(event) => setCrossfadeDuration(Number(event.target.value))}
              aria-label={t('Длительность плавного перехода')}
            />
            <span>{crossfadeDuration === 0 ? t('Выкл') : t('{0} сек', crossfadeDuration)}</span>
          </div>
        </div>
      </section>

      <SettingsEqualizer />

      <section className="settings-detail-section">
        <h3>{t('Караоке')}</h3>
        <div className="settings-row">
          <div className="settings-row-copy">
            <strong>{t('Аккорды в караоке')}</strong>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={isKaraokeChordsEnabled}
            aria-label={t('Аккорды в караоке')}
            className={`settings-switch ${isKaraokeChordsEnabled ? 'enabled' : ''}`}
            onClick={toggleKaraokeChords}
          >
            <span />
          </button>
        </div>
        <div className="settings-row">
          <div className="settings-row-copy">
            <strong>{t('Режим для гитары')}</strong>
          </div>
          <div className="settings-segmented" role="group" aria-label={t('Режим для гитары')}>
            <button
              type="button"
              className={guitarMode === 'chords' ? 'selected' : ''}
              onClick={() => handleSetGuitarMode('chords')}
            >
              {t('Аккорды')}
            </button>
            <button
              type="button"
              className={guitarMode === 'tabs' ? 'selected' : ''}
              onClick={() => handleSetGuitarMode('tabs')}
            >
              {t('Табы')}
            </button>
          </div>
        </div>
        <div className="settings-row">
          <div className="settings-row-copy">
            <strong>{t('Искать клип')}</strong>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={isFindClipsEnabled}
            aria-label={t('Искать клип')}
            className={`settings-switch ${isFindClipsEnabled ? 'enabled' : ''}`}
            onClick={toggleFindClips}
          >
            <span />
          </button>
        </div>
      </section>
    </div>
  );
}
