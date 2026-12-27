import { t } from '../../../../shared/i18n/locale';
import { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { useAudioControls } from '../../../../shared/context/AudioContext';
import { offlineCacheService } from '../../../../shared/services/offlineCacheService';
import {
  getDownloadOnLike,
  setDownloadOnLike,
} from '../../../../shared/services/offlineDownloadSettings';
import { platformBridge } from '../../../../shared/bridge/platformBridge';
import type { LanSyncSession } from '../../../../shared/types';
import { createLanPairingPayload } from '../../../../shared/utils/lanSyncPairing';
import { ConfirmDeleteModal } from '../../../../shared/components/modals/ConfirmDeleteModal';
import { useNativeModal } from '../../../../shared/hooks/useNativeModal';
import type { useSettingsCache } from '../../hooks/useSettingsCache';
interface StatusFeedback {
  type: 'success' | 'error';
  title: string;
  details?: string;
}

type Props = {
  active: boolean;
  cache: ReturnType<typeof useSettingsCache>;
  loadListeningStats: () => Promise<void>;
};
export function SettingsData({ active, cache, loadListeningStats }: Props) {
  const { cacheStats, loadCacheStats } = cache;
  const { refreshLikedTracks, refreshSavedAlbums, refreshFollowedArtists } = useAudioControls();
  const [downloadOnLikeEnabled, setDownloadOnLikeEnabled] = useState(getDownloadOnLike);
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [isImporting, setIsImporting] = useState<boolean>(false);
  const [statusMessage, setStatusMessage] = useState<StatusFeedback | null>(null);
  const [lanSession, setLanSession] = useState<LanSyncSession>({ active: false, addresses: [] });
  const [lanError, setLanError] = useState('');
  const [qrAddress, setQrAddress] = useState('');
  const [qrImage, setQrImage] = useState('');
  const [qrExpanded, setQrExpanded] = useState(false);
  const showExpandedQr = qrExpanded && lanSession.active && Boolean(qrImage);
  const qrDialog = useNativeModal();
  const selectedQrAddress = lanSession.addresses.includes(qrAddress)
    ? qrAddress
    : lanSession.addresses[0] || '';

  useEffect(() => {
    if (!lanSession.active || !selectedQrAddress || !lanSession.code || !lanSession.fingerprint) {
      setQrImage('');
      return;
    }
    let canceled = false;
    setQrImage('');
    let payload: string;
    try {
      payload = createLanPairingPayload(selectedQrAddress, lanSession.code, lanSession.fingerprint);
    } catch {
      setLanError(t('Для QR-кода нужен адрес локальной сети. Выберите Wi-Fi адрес в списке.'));
      return;
    }
    void import('qrcode')
      .then(({ default: QRCode }) =>
        QRCode.toDataURL(payload, {
          width: 1000,
          margin: 4,
          errorCorrectionLevel: 'H',
        }),
      )
      .then((image) => {
        if (!canceled) setQrImage(image);
      })
      .catch(() => {
        if (!canceled) setLanError(t('Не удалось создать защищённый QR-код.'));
      });
    return () => {
      canceled = true;
    };
  }, [lanSession.active, lanSession.code, lanSession.fingerprint, selectedQrAddress]);

  useEffect(() => {
    void platformBridge.getLanSyncStatus().then(setLanSession);
    const timer = window.setInterval(() => {
      void platformBridge.getLanSyncStatus().then(setLanSession);
    }, 10000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(
    () =>
      platformBridge.onLanSyncImported(() => {
        void Promise.all([refreshLikedTracks(), refreshSavedAlbums(), refreshFollowedArtists()]);
        window.dispatchEvent(new CustomEvent('soso:playlists-updated'));
        setStatusMessage({ type: 'success', title: t('Медиатека получена с телефона.') });
      }),
    [refreshLikedTracks, refreshSavedAlbums, refreshFollowedArtists],
  );

  const handleLanSession = async () => {
    try {
      setLanError('');
      setLanSession(
        lanSession.active
          ? await platformBridge.stopLanSync()
          : await platformBridge.startLanSync(),
      );
    } catch (error) {
      setLanError(
        error instanceof Error ? error.message : t('Не удалось открыть локальный сеанс.'),
      );
    }
  };

  // Auto-dismiss statusMessage after 4 seconds
  useEffect(() => {
    if (!statusMessage) return;
    const timer = setTimeout(() => {
      setStatusMessage(null);
    }, 4000);
    return () => clearTimeout(timer);
  }, [statusMessage]);

  const [isClearingCache, setIsClearingCache] = useState(false);
  const [confirmCacheClear, setConfirmCacheClear] = useState(false);
  const cacheClearButton = useRef<HTMLButtonElement>(null);
  const cacheHeading = useRef<HTMLHeadingElement>(null);
  const cacheCleared = useRef(false);
  useLayoutEffect(() => {
    if (confirmCacheClear || !cacheCleared.current) return;
    cacheCleared.current = false;
    if (cacheClearButton.current?.disabled) cacheHeading.current?.focus();
  }, [confirmCacheClear]);

  const handleToggleDownloadOnLike = () => {
    const enabled = !downloadOnLikeEnabled;
    setDownloadOnLike(enabled);
    setDownloadOnLikeEnabled(enabled);
  };

  const handleExportBackup = async () => {
    setIsExporting(true);
    setStatusMessage(null);
    try {
      const res = await platformBridge.exportDatabase();
      if (res.success) {
        setStatusMessage({
          type: 'success',
          title: t('Резервная копия сохранена'),
          details: res.filePath
            ? t('Файл: {0}', res.filePath)
            : t('База данных успешно выгружена.'),
        });
      } else if (!res.canceled) {
        setStatusMessage({
          type: 'error',
          title: t('Ошибка экспорта'),
          details: res.error || res.message || t('Не удалось сохранить резервную копию.'),
        });
      }
    } catch (err: any) {
      setStatusMessage({
        type: 'error',
        title: t('Ошибка экспорта'),
        details: err.message || String(err),
      });
    } finally {
      setIsExporting(false);
    }
  };

  const handleImportBackup = async () => {
    setIsImporting(true);
    setStatusMessage(null);
    try {
      const res = await platformBridge.importDatabase();
      if (res.success) {
        window.dispatchEvent(new CustomEvent('soso:playlists-updated'));
        await Promise.all([
          refreshLikedTracks(),
          refreshSavedAlbums(),
          refreshFollowedArtists(),
          loadListeningStats(),
        ]);

        const stats = res.stats;
        const details = stats
          ? t(
              'Добавлено любимых треков: {0}, альбомов: {1}, плейлистов: {2}',
              stats.tracks,
              stats.albums,
              stats.playlists,
            )
          : t('Медиатека успешно восстановлена.');

        setStatusMessage({
          type: 'success',
          title: t('Медиатека успешно восстановлена!'),
          details,
        });
      } else if (!res.canceled) {
        setStatusMessage({
          type: 'error',
          title: t('Ошибка импорта базы данных'),
          details: res.message || res.error || t('Не удалось применить резервную копию.'),
        });
      }
    } catch (err: any) {
      setStatusMessage({
        type: 'error',
        title: t('Сбой импорта'),
        details: err.message || String(err),
      });
    } finally {
      setIsImporting(false);
    }
  };

  const handleClearCache = async () => {
    setIsClearingCache(true);
    try {
      if (!(await offlineCacheService.clearCache()))
        throw new Error(t('Не удалось удалить скачанные треки. Попробуйте ещё раз.'));
      await loadCacheStats();
      cacheCleared.current = true;
      setStatusMessage({
        type: 'success',
        title: t('Офлайн кэш очищен'),
        details: t('Скачанные треки удалены с диска.'),
      });
    } catch (error) {
      setStatusMessage({
        type: 'error',
        title: t('Ошибка очистки кэша'),
        details: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setIsClearingCache(false);
    }
  };

  const handleOpenLogs = async () => {
    try {
      const result = await platformBridge.openLogFile();
      if (!result.success)
        setStatusMessage({
          type: 'error',
          title: t('Не удалось открыть логи'),
          details: result.error || t('Файл логов недоступен.'),
        });
    } catch (error) {
      setStatusMessage({
        type: 'error',
        title: t('Не удалось открыть логи'),
        details: error instanceof Error ? error.message : String(error),
      });
    }
  };

  if (!active) return null;
  return (
    <>
      <div className="settings-page">
        <section className="settings-section">
          <h4>{t('Синхронизация')}</h4>
          <div className="settings-row">
            <div className="settings-row-copy">
              <strong>{t('Телефон по Wi-Fi')}</strong>
              <p>{t('Нужен клиент с поддержкой защищённого QR-кода SM2.')}</p>
            </div>
            <button
              type="button"
              className="settings-action"
              onClick={() => void handleLanSession()}
            >
              {lanSession.active ? t('Закрыть сеанс') : t('Открыть сеанс')}
            </button>
          </div>
          {lanSession.active && (
            <div className="settings-info-block">
              {lanSession.addresses.length > 1 && (
                <select
                  value={selectedQrAddress}
                  onChange={(event) => setQrAddress(event.target.value)}
                  aria-label={t('Адрес сети для QR-кода')}
                  className="settings-action"
                >
                  {lanSession.addresses.map((address) => (
                    <option key={address} value={address}>
                      {address}
                    </option>
                  ))}
                </select>
              )}
              {qrImage && (
                <button
                  type="button"
                  className="settings-qr"
                  onClick={() => setQrExpanded(true)}
                  aria-label={t('Увеличить QR-код')}
                  title={t('Увеличить QR-код')}
                >
                  <img src={qrImage} alt={t('QR-код сопряжения с телефоном')} />
                </button>
              )}
              {lanSession.addresses.length ? (
                lanSession.addresses.map((address) => (
                  <p key={address}>
                    {t('Адрес: ')}
                    <code>{address}</code>
                  </p>
                ))
              ) : (
                <p>{t('Адрес локальной сети не найден.')}</p>
              )}
            </div>
          )}
          {lanError && (
            <p role="alert" className="settings-feedback error">
              {lanError}
            </p>
          )}
        </section>
        <section className="settings-section">
          <h4>{t('Резервная копия')}</h4>
          <div className="settings-row">
            <div className="settings-row-copy">
              <strong>{t('Медиатека')}</strong>
            </div>
            <div className="settings-inline-actions">
              <button
                type="button"
                className="settings-action"
                onClick={handleExportBackup}
                disabled={isExporting || isImporting}
              >
                {isExporting ? t('Сохраняем…') : t('Экспорт JSON')}
              </button>
              <button
                type="button"
                className="settings-action"
                onClick={handleImportBackup}
                disabled={isExporting || isImporting}
              >
                {isImporting ? t('Загружаем…') : t('Импорт JSON')}
              </button>
            </div>
          </div>
        </section>
        <section className="settings-section">
          <h4 ref={cacheHeading} tabIndex={-1}>
            {t('Хранилище')}
          </h4>
          <div className="settings-row">
            <div className="settings-row-copy">
              <strong>{t('Скачивать треки при лайке')}</strong>
              <p>{t('Сохранять новые понравившиеся треки для офлайн-прослушивания.')}</p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={downloadOnLikeEnabled}
              aria-label={t('Скачивать треки при лайке')}
              className={'settings-switch ' + (downloadOnLikeEnabled ? 'enabled' : '')}
              onClick={handleToggleDownloadOnLike}
            >
              <span />
            </button>
          </div>
          <div className="settings-row">
            <div className="settings-row-copy">
              <strong>{t('Офлайн треки')}</strong>
              <span>
                {cacheStats.count} {t(' сохранено · ')}
                {cacheStats.formattedSize} {t(' занято')}
              </span>
            </div>
            <button
              ref={cacheClearButton}
              type="button"
              className="settings-action"
              disabled={(!cacheStats.count && !cacheStats.pendingRemovals) || isClearingCache}
              onClick={() => setConfirmCacheClear(true)}
            >
              {isClearingCache ? t('Очищаем…') : t('Очистить кэш')}
            </button>
          </div>
          <div className="settings-row">
            <div className="settings-row-copy">
              <strong>{t('Журнал приложения')}</strong>
            </div>
            <button type="button" className="settings-action" onClick={handleOpenLogs}>
              {t('Открыть логи')}
            </button>
          </div>
        </section>
        {statusMessage && (
          <div role="status" className={'settings-feedback ' + statusMessage.type}>
            <strong>{statusMessage.title}</strong>
            {statusMessage.details && <p>{statusMessage.details}</p>}
          </div>
        )}
      </div>
      <ConfirmDeleteModal
        isOpen={confirmCacheClear}
        title={t('Удалить скачанные треки?')}
        confirmText={t('Очистить кэш')}
        description={t(
          'Будут удалены все скачанные треки: {0} · {1}. Для прослушивания офлайн их потребуется скачать заново. Любимые треки и плейлисты останутся в медиатеке.',
          cacheStats.count,
          cacheStats.formattedSize,
        )}
        onConfirm={handleClearCache}
        onClose={() => setConfirmCacheClear(false)}
      />
      {showExpandedQr && (
        <dialog
          ref={qrDialog}
          aria-label={t('QR-код для подключения телефона')}
          className="settings-qr-dialog fixed inset-0 m-0 h-full w-full max-h-none max-w-none border-0 bg-zinc-950 flex-col items-center justify-center gap-5 p-6 text-white"
          onCancel={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setQrExpanded(false);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') event.stopPropagation();
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget) setQrExpanded(false);
          }}
        >
          <button
            type="button"
            aria-label={t('Закрыть QR-код')}
            onClick={() => setQrExpanded(false)}
            className="absolute top-5 right-5 w-11 h-11 rounded-full bg-white/10 flex items-center justify-center"
          >
            <X />
          </button>
          <h2 className="text-xl font-bold">{t('Подключение телефона')}</h2>
          <img
            src={qrImage}
            alt={t('QR-код сопряжения с телефоном')}
            className="rounded-xl object-contain bg-white"
            style={{ width: 'min(72vw, 65vh, 720px)', height: 'min(72vw, 65vh, 720px)' }}
          />
          <p className="text-sm text-zinc-300">
            {t('Откройте сканер QR-кода в приложении на телефоне')}
          </p>
        </dialog>
      )}
    </>
  );
}
