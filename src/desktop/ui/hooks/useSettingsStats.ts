import React, { useState, useEffect, useRef } from 'react';
import { platformBridge } from '../../../shared/bridge/platformBridge';
import type { ListeningHistoryItem, ListeningStats } from '../../../shared/types';

export function useSettingsStats(isOpen: boolean, activeTab: 'stats' | 'general' | null) {
  const [listeningStats, setListeningStats] = useState<ListeningStats | null>(null);
  const [lastListenedTrack, setLastListenedTrack] = useState<ListeningHistoryItem | null>(null);
  const [isLoadingStats, setIsLoadingStats] = useState(false);
  const statsRead = useRef(0);
  const historyRead = useRef(0);

  const loadListeningStats = React.useCallback(async (silent = false) => {
    const request = ++statsRead.current;
    try {
      if (!silent) setIsLoadingStats(true);
      const s = await platformBridge.getStats();
      if (request === statsRead.current) setListeningStats(s || null);
    } catch (e) {
      console.error('Error loading listening stats:', e);
    } finally {
      if (request === statsRead.current) setIsLoadingStats(false);
    }
  }, []);

  const loadLastListenedTrack = React.useCallback(async () => {
    const request = ++historyRead.current;
    try {
      const history = await platformBridge.getListeningHistory(1);
      if (request === historyRead.current) setLastListenedTrack(history[0] || null);
    } catch (error) {
      console.error('Error loading last listened track:', error);
    }
  }, []);

  useEffect(() => {
    if (!isOpen || activeTab !== 'stats') return;
    void loadLastListenedTrack();
    window.addEventListener('soso:history-updated', loadLastListenedTrack);
    return () => {
      historyRead.current += 1;
      window.removeEventListener('soso:history-updated', loadLastListenedTrack);
    };
  }, [isOpen, activeTab, loadLastListenedTrack]);

  useEffect(() => {
    if (!isOpen || (activeTab !== 'stats' && activeTab !== 'general')) return;
    void loadListeningStats();
    const refresh = () => void loadListeningStats(true);
    let timer: number;
    const scheduleMidnight = () => {
      const now = new Date();
      const next = new Date(now).setHours(24, 0, 0, 0);
      timer = window.setTimeout(() => {
        refresh();
        scheduleMidnight();
      }, next - now.getTime());
    };
    scheduleMidnight();
    window.addEventListener('soso:stats-updated', refresh);
    return () => {
      statsRead.current += 1;
      window.clearTimeout(timer);
      window.removeEventListener('soso:stats-updated', refresh);
    };
  }, [isOpen, activeTab, loadListeningStats]);

  return { listeningStats, lastListenedTrack, isLoadingStats, loadListeningStats };
}
