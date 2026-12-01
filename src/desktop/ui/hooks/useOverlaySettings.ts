import { useEffect, useRef, useState } from 'react';
import { t } from '../../../shared/i18n/locale';
import { DEFAULT_OVERLAY_OPACITY } from '../../../shared/utils/desktopControls';
export function useOverlaySettings(active: boolean) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [opacity, setOpacity] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const opacityInput = useRef<HTMLInputElement>(null);
  const revision = useRef(0);
  useEffect(() => {
    const ticket = ++revision.current;
    setBusy(false);
    setError('');
    setEnabled(null);
    setOpacity(null);
    if (!active) return;

    const api = window.electronAPI;
    let mounted = true;
    let savedOpacity = DEFAULT_OVERLAY_OPACITY;
    let latestWrite = 0;
    let savedWrite = 0;
    void api
      ?.getDesktopControls?.()
      .then((value) => {
        if (ticket !== revision.current) return;
        setEnabled(value.overlayEnabled);
        savedOpacity = value.overlayOpacity;
        setOpacity(savedOpacity);
      })
      .catch(() => {
        if (ticket === revision.current) setError(t('Не удалось загрузить настройки оверлея.'));
      });

    const input = opacityInput.current;
    const saveOpacity = async () => {
      if (!input || input.disabled || !api?.setPlayerOverlayOpacity) return;
      const value = input.valueAsNumber;
      const write = ++latestWrite;
      setError('');
      try {
        const saved = await api.setPlayerOverlayOpacity(value);
        if (write > savedWrite) {
          savedWrite = write;
          savedOpacity = saved;
        }
      } catch {
        if (mounted && latestWrite === write) {
          if (input.valueAsNumber === value) setOpacity(savedOpacity);
          setError(t('Не удалось сохранить настройки оверлея.'));
        }
      }
    };
    // The native change event commits a drag once; React's onChange updates the displayed value.
    const commitOpacity = () => void saveOpacity();
    input?.addEventListener('change', commitOpacity);
    return () => {
      mounted = false;
      revision.current++;
      input?.removeEventListener('change', commitOpacity);
    };
  }, [active]);
  async function save(value: boolean) {
    if (busy || !window.electronAPI?.setPlayerOverlayEnabled) return false;
    const ticket = ++revision.current;
    setBusy(true);
    setError('');
    try {
      const status = await window.electronAPI.setPlayerOverlayEnabled(value);
      if (ticket !== revision.current) return false;
      setEnabled(status.overlayEnabled);
      return true;
    } catch {
      if (ticket === revision.current) setError(t('Не удалось сохранить настройки оверлея.'));
      return false;
    } finally {
      if (ticket === revision.current) setBusy(false);
    }
  }
  async function edit() {
    if (enabled !== true || busy || !window.electronAPI?.editPlayerOverlay) return false;
    const ticket = ++revision.current;
    setBusy(true);
    setError('');
    try {
      await window.electronAPI.editPlayerOverlay();
      return ticket === revision.current;
    } catch {
      if (ticket === revision.current) setError(t('Не удалось открыть настройку оверлея.'));
      return false;
    } finally {
      if (ticket === revision.current) setBusy(false);
    }
  }
  return { enabled, opacity, setOpacity, opacityInput, busy, error, save, edit };
}
