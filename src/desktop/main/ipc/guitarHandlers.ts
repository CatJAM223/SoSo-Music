import type { DesktopCommandRegistry } from './desktopCommand.ts';
import { ChordsService } from '../services/chordsService.ts';
import { SongsterrService } from '../services/songsterrService.ts';

type SongRequest = { title?: unknown; artist?: unknown };
export function registerGuitarHandlers(ipcMain: DesktopCommandRegistry): void {
  // Guitar Chords API (Ultimate Guitar + AmDm)
  ipcMain.handle('music:getChords', async (_event, payload: SongRequest) => {
    if (!payload || typeof payload !== 'object') return null;
    const { title, artist } = payload;
    if (!title || typeof title !== 'string') return null;
    return await ChordsService.getChords(title, typeof artist === 'string' ? artist : '');
  });

  // Songsterr Guitar & Bass Tabs API
  ipcMain.handle('music:getSongsterrTab', async (_event, payload: SongRequest) => {
    if (!payload || typeof payload !== 'object') return null;
    const { title, artist } = payload;
    if (!title || typeof title !== 'string') return null;
    return await SongsterrService.getSongTab(title, typeof artist === 'string' ? artist : '');
  });
}
