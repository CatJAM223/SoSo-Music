import type { DesktopCommandSender, DesktopCommandEvent } from './desktopCommand.ts';

export function assertMainWindowSender(
  event: DesktopCommandEvent,
  main: DesktopCommandSender,
): void {
  if (event.sender !== main || main.isDestroyed()) {
    throw new Error('This action is available only in the main application window');
  }
}
