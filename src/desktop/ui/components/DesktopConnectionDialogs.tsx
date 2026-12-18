import { useLocale } from '../../../shared/i18n/useLocale';
import { t } from '../../../shared/i18n/locale';
import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Smartphone, X } from 'lucide-react';
import type { LanImportRequest } from '../../../shared/types';
import { useNativeModal } from '../../../shared/hooks/useNativeModal';
import './DesktopConnectionDialogs.css';

export function DesktopConnectionDialogs() {
  useLocale();
  const [request, setRequest] = useState<LanImportRequest | null>(null);
  const [connected, setConnected] = useState(0);
  useEffect(() => {
    const api = window.desktopAPI;
    let active = true,
      received = false;
    const offRequest = api?.onLanImportRequest?.((value) => {
      received = true;
      setRequest(value);
    });
    const offConnected = api?.onYouTubeAccountConnected?.(() => setConnected((value) => value + 1));
    void api
      ?.getLanImportRequest?.()
      .then((value) => {
        if (active && !received) setRequest(value);
      })
      .catch(() => {});
    return () => {
      active = false;
      offRequest?.();
      offConnected?.();
    };
  }, []);
  if (!request && !connected) return null;
  return (
    <ConnectionDialog
      key={request?.id || 'connected-' + connected}
      request={request}
      onRespond={async (accepted) => {
        if (!request) return;
        const handled = await window.desktopAPI?.respondLanImport?.(request.id, accepted);
        if (handled) setRequest((current) => (current?.id === request.id ? null : current));
        else throw new Error(t('Запрос уже завершён. Отправьте медиатеку снова.'));
      }}
      onCloseSuccess={() => setConnected(0)}
    />
  );
}

type Props = {
  request: LanImportRequest | null;
  onRespond: (accepted: boolean) => Promise<void>;
  onCloseSuccess: () => void;
};

function ConnectionDialog({ request, onRespond, onCloseSuccess }: Props) {
  useLocale();
  const exporting = request?.direction === 'export';
  const dialog = useNativeModal();
  const id = useId();
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const respond = async (accepted: boolean) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    try {
      await onRespond(accepted);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t('Не удалось ответить. Попробуйте снова.'),
      );
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  const handleClose = () => {
    if (!busyRef.current) {
      if (request) void respond(false);
      else onCloseSuccess();
    }
  };
  return createPortal(
    <dialog
      ref={dialog}
      className="soso-connection-dialog"
      closedby="any"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-description`}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        handleClose();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') event.stopPropagation();
      }}
    >
      {request ? (
        <div className="soso-connection-icon">
          <Smartphone size={30} strokeWidth={1.6} />
        </div>
      ) : (
        <svg className="soso-connection-check" viewBox="0 0 64 64" aria-hidden="true">
          <path d="M 15 33 C 18 36 22 40 25 43 C 27 45 27 45 29 42 C 34 36 39 29 44 23 C 46 21 48 19 50 17" />
        </svg>
      )}
      <h2 id={`${id}-title`}>
        {exporting
          ? t('Отправить медиатеку?')
          : request
            ? t('Принять медиатеку?')
            : t('Аккаунт подключён')}
      </h2>
      <p id={`${id}-description`}>
        {exporting
          ? t('Устройство запрашивает копию медиатеки этого ПК.')
          : request
            ? t('Телефон отправляет свою музыку на этот ПК.')
            : t('Сессия YouTube сохранена. Можно возвращаться к музыке.')}
      </p>
      {request && (
        <>
          <div className="soso-connection-counts">
            {[
              [t('Любимые треки'), request.tracks],
              [t('Плейлисты'), request.playlists],
              [t('Альбомы'), request.albums],
              [t('Исполнители'), request.artists],
            ].map(([label, count]) => (
              <div key={label}>
                <span>{label}</span>
                <strong>{count}</strong>
              </div>
            ))}
          </div>
          <p className="soso-connection-note">
            {exporting
              ? t(
                  'Разрешайте передачу только на своё устройство. Копия включает историю поиска и исключения из вкуса.',
                )
              : t('Музыка добавится в медиатеку ПК. Совпадающие записи могут обновиться.')}
          </p>
          <span className="soso-connection-device">
            {t('Устройство: ')}
            {request.address}
          </span>
        </>
      )}
      {error && (
        <p className="soso-connection-error" role="alert">
          {error}
        </p>
      )}
      <div className="soso-connection-actions">
        {request ? (
          <>
            <button type="button" disabled={busy} onClick={() => void respond(false)}>
              {t('Отмена')}
            </button>
            <button
              type="button"
              className="soso-connection-primary"
              disabled={busy}
              onClick={() => void respond(true)}
            >
              {busy ? t('Подождите…') : exporting ? t('Отправить') : t('Принять')}
            </button>
          </>
        ) : (
          <button type="button" className="soso-connection-primary" onClick={onCloseSuccess}>
            {t('Готово')}
          </button>
        )}
      </div>
      <button
        type="button"
        className="soso-connection-close"
        aria-label={t('Закрыть')}
        disabled={busy}
        onClick={handleClose}
      >
        <X size={19} />
      </button>
    </dialog>,
    document.body,
  );
}
