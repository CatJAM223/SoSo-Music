import { useLastFmKeySettings } from '../../hooks/useLastFmKeySettings';
import { t } from '../../../../shared/i18n/locale';
import { useState } from 'react';
import { CircleHelp } from 'lucide-react';

type Props = { active: boolean };
export function SettingsApi({ active }: Props) {
  const lastFm = useLastFmKeySettings(active);
  const [showApiHelp, setShowApiHelp] = useState(false);
  const [youtubeApiKey, setYoutubeApiKey] = useState<string>(() => {
    try {
      return localStorage.getItem('soso_youtube_api_key') || '';
    } catch {
      return '';
    }
  });

  const handleYoutubeApiKeyChange = (val: string) => {
    setYoutubeApiKey(val);
    try {
      if (val.trim()) {
        localStorage.setItem('soso_youtube_api_key', val.trim());
      } else {
        localStorage.removeItem('soso_youtube_api_key');
      }
      window.dispatchEvent(
        new CustomEvent('soso:settings-changed', {
          detail: { key: 'soso_youtube_api_key', value: val.trim() },
        }),
      );
    } catch {}
  };

  if (!active) return null;
  return (
    <div className="settings-page">
      <section className="settings-section youtube-api-settings">
        <h4>YouTube</h4>
        <div className="settings-row settings-api-row">
          <div className="settings-row-copy">
            <strong className="inline-flex items-center gap-2">
              YouTube Data API v3
              <button
                type="button"
                aria-label={t('Что такое ключ YouTube API')}
                aria-expanded={showApiHelp}
                aria-controls="youtube-api-help"
                onClick={() => setShowApiHelp((value) => !value)}
                className="text-zinc-400 hover:text-soso-brand"
              >
                <CircleHelp size={17} />
              </button>
            </strong>
          </div>
          <input
            type="password"
            value={youtubeApiKey}
            onChange={(event) => handleYoutubeApiKeyChange(event.target.value)}
            placeholder={t('Ключ API')}
            aria-label={t('Ключ YouTube Data API')}
          />
        </div>
        {showApiHelp && (
          <p id="youtube-api-help" className="settings-row-note" role="note">
            {t(
              'Необязательный ключ Google для поиска официальных видеоклипов в караоке. Для поиска музыки и прослушивания он не нужен. Создайте проект в Google Cloud, включите YouTube Data API v3 и получите API key в разделе Credentials. Google ограничивает число запросов дневной квотой. Ключ хранится локально в приложении; не публикуйте его.',
            )}
          </p>
        )}
      </section>
      <section className="settings-section lastfm-key-settings" aria-label="Last.fm">
        <h4>Last.fm</h4>
        <div className="settings-row settings-api-row">
          <div className="settings-row-copy">
            <strong>{t('Ключ API Last.fm')}</strong>
            <span>
              {lastFm.configured === null
                ? t('Проверяем…')
                : lastFm.configured
                  ? t('Ключ сохранён')
                  : t('Ключ не добавлен')}
            </span>
          </div>
          <input
            type="password"
            autoComplete="off"
            value={lastFm.key}
            onChange={(event) => lastFm.setKey(event.target.value)}
            maxLength={32}
            placeholder={t('Вставьте API key')}
            aria-label={t('Ключ API Last.fm')}
            disabled={lastFm.busy}
          />
        </div>
        <p className="settings-row-note">
          {t(
            'Ключ нужен для жанрового анализа и рекомендаций Last.fm. Сохраняется только на этом компьютере и не входит в экспорт медиатеки. Укажите API key, а не Shared secret.',
          )}
        </p>
        <div className="settings-inline-actions">
          <a
            className="settings-action"
            href="https://www.last.fm/api/account/create"
            target="_blank"
            rel="noopener noreferrer"
          >
            {t('Получить ключ Last.fm')}
          </a>
          <button
            type="button"
            className="settings-action settings-action-primary"
            disabled={!lastFm.valid || lastFm.busy}
            onClick={() => void lastFm.save()}
          >
            {lastFm.busy ? t('Сохраняем…') : t('Сохранить ключ')}
          </button>
          {lastFm.configured && (
            <button
              type="button"
              className="settings-text-action"
              disabled={lastFm.busy}
              onClick={() => void lastFm.save('')}
            >
              {t('Удалить ключ')}
            </button>
          )}
        </div>
        {lastFm.feedback && (
          <p role="status" className="settings-feedback">
            {lastFm.feedback}
          </p>
        )}
      </section>
    </div>
  );
}
