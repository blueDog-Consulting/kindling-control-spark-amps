// Footswitch support (issue #10): pedals that act as a Bluetooth keyboard (page turners, Ignitron in
// Keyboard mode) and Bluetooth LE MIDI pedals. DOM-free so it can be tested in Node: app.js turns key
// presses and MIDI messages into input ids ("key:a", "midi:cc:0:80"), and the Footswitch maps them to
// actions, which app.js carries out (select a preset, toggle a block, ...).

/** Standard BLE MIDI service and its data characteristic (MIDI over Bluetooth LE spec, v1.0). */
export const MIDI_SERVICE = '03b80e5a-ede8-4b33-a751-6ce34ec4c700';
export const MIDI_CHAR = '7772e5db-3868-4112-a1a9-f2669d106bf3';

export const STORAGE_KEY = 'kindling-control.footswitch.v1';

/** What a pedal button can do, in the order the settings list shows them. */
export const ACTIONS = [
  { id: 'preset1', label: 'Preset 1' },
  { id: 'preset2', label: 'Preset 2' },
  { id: 'preset3', label: 'Preset 3' },
  { id: 'preset4', label: 'Preset 4' },
  { id: 'presetPrev', label: 'Previous preset' },
  { id: 'presetNext', label: 'Next preset' },
  { id: 'bankDown', label: 'Previous bank' },
  { id: 'bankUp', label: 'Next bank' },
  { id: 'toggle:gate', label: 'Noise gate on/off' },
  { id: 'toggle:comp', label: 'Comp / wah on/off' },
  { id: 'toggle:drive', label: 'Drive on/off' },
  { id: 'toggle:mod', label: 'Modulation / EQ on/off' },
  { id: 'toggle:delay', label: 'Delay on/off' },
  { id: 'toggle:reverb', label: 'Reverb on/off' },
  { id: 'tuner', label: 'Tuner on/off' },
];
const ACTION_IDS = new Set(ACTIONS.map((a) => a.id));

/**
 * Ready-made layouts. Ignitron's Keyboard mode sends "1" to "6" on a short press and "A" to "D" on a long
 * press of Preset 1 to 4 (github.com/stangreg/Ignitron#keyboard-mode). Page turners send arrows or Page Up/Down.
 */
export const LAYOUTS = {
  ignitron: {
    label: 'Ignitron (Keyboard mode)',
    bindings: {
      'key:1': 'preset1',
      'key:2': 'preset2',
      'key:3': 'preset3',
      'key:4': 'preset4',
      'key:5': 'bankDown',
      'key:6': 'bankUp',
      'key:a': 'toggle:drive',
      'key:b': 'toggle:mod',
      'key:c': 'toggle:delay',
      'key:d': 'toggle:reverb',
    },
  },
  pageTurner: {
    label: 'Page turner (arrow keys, Page Up/Down)',
    bindings: {
      'key:ArrowLeft': 'presetPrev',
      'key:ArrowRight': 'presetNext',
      'key:ArrowUp': 'presetPrev',
      'key:ArrowDown': 'presetNext',
      'key:PageUp': 'presetPrev',
      'key:PageDown': 'presetNext',
    },
  },
};

export const DEFAULT_BINDINGS = { ...LAYOUTS.ignitron.bindings, ...LAYOUTS.pageTurner.bindings };

