import { useOverlaySettings } from '../../hooks/useOverlaySettings';
import { t } from '../../../../shared/i18n/locale';
import { useYouTubeAccountSettings } from '../../hooks/useYouTubeAccountSettings';
import React, { useState, useEffect, useId } from 'react';
import { CircleHelp, Move } from 'lucide-react';
import discordSymbol from '../../assets/discord-symbol.svg';
import soundcloudSymbol from '../../assets/soundcloud-symbol.webp';
import type { ZapretCheckResult } from '../../../../shared/types';
import {
  DEFAULT_OVERLAY_OPACITY,
  MIN_OVERLAY_OPACITY,
} from '../../../../shared/utils/desktopControls';

type Props = { active: boolean; isDiscordEnabled: boolean; onToggleDiscord: () => void };
export function SettingsIntegrations({ active, isDiscordEnabled, onToggleDiscord }: Props) {
  const overlay = useOverlaySettings(active);
  const overlayOpacityId = useId();
  const [showYouTubeSessionHelp, setShowYouTubeSessionHelp] = useState(false);
  const { youtubeAccount, youtubeAccountBusy, youtubeAccountFeedback, handleYouTubeAccount } =
    useYouTubeAccountSettings(true);
  // Zapret DPI Integration State & Handlers
  const [zapretStatus, setZapretStatus] = useState<ZapretCheckResult | null>(null);
  const [isZapretScanning, setIsZapretScanning] = useState(false);
  const [isZapretApplying, setIsZapretApplying] = useState(false);
  const [zapretFeedback, setZapretFeedback] = useState<string | null>(null);
  const [zapretFeedbackType, setZapretFeedbackType] = useState<'success' | 'error' | null>(null);
  const handleScanZapret = async () => {
    if (!window.desktopAPI?.findZapretConfig) return;
    setIsZapretScanning(true);
    setZapretFeedback(null);
    setZapretFeedbackType(null);
    try {
      const res = await window.desktopAPI.findZapretConfig();
      setZapretStatus(res);
    } catch (e: any) {
      setZapretFeedback(t('Ошибка поиска: {0}', e?.message || 'Не удалось выполнить поиск'));
      setZapretFeedbackType('error');
    } finally {
      setIsZapretScanning(false);
    }
  };

  const handleApplyZapret = async () => {
    if (!window.desktopAPI?.applyZapretDomains) return;
    setIsZapretApplying(true);
    setZapretFeedback(null);
    setZapretFeedbackType(null);
    try {
      const res = await window.desktopAPI.applyZapretDomains();
      setZapretFeedback(res.message);
      setZapretFeedbackType(res.success ? 'success' : 'error');
      if (res.success && zapretStatus) {
        setZapretStatus({
          ...zapretStatus,
          hasSoundcloud: true,
          hasSndcdn: true,
          hasSoundcloudCloud: true,
        });
      }
    } catch (e: any) {
      setZapretFeedback(t('Ошибка записи: {0}', e?.message || 'Сбой доступа'));
      setZapretFeedbackType('error');
    } finally {
      setIsZapretApplying(false);
    }
  };

  const handleSelectZapretFile = async () => {
    if (!window.desktopAPI?.selectZapretFile) return;
    try {
      const res = await window.desktopAPI.selectZapretFile();
      if (!res.canceled && res.checkResult) {
        setZapretStatus(res.checkResult);
        setZapretFeedback(t('Выбран файл: {0}', res.filePath));
        setZapretFeedbackType(null);
      }
    } catch (e: any) {
      setZapretFeedback(t('Ошибка: {0}', e?.message));
      setZapretFeedbackType('error');
    }
  };

  const scanOnOpen = React.useEffectEvent(() => {
    if (!zapretStatus && !isZapretScanning) void handleScanZapret();
  });
  useEffect(() => {
    if (active) scanOnOpen();
  }, [active]);
  if (!active) return null;
  return (
    <div className="settings-page">
      <section className="settings-section overlay-integration-settings">
        <h4>{t('Оверлей плеера')}</h4>
        <div className="settings-row">
          <div className="settings-row-copy">
            <strong>{t('Включить оверлей')}</strong>
          </div>
          <button
            type="button"
            role="switch"
            aria-label={t('Включить оверлей')}
            aria-checked={overlay.enabled === true}
            className={'settings-switch' + (overlay.enabled ? ' enabled' : '')}
            disabled={
              overlay.enabled === null ||
              overlay.busy ||
              !window.desktopAPI?.setPlayerOverlayEnabled
            }
            onClick={() => void overlay.save(!overlay.enabled)}
          >
            <span />
          </button>
        </div>
        <p className="settings-row-note">
          {t('В играх используйте оконный режим или окно без рамок.')}
        </p>
        <div className="settings-row">
          <label className="settings-row-copy" htmlFor={overlayOpacityId}>
            <strong>{t('Непрозрачность оверлея')}</strong>
          </label>
          <div className="settings-row-control settings-range-control overlay-opacity-control">
            <input
              id={overlayOpacityId}
              ref={overlay.opacityInput}
              type="range"
              min={MIN_OVERLAY_OPACITY}
              max={DEFAULT_OVERLAY_OPACITY}
              step={1}
              value={overlay.opacity ?? DEFAULT_OVERLAY_OPACITY}
              aria-valuetext={overlay.opacity === null ? undefined : overlay.opacity + '%'}
              disabled={overlay.opacity === null || !window.desktopAPI?.setPlayerOverlayOpacity}
              onChange={(event) => overlay.setOpacity(event.currentTarget.valueAsNumber)}
            />
            <span aria-hidden="true">{overlay.opacity === null ? '—' : overlay.opacity + '%'}</span>
          </div>
        </div>
        <div className="settings-row overlay-position-row">
          <div className="settings-row-copy">
            <strong>{t('Положение на экране')}</strong>
          </div>
          <button
            type="button"
            className="settings-action"
            disabled={
              overlay.enabled !== true || overlay.busy || !window.desktopAPI?.editPlayerOverlay
            }
            onClick={() => void overlay.edit()}
          >
            <Move size={15} />
            {t('Настроить положение')}
          </button>
        </div>
        {overlay.error && (
          <p role="alert" className="settings-feedback error">
            {overlay.error}
          </p>
        )}
      </section>

      <section className="settings-section">
        <h4>YouTube Music</h4>
        <div className="settings-row">
          <div className="settings-row-copy">
            <strong>{t('Аккаунт YouTube')}</strong>
            <span>
              {youtubeAccount.connected
                ? t('Сессия подключена')
                : youtubeAccount.loginOpen
                  ? t('Завершите вход в окне YouTube')
                  : t('Вход помогает, когда YouTube требует проверку на бота')}
            </span>
          </div>
          <div className="settings-inline-actions">
            {youtubeAccount.connected && (
              <button
                type="button"
                className="settings-action"
                disabled={youtubeAccountBusy || !window.desktopAPI?.refreshYouTubeSession}
                onClick={() => void handleYouTubeAccount('refresh')}
              >
                {youtubeAccountBusy ? t('Подождите…') : t('Обновить сессию')}
              </button>
            )}
            <button
              type="button"
              className="settings-action"
              disabled={youtubeAccountBusy}
              onClick={() => void handleYouTubeAccount('connect')}
            >
              {youtubeAccount.loginOpen
                ? t('Открыть окно')
                : youtubeAccount.connected
                  ? t('Открыть YouTube')
                  : t('Войти')}
            </button>
            {youtubeAccount.connected && (
              <button
                type="button"
                className="settings-action"
                disabled={youtubeAccountBusy}
                onClick={() => void handleYouTubeAccount('disconnect')}
              >
                {t('Отключить')}
              </button>
            )}
          </div>
        </div>
        <div className="settings-row">
          <div className="settings-row-copy">
            <strong>
              {t('Сессия из браузера')}{' '}
              <button
                type="button"
                aria-label={t('Как подключить сессию YouTube')}
                aria-expanded={showYouTubeSessionHelp}
                aria-controls="youtube-session-help"
                className="text-zinc-400 hover:text-soso-brand"
                onClick={() => setShowYouTubeSessionHelp((value) => !value)}
              >
                <CircleHelp size={17} />
              </button>
            </strong>
            <span>{t('Если Google не разрешает войти в окне приложения')}</span>
          </div>
          <button
            type="button"
            className="settings-action"
            disabled={youtubeAccountBusy}
            onClick={() => void handleYouTubeAccount('import')}
          >
            {youtubeAccountBusy ? t('Подождите…') : t('Импорт сессии')}
          </button>
        </div>
        {showYouTubeSessionHelp && (
          <div id="youtube-session-help" className="settings-info-block" role="note">
            <p>
              {t(
                'Войдите в YouTube в приватном окне браузера и экспортируйте cookies только для youtube.com в файл Netscape (.txt) или JSON. Закройте приватное окно и выберите файл через «Импорт сессии».',
              )}
            </p>
            <p>
              {t(
                'Файл даёт доступ к вашей сессии: храните его у себя и никому не отправляйте. Приложение сохраняет подключение локально, отдельно от медиатеки. Если сессия истечёт, её потребуется подключить заново.',
              )}
            </p>
          </div>
        )}
        {(youtubeAccountFeedback || youtubeAccount.error) && (
          <p
            className={
              'settings-feedback' +
              (youtubeAccount.error || !youtubeAccountFeedback.startsWith(t('Кэш сессии обновлён'))
                ? ' error'
                : '')
            }
            role={youtubeAccount.error ? 'alert' : 'status'}
          >
            {youtubeAccount.error || youtubeAccountFeedback}
          </p>
        )}
      </section>
      <section className="settings-section">
        <h4>{t('Подключения')}</h4>
        <div className="settings-row">
          <div className="settings-row-copy settings-integration-label">
            <span className="settings-integration-badge discord" aria-hidden="true">
              <img src={discordSymbol} alt="" />
            </span>
            <strong>Discord Rich Presence</strong>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={isDiscordEnabled}
            aria-label="Discord Rich Presence"
            className={'settings-switch' + (isDiscordEnabled ? ' enabled' : '')}
            onClick={onToggleDiscord}
          >
            <span />
          </button>
        </div>
      </section>
      <section className="settings-section">
        <h4 className="settings-integration-heading">
          <span className="settings-integration-badge soundcloud" aria-hidden="true">
            <img src={soundcloudSymbol} alt="" />
          </span>
          {t('Доступ к SoundCloud')}
        </h4>
        <div className="settings-row">
          <div className="settings-row-copy">
            <strong>{t('Список Zapret')}</strong>
          </div>
          <button
            type="button"
            className="settings-action"
            onClick={handleScanZapret}
            disabled={isZapretScanning}
          >
            {isZapretScanning ? t('Проверяем…') : t('Проверить')}
          </button>
        </div>
        <div className="settings-info-block">
          {zapretStatus?.found && (
            <p>
              {t('Найден файл: ')}
              <code>{zapretStatus.path}</code>
            </p>
          )}
          {isZapretScanning ? (
            <p className="settings-zapret-status checking" role="status">
              {t('Проверяем домены…')}
            </p>
          ) : zapretStatus ? (
            <p
              className={`settings-zapret-status ${zapretStatus.found && zapretStatus.hasSoundcloud && zapretStatus.hasSndcdn && zapretStatus.hasSoundcloudCloud ? 'success' : 'error'}`}
              role="status"
            >
              {zapretStatus.found
                ? zapretStatus.hasSoundcloud &&
                  zapretStatus.hasSndcdn &&
                  zapretStatus.hasSoundcloudCloud
                  ? t('SoundCloud: домены добавлены')
                  : t(
                      'Не добавлены: {0}',
                      [
                        !zapretStatus.hasSoundcloud && 'soundcloud.com',
                        !zapretStatus.hasSndcdn && 'sndcdn.com',
                        !zapretStatus.hasSoundcloudCloud && 'soundcloud.cloud',
                      ]
                        .filter(Boolean)
                        .join(', '),
                    )
                : zapretStatus.error || t('Список Zapret не найден')}
            </p>
          ) : (
            <p className="settings-zapret-status checking">{t('Проверка не выполнена')}</p>
          )}
          {!(
            zapretStatus?.hasSoundcloud &&
            zapretStatus?.hasSndcdn &&
            zapretStatus?.hasSoundcloudCloud
          ) && (
            <div className="settings-inline-actions">
              {zapretStatus?.found && (
                <button
                  type="button"
                  className="settings-action settings-action-primary"
                  onClick={handleApplyZapret}
                  disabled={isZapretApplying}
                >
                  {isZapretApplying ? t('Добавляем…') : t('Добавить домены')}
                </button>
              )}
              <button type="button" className="settings-action" onClick={handleSelectZapretFile}>
                {t('Выбрать файл')}
              </button>
            </div>
          )}
          {zapretFeedback && (
            <p className={`settings-feedback ${zapretFeedbackType || ''}`}>{zapretFeedback}</p>
          )}
        </div>
      </section>
    </div>
  );
}
