import { contextBridge, ipcRenderer } from 'electron';
import { createDesktopApi } from '../../shared/bridge/desktopApi';

const api = createDesktopApi(ipcRenderer);

const exposed =
  typeof process !== 'undefined' && process.argv.includes('--soso-widget')
    ? {
        toggleWidget: api.toggleWidget,
        sendWidgetCommand: api.sendWidgetCommand,
        onWidgetStateUpdate: api.onWidgetStateUpdate,
        onWidgetProgress: api.onWidgetProgress,
      }
    : api;
contextBridge.exposeInMainWorld('electronAPI', exposed);
