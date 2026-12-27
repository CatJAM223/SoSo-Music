import React, { useState, useEffect } from 'react';
import {
  offlineCacheService,
  subscribeOfflineCacheChanges,
} from '../../../shared/services/offlineCacheService';

export function useSettingsCache(isOpen: boolean) {
  const [cacheStats, setCacheStats] = useState({
    count: 0,
    formattedSize: '0 MB',
    pendingRemovals: 0,
  });
  const loadCacheStats = React.useCallback(async () => {
    try {
      const stats = await offlineCacheService.getCacheStats();
      setCacheStats({
        count: stats.count,
        formattedSize: stats.formattedSize,
        pendingRemovals: stats.pendingRemovals,
      });
    } catch (e) {
      console.error('Error loading cache stats:', e);
    }
  }, []);
  useEffect(() => {
    if (!isOpen) return;
    return subscribeOfflineCacheChanges(() => {
      void loadCacheStats();
    });
  }, [isOpen, loadCacheStats]);
  useEffect(() => {
    if (isOpen) loadCacheStats();
  }, [isOpen, loadCacheStats]);
  return { cacheStats, loadCacheStats };
}