// Keys that keep their usual meaning and can never be a pedal button.
const RESERVED_KEYS = new Set(['Tab', 'Enter', 'Escape', ' ', 'Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'Dead', 'Unidentified', 'Process']);
// Keys that sliders (the knobs) and tabs use themselves: a press there stays with the control.
const NAVIGATION_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End']);
const TEXT_INPUT_TYPES = new Set(['text', 'search', 'number', 'email', 'url', 'password', 'tel', '']);

const INPUT_RE = /^(key:.{1,24}|midi:(note|cc|pc):\d{1,2}:\d{1,3})$/u;

/**
 * Input id for a keydown event, or null when the key isn't a pedal press: auto-repeat, with Ctrl/Alt/Meta held,
 * a reserved key, typing in a text field, or an arrow key on a knob or tab. `target` describes the focused
 * element: { tag, type, role, editable }. Letters are case-insensitive ("A" and "a" are the same button).
 */
export function keyInput({ key, repeat, ctrlKey, altKey, metaKey }, target = {}) {
  if (!key || repeat || ctrlKey || altKey || metaKey || RESERVED_KEYS.has(key)) return null;
  const tag = (target.tag || '').toLowerCase();
  if (target.editable || tag === 'textarea' || tag === 'select') return null;
  if (tag === 'input' && TEXT_INPUT_TYPES.has((target.type || '').toLowerCase())) return null;
  if (NAVIGATION_KEYS.has(key) && (tag === 'input' || target.role === 'tab')) return null;
  return `key:${key.length === 1 ? key.toLowerCase() : key}`;
}

/**
 * Decode one BLE MIDI packet into MIDI messages ([status, ...data]). The packet starts with a header byte,
 * then each message is a timestamp byte and a status byte (both with the top bit set) followed by data;
 * running status may repeat data without a new status or timestamp. SysEx and system common messages are
 * skipped; real-time messages (clock etc.) come out as one-byte messages.
 */
export function parseBleMidi(bytes) {
  const out = [];
  const n = bytes?.length ?? 0;
  if (n < 2 || !(bytes[0] & 0x80)) return out;
  let running = 0;
  let i = 1;
  while (i < n) {
    if (bytes[i] & 0x80) {
      i++; // timestamp
      if (i >= n) break;
      const b = bytes[i];
      if (b & 0x80) {
        if (b === 0xf0) {
          // SysEx: skip to its end (F7, itself preceded by a timestamp byte) or the end of the packet
          while (i < n && bytes[i] !== 0xf7) i++;
          i++;
          running = 0;
          continue;
        }
        if (b >= 0xf8) {
          out.push([b]);
          i++;
          continue;
        }
        if (b >= 0xf0) {
          running = 0;
          i += 1 + ({ 0xf1: 1, 0xf2: 2, 0xf3: 1 }[b] ?? 0);
          continue;
        }
        running = b;
        i++;
      }
    }
    if (!running) {
      i++; // a stray data byte
      continue;
    }
    const len = (running & 0xf0) === 0xc0 || (running & 0xf0) === 0xd0 ? 1 : 2;
    const data = [];
    while (data.length < len && i < n && !(bytes[i] & 0x80)) data.push(bytes[i++]);
    if (data.length < len) continue; // cut short: a timestamp byte follows, or the packet ended
    out.push([running, ...data]);
  }
  return out;
}

/**
 * Input id for a MIDI message, or null if it isn't a button press. Note On (velocity > 0), Program Change,
 * and Control Change with a value of 64 or more count; releases (Note Off, CC below 64) don't, so a
 * momentary switch that sends 127 then 0 fires once.
 */
export function midiInput([status, d1, d2] = []) {
  const type = status & 0xf0;
  const ch = status & 0x0f;
  if (type === 0x90 && d2 > 0) return `midi:note:${ch}:${d1}`;
  if (type === 0xb0 && d2 >= 64) return `midi:cc:${ch}:${d1}`;
  if (type === 0xc0) return `midi:pc:${ch}:${d1}`;
  return null;
}

const KEY_NAMES = {
  ArrowLeft: 'Left arrow',
  ArrowRight: 'Right arrow',
  ArrowUp: 'Up arrow',
  ArrowDown: 'Down arrow',
  PageUp: 'Page Up',
  PageDown: 'Page Down',
};

/** Human-readable name of an input id ("Key A", "MIDI CC 80, channel 1"). */
export function describeInput(id) {
  if (id.startsWith('key:')) {
    const k = id.slice(4);
    return `Key ${KEY_NAMES[k] ?? (k.length === 1 ? k.toUpperCase() : k)}`;
  }
  const [, kind, ch, num] = id.split(':');
  const what = { note: 'note', cc: 'CC', pc: 'program' }[kind] ?? kind;
  return `MIDI ${what} ${num}, channel ${Number(ch) + 1}`;
}

/** Next hardware slot from `current`, wrapping around (presetNext / presetPrev). */
export function stepSlot(current, delta, presetSlots) {
  const n = Math.max(1, presetSlots);
  const from = Number.isInteger(current) && current >= 0 && current < n ? current : delta > 0 ? -1 : n;
  return (((from + delta) % n) + n) % n;
}

/** Index of the block in `preset` that sits in `slot` ('drive', 'mod', ...), using `slotOf` from effects.js. */
export function findSlotBlock(preset, slot, slotOf) {
  return preset?.pedals?.findIndex((fx, i) => slotOf(fx.name, i) === slot) ?? -1;
}

/**
 * Pedal button -> action mapping, saved in `storage` (localStorage-like). `run(actionId, input)` carries an
 * action out. Key presses only count while `enabled` is on; MIDI presses count whenever a MIDI pedal is
 * connected (connecting one is the opt-in). learn(action) waits for the next press and binds it.
 */
export class Footswitch extends EventTarget {
  constructor({ storage = null, run = () => {}, now = () => Date.now(), debounceMs = 120 } = {}) {
    super();
    this.storage = storage;
    this.run = run;
    this.now = now;
    this.debounceMs = debounceMs;
    this._learning = null;
    this._last = { input: null, at: 0 };
    const saved = this._load();
    this._enabled = saved?.enabled === true;
    this.bindings = saved?.bindings ?? { ...DEFAULT_BINDINGS };
  }

  get enabled() {
    return this._enabled;
  }

  set enabled(on) {
    this._enabled = !!on;
    this._save();
  }

  get learning() {
    return this._learning?.action ?? null;
  }

  /** Inputs bound to an action. */
  inputsFor(action) {
    return Object.keys(this.bindings).filter((k) => this.bindings[k] === action);
  }

  bind(input, action) {
    if (!INPUT_RE.test(input) || !ACTION_IDS.has(action)) throw new Error(`can't bind ${input} to ${action}`);
    this.bindings[input] = action; // an input does one thing: this replaces what it did before
    this._save();
  }

  clear(action) {
    for (const k of this.inputsFor(action)) delete this.bindings[k];
    this._save();
  }

  /** Add a ready-made layout; its buttons replace whatever they were bound to. */
  applyLayout(name) {
    const layout = LAYOUTS[name];
    if (!layout) throw new Error(`unknown layout ${name}`);
    Object.assign(this.bindings, layout.bindings);
    this._save();
  }

  reset() {
    this.bindings = { ...DEFAULT_BINDINGS };
    this._save();
  }

  /** Resolves with the input bound to `action` by the next press, or null if cancelled. */
  learn(action) {
    if (!ACTION_IDS.has(action)) throw new Error(`unknown action ${action}`);
    this.cancelLearn();
    return new Promise((resolve) => {
      this._learning = { action, resolve };
      this._changed();
    });
  }

  cancelLearn() {
    const l = this._learning;
    if (!l) return;
    this._learning = null;
    l.resolve(null);
    this._changed();
  }

  /**
   * A pedal press. Returns 'learned', the action id it ran, or null if it did nothing. `source` is 'key' or 'midi'.
   */
  handle(input, source = 'key') {
    if (!input) return null;
    if (this._learning) {
      const { action, resolve } = this._learning;
      this._learning = null;
      this.bind(input, action);
      resolve(input);
      this._changed();
      return 'learned';
    }
    if (source === 'key' && !this._enabled) return null;
    const action = this.bindings[input];
    if (!action) return null;
    // Cheap switches can bounce: the same button twice within debounceMs counts once.
    const t = this.now();
    if (this._last.input === input && t - this._last.at < this.debounceMs) return null;
    this._last = { input, at: t };
    this.run(action, input);
    return action;
  }

  _changed() {
    this.dispatchEvent(new Event('change'));
  }

  _load() {
    try {
      const raw = this.storage?.getItem(STORAGE_KEY);
      if (!raw) return null;
      const data = JSON.parse(raw);
      const bindings = {};
      for (const [input, action] of Object.entries(data?.bindings ?? {})) {
        if (INPUT_RE.test(input) && ACTION_IDS.has(action)) bindings[input] = action;
      }
      return { enabled: data?.enabled === true, bindings };
    } catch {
      return null;
    }
  }

  _save() {
    try {
      this.storage?.setItem(STORAGE_KEY, JSON.stringify({ enabled: this._enabled, bindings: this.bindings }));
    } catch {
      // storage full or blocked: the mapping still works until the app closes
    }
    this._changed();
  }
}
