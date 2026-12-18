import { useEffect, useState } from 'react';

export function usePrivateModeSettings(isOpen: boolean) {
  const [privacy, setPrivacy] = useState<{ active: boolean; enabled: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!isOpen) return;
    let disposed = false;
    window.desktopAPI
      ?.getPrivateMode?.()
      .then((state) => {
        if (!disposed) setPrivacy(state);
      })
      .catch(() => {});
    return () => {
      disposed = true;
    };
  }, [isOpen]);
  async function togglePrivacy() {
    if (!privacy || saving || !window.desktopAPI?.setPrivateMode) return;
    setSaving(true);
    setFailed(false);
    try {
      setPrivacy(await window.desktopAPI.setPrivateMode(!privacy.enabled));
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }
  return privacy && { ...privacy, saving, failed, toggle: togglePrivacy };
}
