import type { IpcMain } from 'electron';
import { OfflineAudioFiles } from '../services/offlineAudioFiles';
import { StreamRequestRegistry } from '../services/streamRequestRegistry';
import { downloadAudioBytes } from '../services/audioDownload';

export function registerAudioFilesHandlers(
  ipcMain: Pick<IpcMain, 'handle'>,
  offlineAudioFiles: OfflineAudioFiles,
  resolveUrl: (url: string) => string = (url) => url,
) {
  const audioDownloads = new StreamRequestRegistry();
  ipcMain.handle('music:downloadAudioFile', async (event, url: string, requestId: string) => {
    const lease = audioDownloads.begin(event.sender, requestId);
    try {
      return await offlineAudioFiles.download(
        resolveUrl(url),
        lease.signal,
        (receivedBytes, totalBytes) => {
          if (!event.sender.isDestroyed())
            event.sender.send('music:audioDownloadProgress', {
              requestId,
              receivedBytes,
              totalBytes,
            });
        },
      );
    } finally {
      lease.finish();
    }
  });
  ipcMain.handle('music:offlineAudioUrl', (_event, id: string) => offlineAudioFiles.url(id));
  ipcMain.handle('music:removeOfflineAudio', (_event, id: string) => offlineAudioFiles.remove(id));
  ipcMain.handle('music:cancelAudioDownload', (event, requestId: string) => {
    audioDownloads.cancel(event.sender, requestId);
  });
  ipcMain.handle(
    'music:downloadAudioBuffer',
    async (_event: any, url: string, requestId?: string, maxBytes?: number) => {
      const progressRequestId =
        typeof requestId === 'string' && /^[\w-]{1,80}$/.test(requestId) ? requestId : undefined;
      if (!url || typeof url !== 'string') return null;
      const lease = audioDownloads.begin(_event.sender, requestId);
      try {
        return await downloadAudioBytes(resolveUrl(url), {
          signal: lease.signal,
          maxBytes,
          onProgress: progressRequestId
            ? (receivedBytes, totalBytes) => {
                if (!_event.sender.isDestroyed()) {
                  _event.sender.send('music:audioDownloadProgress', {
                    requestId: progressRequestId,
                    receivedBytes,
                    totalBytes,
                  });
                }
              }
            : undefined,
        });
      } catch (error) {
        console.warn('[Main] Audio download failed:', error);
        return null;
      } finally {
        lease.finish();
      }
    },
  );
}
