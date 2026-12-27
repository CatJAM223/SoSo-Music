import { useEffect } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import type { ToastItem, ToastType } from '../context/ToastContext';
import type { LibraryPersistenceStatus } from '../types';

type Props = {
  setToasts: Dispatch<SetStateAction<ToastItem[]>>;
  showToast: (message: string, type?: ToastType, duration?: number) => void;
};
export function useLibraryPersistenceNotifications({ setToasts, showToast }: Props) {
  useEffect(() => {
    let active = true,
      receivedEvent = false,
      lastStatus = '';
    const receive = (status: LibraryPersistenceStatus) => {
      if (!active) return;
      const key = status.state + ':' + (status.message || '');
      if (key === lastStatus) return;
      lastStatus = key;
      const message = (
        status.message || 'Не удалось сохранить медиатеку. Проверьте диск перед выходом.'
      ).slice(0, 2000);
      setToasts((prev) => {
        const remaining = prev.filter((toast) => toast.id !== 'library-persistence');
        return status.state === 'error'
          ? [...remaining, { id: 'library-persistence', message, type: 'error', duration: 0 }]
          : remaining;
      });
      if (status.state === 'recovered')
        showToast(
          'Медиатека восстановлена из резервной копии. Исходный файл сохранён отдельно.',
          'warning',
          8000,
        );
    };
    const unsubscribe = window.desktopAPI?.onLibraryPersistenceStatus?.((status) => {
      receivedEvent = true;
      receive(status);
    });
    void window.desktopAPI
      ?.getLibraryPersistenceStatus?.()
      .then((status) => {
        if (!receivedEvent) receive(status);
      })
      .catch(() => {});
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [setToasts, showToast]);
}
