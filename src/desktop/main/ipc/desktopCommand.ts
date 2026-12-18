export interface DesktopCommandSender {
  isDestroyed(): boolean;
  send(channel: string, ...args: unknown[]): void;
  once(event: 'destroyed', listener: () => void): unknown;
  removeListener(event: 'destroyed', listener: () => void): unknown;
}

export interface DesktopCommandEvent {
  sender: DesktopCommandSender;
}

export type DesktopCommand = (event: DesktopCommandEvent, ...args: any[]) => unknown;

export interface DesktopCommandRegistry {
  handle(channel: string, listener: DesktopCommand): void;
}
