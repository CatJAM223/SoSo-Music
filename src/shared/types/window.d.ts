import { ElectronAPI } from './index';

declare global {
  interface Window {
    electronAPI: ElectronAPI;
    __SOSO_MEDIA_ORIGIN__?: string;
  }
}
