import type { DesktopCommandSender, DesktopCommandRegistry } from './desktopCommand.ts';
import { assertMainWindowSender } from './mainWindowHandlers.ts';
import type { LibraryTasteService } from '../services/libraryTaste.ts';

export function registerLibraryTasteHandlers(
  ipc: DesktopCommandRegistry,
  main: DesktopCommandSender,
  service: LibraryTasteService,
  credentials?: {
    status: () => { configured: boolean };
    save: (value: unknown) => Promise<{ configured: boolean }> | { configured: boolean };
  },
): void {
  if (credentials) {
    ipc.handle('lastfm:keyStatus', (event) => {
      assertMainWindowSender(event, main);
      return credentials.status();
    });
    ipc.handle('lastfm:saveKey', (event, value: unknown) => {
      assertMainWindowSender(event, main);
      return credentials.save(value);
    });
  }
  ipc.handle('libraryTaste:status', (event) => {
    assertMainWindowSender(event, main);
    return {
      ...service.report(),
      ...(credentials ? { apiKeyConfigured: credentials.status().configured } : {}),
    };
  });
  ipc.handle('libraryTaste:analyze', (event) => {
    assertMainWindowSender(event, main);
    return service.analyze();
  });
  ipc.handle('libraryTaste:cancel', (event) => {
    assertMainWindowSender(event, main);
    return service.cancel();
  });
  ipc.handle('libraryTaste:setAutoAnalyze', (event, enabled: unknown) => {
    assertMainWindowSender(event, main);
    if (typeof enabled !== 'boolean') throw new Error('Invalid automatic analysis setting');
    return service.setAutoAnalyze(enabled);
  });
}
