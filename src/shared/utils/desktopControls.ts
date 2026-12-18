export type ShortcutAction = 'overlay' | 'next' | 'prev' | 'togglePlay';
export type PlaybackShortcuts = Record<ShortcutAction, string>;
export type OverlayLayout = Record<'track' | 'controls', { x: number; y: number }>;

export type DesktopControlsStatus = {
  shortcuts: PlaybackShortcuts;
  unavailable: ShortcutAction[];
  overlayEnabled: boolean;
  overlayOpacity: number;
};
export const MIN_OVERLAY_OPACITY = 20;
export const DEFAULT_OVERLAY_OPACITY = 100;

export const DEFAULT_SHORTCUTS: PlaybackShortcuts = {
  overlay: 'Control+Shift+Space',
  next: 'Control+Alt+Right',
  prev: 'Control+Alt+Left',
  togglePlay: 'Control+Alt+Space',
};
export const DEFAULT_OVERLAY_LAYOUT: OverlayLayout = {
  track: { x: 0.04, y: 0.75 },
  controls: { x: 0.04, y: 0.9 },
};
export function normalizeShortcut(value: unknown): string {
  if (value === '') return '';
  if (typeof value !== 'string' || value.length > 100) throw Error('INVALID_SHORTCUT');
  const parts = value.split('+'),
    key = parts.pop()!;
  const modifiers = ['Control', 'Alt', 'Shift', 'Super'].filter((m) => parts.includes(m));
  if (
    parts.length !== modifiers.length ||
    !/^([A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Space|Left|Right|Up|Down|Home|End|PageUp|PageDown|Tab|Enter|Backspace|Delete|Insert|Capslock|Numlock|Scrolllock|PrintScreen|Plus|num[0-9]|numdec|numadd|numsub|nummult|numdiv|[;,./\\\[\]\x60=\-])$/.test(
      key,
    )
  )
    throw Error('INVALID_SHORTCUT');
  return [...modifiers, key].join('+');
}
export function shortcutFromKey(
  event: Pick<KeyboardEvent, 'code' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>,
): string | null {
  const aliases: Record<string, string> = {
    Equal: '=',
    Minus: '-',
    BracketLeft: '[',
    BracketRight: ']',
    Backslash: String.fromCharCode(92),
    Semicolon: ';',
    Comma: ',',
    Period: '.',
    Slash: '/',
    Backquote: String.fromCharCode(96),
    NumpadDecimal: 'numdec',
    NumpadAdd: 'numadd',
    NumpadSubtract: 'numsub',
    NumpadMultiply: 'nummult',
    NumpadDivide: 'numdiv',
    NumpadEnter: 'Enter',
    CapsLock: 'Capslock',
    NumLock: 'Numlock',
    ScrollLock: 'Scrolllock',
  };
  const key =
    aliases[event.code] ||
    event.code
      .replace(/^Key|^Digit/, '')
      .replace(/^Arrow/, '')
      .replace(/^Numpad(?=[0-9]$)/, 'num');
  try {
    return normalizeShortcut(
      [
        event.ctrlKey && 'Control',
        event.altKey && 'Alt',
        event.shiftKey && 'Shift',
        event.metaKey && 'Super',
        key,
      ]
        .filter(Boolean)
        .join('+'),
    );
  } catch {
    return null;
  }
}
