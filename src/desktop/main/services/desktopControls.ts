import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_SHORTCUTS,
  DEFAULT_OVERLAY_LAYOUT,
  DEFAULT_OVERLAY_OPACITY,
  SHORTCUT_ACTIONS,
  normalizeShortcut,
  normalizeOverlayLayout,
  normalizeOverlayOpacity,
  type ShortcutAction,
  type PlaybackShortcuts,
  type OverlayLayout,
  type DesktopControlsStatus,
} from '../../../shared/utils/desktopControls.ts';
type Registry = {
  register: (key: string, callback: () => void) => boolean;
  unregister: (key: string) => void;
};
export class DesktopControls {
  private filename: string;
  private registry: Registry;
  private dispatch: (action: ShortcutAction) => void;
  private keys = new Set<string>();
  private shortcuts: PlaybackShortcuts = { ...DEFAULT_SHORTCUTS };
  private layout: OverlayLayout = structuredClone(DEFAULT_OVERLAY_LAYOUT);
  private unavailable: ShortcutAction[] = [];
  private capturing = false;
  private overlayEnabled = true;
  private overlayOpacity = DEFAULT_OVERLAY_OPACITY;
  constructor(directory: string, registry: Registry, dispatch: (action: ShortcutAction) => void) {
    this.filename = path.join(directory, 'desktop-controls.json');
    this.registry = registry;
    this.dispatch = dispatch;
    try {
      const data = JSON.parse(fs.readFileSync(this.filename, 'utf8'));
      // Recover independent preferences independently: a broken position must not enable an opted-out overlay.
      this.overlayEnabled = data.overlayEnabled !== false;
      try {
        this.overlayOpacity = normalizeOverlayOpacity(data.overlayOpacity);
      } catch {
        /* Older profiles and invalid values use full opacity. */
      }
      try {
        const shortcuts = {} as PlaybackShortcuts;
        for (const action of SHORTCUT_ACTIONS)
          shortcuts[action] = normalizeShortcut(data.shortcuts[action]);
        this.validateUnique(shortcuts);
        this.shortcuts = shortcuts;
      } catch {
        /* Invalid shortcuts keep their defaults. */
      }
      try {
        this.layout = normalizeOverlayLayout(data.layout);
      } catch {
        /* Invalid positions keep their defaults. */
      }
    } catch {
      /* Missing or invalid local preferences use defaults. */
    }
  }
  private validateUnique(shortcuts: PlaybackShortcuts) {
    const keys = Object.values(shortcuts).filter(Boolean);
    if (new Set(keys).size !== keys.length) throw Error('DUPLICATE_SHORTCUT');
  }
  private release() {
    for (const key of this.keys) this.registry.unregister(key);
    this.keys.clear();
  }
  private register(shortcuts: PlaybackShortcuts) {
    this.release();
    this.unavailable = [];
    if (this.capturing) return;
    for (const action of SHORTCUT_ACTIONS) {
      const key = shortcuts[action];
      if (!key || (action === 'overlay' && !this.overlayEnabled)) continue;
      let registered = false;
      try {
        registered = this.registry.register(key, () => {
          if (action !== 'overlay' || this.overlayEnabled) this.dispatch(action);
        });
      } catch {}
      if (registered) this.keys.add(key);
      else this.unavailable.push(action);
    }
  }
  start() {
    this.register(this.shortcuts);
  }
  capture(enabled: boolean) {
    if (this.capturing === enabled) return this.status();
    this.capturing = enabled;
    this.register(this.shortcuts);
    return this.status();
  }
  status(): DesktopControlsStatus {
    return {
      shortcuts: { ...this.shortcuts },
      unavailable: [...this.unavailable],
      overlayEnabled: this.overlayEnabled,
      overlayOpacity: this.overlayOpacity,
    };
  }
  getLayout() {
    return structuredClone(this.layout);
  }
  private persist(
    shortcuts: PlaybackShortcuts,
    layout: OverlayLayout,
    overrides: { overlayEnabled?: boolean; overlayOpacity?: number } = {},
  ) {
    fs.mkdirSync(path.dirname(this.filename), { recursive: true });
    const tmp = this.filename + '.' + randomUUID() + '.tmp';
    try {
      const settings = {
        shortcuts,
        layout,
        overlayEnabled: this.overlayEnabled,
        overlayOpacity: this.overlayOpacity,
        ...overrides,
      };
      fs.writeFileSync(tmp, JSON.stringify(settings) + '\n', { flag: 'wx' });
      fs.renameSync(tmp, this.filename);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
  update(action: unknown, value: unknown) {
    if (!SHORTCUT_ACTIONS.includes(action as ShortcutAction))
      throw Error('INVALID_SHORTCUT_ACTION');
    const key = normalizeShortcut(value),
      next = { ...this.shortcuts, [action as string]: key };
    this.validateUnique(next);
    const suspended = this.capturing;
    this.capturing = false;
    try {
      this.register(next);
      if (key && this.unavailable.includes(action as ShortcutAction))
        throw Error('SHORTCUT_IN_USE');
      this.persist(next, this.layout);
      this.shortcuts = next;
      return this.status();
    } catch (error) {
      this.capturing = suspended;
      this.register(this.shortcuts);
      throw error;
    }
  }
  setOverlayEnabled(value: unknown) {
    if (typeof value !== 'boolean') throw Error('INVALID_OVERLAY_ENABLED');
    if (value === this.overlayEnabled) return this.status();
    this.persist(this.shortcuts, this.layout, { overlayEnabled: value });
    this.overlayEnabled = value;
    this.register(this.shortcuts);
    return this.status();
  }
  setOverlayOpacity(value: unknown): number {
    const opacity = normalizeOverlayOpacity(value);
    if (opacity !== this.overlayOpacity) {
      this.persist(this.shortcuts, this.layout, { overlayOpacity: opacity });
      this.overlayOpacity = opacity;
    }
    return this.overlayOpacity;
  }
  saveLayout(value: unknown) {
    const next = normalizeOverlayLayout(value);
    this.persist(this.shortcuts, next);
    this.layout = next;
    return this.getLayout();
  }
  dispose() {
    this.release();
  }
}
