import { DesktopAPI } from './index';

declare global {
  interface Window {
    desktopAPI: DesktopAPI;
    __SOSO_MEDIA_ORIGIN__?: string;
  }
}
