import {
  SparkClient,
  WebBluetoothTransport,
  CapacitorBleTransport,
  MockSparkTransport,
  EFFECTS,
  findEffect,
  decode,
  decodeBtsnoop,
  presetToJson,
  presetFromJson,
  validatePreset,
  toHex,
  fromHex,
  TEMP_SLOT,
  PRESETS_PER_BANK,
  blankPreset,
  defaultParams,
  randomUuid,
  slotOf,
} from '../spark/index.js';
import { PresetLibrary, KEY as LIBRARY_KEY, LEGACY_KEYS } from './library.js';
import { isNativeApp, shareTextFile, preferencesStorage } from './native.js';
import { createRig } from './rig.js';
import { ConnectionController, createRefresher, findPedal } from './connection.js';
import { createReporter, detectApp, scrubLog } from './telemetry.js';
import { Footswitch, ACTIONS, LAYOUTS, keyInput, midiInput, describeInput, stepSlot, findSlotBlock } from './footswitch.js';
import { BleMidiPedal, MockMidiPedal } from './midi-pedal.js';
import { VERSION } from '../version.js';
import { createUpdater, updateTarget, installKind } from './updates.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// The Console can be popped out into another window (another document), so its
// elements are looked up once here rather than with $() later.
const consoleEls = {
  body: $('#console-body'),
  log: $('#log'),
  hideParams: $('#hide-params'),
  rawInput: $('#raw-input'),
  rawSend: $('#raw-send'),
};

const params = new URLSearchParams(location.search);
const useMock = params.has('mock');

// Anonymous error reports (see telemetry.js and docs/TELEMETRY.md): released builds only,
// never with the simulated amp, and only after the user opts in (first-run question below,
// then Settings). ?errors=on sends from a dev build, to test the Worker.
const errors = createReporter({
  version: VERSION,
  ...detectApp(window),
  storage: safeLocalStorage(),
  force: params.get('errors') === 'on',
});
if (!useMock) errors.install(window);
/** Report an error anonymously (the caller logs it to the Console). */
function reportError(where, err) {
  if (!useMock) errors.report(err, { where });
}

const state = {
  // client, connected and connecting (a Connect attempt is running) come from the
  // ConnectionController below.
  preset: null, // current live state
  slot: null,
  bank: 0, // which bank of four the preset buttons show
  lastIndex: 0, // position (0-3) within the bank of the last hardware preset
  unsaved: false, // live tone came from New and hasn't been saved yet
  library: await openLibrary(),
  presetSlots: 4, // 8 on Spark 2
  mock: null,
};

// ---------------------------------------------------------------------------
// connection
// ---------------------------------------------------------------------------

function makeTransport() {
  if (useMock) {
    state.mock = new MockSparkTransport({
      name: params.get('mock') || 'Spark 40',
      battery: params.get('mock') !== 'Spark 40' && !!params.get('mock'),
      fixedChain: !params.has('reorder'), // ?mock&reorder=1 simulates an amp that accepts reordered chains
      swap: params.get('swap') || 'ok', // ?mock&swap=ignore|silent simulates an amp that won't take 01 06
      dropFirstRequests: Number(params.get('drop')) || 0, // ?mock&drop=1: the amp ignores the first request
    });
    window.mockAmp = state.mock; // play with it from devtools: mockAmp.turnKnob(3, 0, 0.9)
    return state.mock;
  }
  if (CapacitorBleTransport.isAvailable()) return new CapacitorBleTransport(); // Android / iOS app
  return new WebBluetoothTransport(); // browsers and the Electron desktop app
}

if (!useMock && !CapacitorBleTransport.isAvailable() && !WebBluetoothTransport.isSupported()) $('#unsupported').hidden = false;
if (window.kindlingDesktop) setupDesktopDevicePicker(window.kindlingDesktop);

// Connect, handshake and the status line live in connection.js (DOM-free, unit-tested).
const conn = new ConnectionController({
  createTransport: makeTransport,
  onClient: wireClient,
  onStatus: setStatus,
  onConnecting: (busy) => ($('#connect').disabled = busy),
  onConnected: async (info) => {
    showInfo(info);
    setConnectedUi(true);
    state.presetSlots = info.model?.presetSlots ?? 4;
    $('.banks').hidden = state.presetSlots <= PRESETS_PER_BANK;
    state.slot = info.presetNumber;
    highlightSlot();
    await refreshPreset();
  },
  onDisconnected: () => setConnectedUi(false),
  onConnectError: (err) => {
    console.error(err);
    reportError('connect', err);
    logLine('err', `connect failed: ${err.message}`);
    if (err.name !== 'NotFoundError') {
      toast(`Couldn't connect: ${err.message}`, 'warn', { label: 'Troubleshooting', run: () => openHelp('troubleshooting') });
    }
  },
});
Object.defineProperties(state, {
  client: { get: () => conn.client },
  connected: { get: () => conn.connected },
  connecting: { get: () => conn.connecting },
});

$('#connect').addEventListener('click', () => (conn.connected ? conn.disconnect() : conn.connect()));

function wireClient(c) {
  c.addEventListener('message', (e) => logMessage('rx', e.detail));
  c.addEventListener('sent', (e) => logMessage('tx', { ...decode(e.detail), seq: e.detail.seq, raw: e.detail.blocks }));
  c.addEventListener('sentRaw', (e) => logLine('tx', `raw ${toHex(e.detail.bytes)}`));
  c.addEventListener('error', (e) => {
    const err = e.detail.error;
    // context: the bytes around a decoder resync or bad checksum (issue #16). Console only, never reported.
    logLine('err', err.context ? `${err.message} (${err.context})` : err.message);
    reportError('client', err);
  });
  c.addEventListener('log', (e) => logLine('info', `bluetooth: ${e.detail.text}`));

  // amp-side events (knobs and buttons on the amp)
  c.addEventListener('param', (e) => {
    const { effect, index, value, solicited } = e.detail;
    if (solicited || !state.preset) return;
    const i = findPedal(state.preset, effect);
    if (i < 0) return;
    state.preset.pedals[i].params[index] = value;
    rig.updateParam(i, index, value);
    rig.flash(i);
  });
  c.addEventListener('effectOnOff', (e) => {
    const { effect, on } = e.detail;
    const i = findPedal(state.preset, effect);
    if (i < 0) return;
    state.preset.pedals[i].isOn = on;
    rig.setOnOff(i, on);
    rig.flash(i);
  });
  c.addEventListener('effectChanged', () => refreshPreset());
  c.addEventListener('presetSelected', (e) => {
    if (e.detail.solicited) return;
    state.slot = e.detail.slot;
    state.unsaved = false; // the amp moved on; the unsaved tone is gone
    highlightSlot();
    refreshPreset();
  });
  c.addEventListener('presetStored', (e) => logLine('rx', `amp stored current state to preset ${e.detail.slot + 1}`));
  c.addEventListener('tuner', (e) => showTuner(e.detail));
  c.addEventListener('tunerOnOff', (e) => ($('#tuner-on').checked = e.detail.on));
  c.addEventListener('ampStatus', (e) => showBattery(e.detail));
}

function setStatus(st, text) {
  // st: idle | busy | connected | error. Phones show only the coloured Bluetooth icon;
  // the text stays for screen readers and as the tooltip.
  const el = $('#status');
  el.dataset.state = st;
  $('.status-text', el).textContent = text;
  el.title = text;
}

function setConnectedUi(on) {
  $('#connect').textContent = on ? 'Disconnect' : 'Connect';
  $('#connect').classList.toggle('primary', !on);
  for (const el of [$('#refresh'), consoleEls.rawSend, $('#tuner-on')]) el.disabled = !on;
  $('#info').hidden = !on;
}

function showInfo(info) {
  $('#i-name').textContent = info.name ?? '–';
  $('#i-fw').textContent = info.firmware ?? '–';
  $('#i-serial').textContent = info.serial ?? '–';
  showBattery(info.status);
}

function showBattery(s) {
  $('#i-batt-wrap').hidden = !s;
  if (!s) return;
  const raw = s.batteryRaw != null ? ` · raw ${s.batteryRaw}` : '';
  $('#i-batt').textContent = `${s.batteryPowered ? 'battery' : 'mains'}, ${s.charging}${raw}`;
}

// ---------------------------------------------------------------------------
// presets
// ---------------------------------------------------------------------------

// Reads requested while one runs are merged into one more read (createRefresher, connection.js).
const refreshPreset = createRefresher({
  canRead: () => !!state.client && state.connected, // the amp went away (or a new connect started)
  read: async () => {
    try {
      state.preset = await state.client.getPreset('current');
      renderPreset();
    } catch (err) {
      logLine('err', `could not read current preset: ${err.message}`);
      reportError('read-preset', err);
    }
  },
});

$('#refresh').addEventListener('click', refreshPreset);

for (const b of $$('.banks button')) {
  // Switching bank selects the preset in the same position in the new bank
  // (preset 3 in bank 1 -> preset 3 in bank 2).
  b.addEventListener('click', async () => {
    const bank = Number(b.dataset.bank);
    if (!state.connected) {
      state.bank = bank;
      highlightSlot({ followSlot: false });
      return;
    }
    if (bank === state.bank && isHwSlot(state.slot)) return;
    await selectSlot(bank * PRESETS_PER_BANK + state.lastIndex);
  });
}

for (const b of $$('.preset-buttons button')) {
  b.addEventListener('click', async () => {
    if (!state.connected) return;
    await selectSlot(state.bank * PRESETS_PER_BANK + Number(b.dataset.index));
  });
}

async function selectSlot(slot) {
  if (state.unsaved && !confirm('Your new preset is not saved yet. Switch presets anyway?')) return;
  try {
    await state.client.selectPreset(slot);
    state.slot = slot;
    state.unsaved = false;
    highlightSlot();
    await refreshPreset();
  } catch (err) {
    logLine('err', err.message);
    reportError('select-preset', err);
  }
}

const isHwSlot = (slot) => Number.isInteger(slot) && slot < state.presetSlots;

/** Sync bank + preset buttons with state.slot. A slot in bank 2 (4-7) switches the view to bank 2. */
function highlightSlot({ followSlot = true } = {}) {
  const isHw = isHwSlot(state.slot);
  if (isHw) state.lastIndex = state.slot % PRESETS_PER_BANK;
  if (followSlot && isHw) state.bank = Math.floor(state.slot / PRESETS_PER_BANK);
  for (const b of $$('.banks button')) b.setAttribute('aria-pressed', String(Number(b.dataset.bank) === state.bank));
  for (const b of $$('.preset-buttons button')) {
    const slot = state.bank * PRESETS_PER_BANK + Number(b.dataset.index);
    b.setAttribute('aria-pressed', String(isHw && slot === state.slot));
    b.setAttribute('aria-label', state.presetSlots > PRESETS_PER_BANK ? `Bank ${state.bank + 1}, preset ${b.dataset.index * 1 + 1}` : `Preset ${b.dataset.index * 1 + 1}`);
  }
}

/**
 * "My presets" storage: localStorage in the browser and the desktop app; Capacitor Preferences
 * in the native apps, where the OS may clear WebView storage (see native.js).
 */
async function openLibrary() {
  if (isNativeApp()) {
    try {
      const storage = await preferencesStorage([LIBRARY_KEY, ...LEGACY_KEYS]);
      if (storage) return new PresetLibrary(storage);
    } catch (err) {
      console.error('Preferences unavailable, using localStorage for My presets', err);
    }
  }
  return new PresetLibrary();
}

/** Save a preset as a .json file: a download in the browser and desktop app, the share sheet in the native apps. */
async function download(name, data) {
  const filename = `${(name || 'preset').replace(/[^\w.-]+/g, '_')}.json`;
  const text = JSON.stringify(data, null, 2);
  if (isNativeApp()) {
    // The Android and iOS web views ignore <a download> with a blob: URL.
    try {
      await shareTextFile(filename, text);
    } catch (err) {
      // not reported: the message can carry the file path, which holds the preset's name
      logLine('err', `export failed: ${err.message}`);
      toast(`Couldn't export the preset: ${err.message}`, 'warn');
    }
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** Latest live tone: ask the amp when connected, otherwise what the UI holds. */
async function liveTone() {
  if (state.connected) {
    try {
      return await state.client.getPreset('current');
    } catch (err) {
      logLine('err', `could not read live tone, using the UI's copy: ${err.message}`);
    }
  }
  return structuredClone(state.preset);
}

async function makeLive(preset) {
  if (state.connected) {
    await state.client.loadPreset(preset, TEMP_SLOT);
    state.slot = TEMP_SLOT;
    highlightSlot();
    await refreshPreset();
  } else {
    state.preset = structuredClone(preset);
    renderPreset();
  }
}

// ---- New ------------------------------------------------------------------

$('#new-preset').addEventListener('click', () => {
  $('#new-name').value = 'New preset';
  $('input[name="new-from"][value="current"]').disabled = !state.preset;
  $(`input[name="new-from"][value="${state.preset ? 'current' : 'blank'}"]`).checked = true;
  $('#new-dialog').showModal();
  $('#new-name').select();
});

$('#new-dialog').addEventListener('close', async () => {
  if ($('#new-dialog').returnValue !== 'ok') return;
  const name = $('#new-name').value.trim() || 'New preset';
  const from = $('input[name="new-from"]:checked').value;
  try {
    const base = from === 'current' && state.preset ? await liveTone() : blankPreset(name);
    const preset = { ...base, name, uuid: randomUuid(), description: from === 'current' ? base.description : '' };
    await makeLive(preset);
    state.unsaved = true;
    renderPresetHeader();
  } catch (err) {
    logLine('err', `could not create preset: ${err.message}`);
    reportError('new-preset', err);
    alert(`Could not create preset: ${err.message}`);
  }
});

// ---- Save -----------------------------------------------------------------

function slotLabel(slot) {
  const pos = (slot % PRESETS_PER_BANK) + 1;
  return state.presetSlots > PRESETS_PER_BANK ? `Bank ${Math.floor(slot / PRESETS_PER_BANK) + 1}, preset ${pos}` : `Preset ${pos}`;
}

$('#save-preset').addEventListener('click', () => {
  if (!state.preset) return;
  $('#save-name').value = state.preset.name || '';
  $('#save-desc').value = state.preset.description || '';
  $('#save-library').checked = true;
  const sel = $('#save-slot');
  sel.replaceChildren(new Option("Don't store on the amp", ''));
  if (state.connected) {
    for (let s = 0; s < state.presetSlots; s++) sel.append(new Option(`${slotLabel(s)}${s === state.slot ? ' (current)' : ''}`, String(s)));
    // default: overwrite the slot it came from, if it came from one; else don't store
    sel.value = isHwSlot(state.slot) ? String(state.slot) : '';
  }
  sel.disabled = !state.connected;
  updateSaveWarning();
  $('#save-dialog').showModal();
});

function updateSaveWarning() {
  const v = $('#save-slot').value;
  const w = $('#save-warning');
  w.hidden = v === '';
  if (v !== '') w.textContent = `This replaces what is stored in ${slotLabel(Number(v))} on the amp.`;
}
$('#save-slot').addEventListener('change', updateSaveWarning);

$('#save-dialog').addEventListener('close', async () => {
  if ($('#save-dialog').returnValue !== 'ok') return;
  const toLibrary = $('#save-library').checked;
  const slotValue = $('#save-slot').value;
  if (!toLibrary && slotValue === '') return;
  try {
    const tone = await liveTone();
    const preset = {
      ...tone,
      name: $('#save-name').value.trim() || tone.name || 'Untitled',
      description: $('#save-desc').value.trim(),
      uuid: state.preset.uuid || tone.uuid || randomUuid(),
    };
    if (toLibrary) state.library.save(preset);
    if (slotValue !== '') {
      const slot = Number(slotValue);
      await state.client.storePreset(preset, slot);
      state.slot = slot;
      highlightSlot();
      logLine('info', `stored "${preset.name}" in ${slotLabel(slot)}`);
    }
    state.unsaved = false;
    if (state.connected) await refreshPreset();
    else {
      state.preset = preset;
      renderPreset();
    }
  } catch (err) {
    logLine('err', `save failed: ${err.message}`);
    reportError('save-preset', err);
    alert(`Save failed: ${err.message}`);
  }
});

// ---- Library tab ------------------------------------------------------------

function renderLibrary() {
  const items = state.library.list();
  const list = $('#library');
  $('#library-empty').hidden = items.length > 0;
  $('#library-storage-warning').hidden = state.library.persistent;
  list.replaceChildren(
    ...items.map((p) => {
      const li = document.createElement('li');
      li.classList.toggle('active', p.uuid === state.preset?.uuid);
      const name = Object.assign(document.createElement('div'), { className: 'lib-name', textContent: p.name });
      const amp = p.pedals.find((f) => findEffect(f.name)?.slot === 'amp') ?? p.pedals[3];
      const meta = Object.assign(document.createElement('div'), {
        className: 'lib-meta',
        textContent: [p.description, findEffect(amp?.name)?.name ?? amp?.name, p.savedAt ? `saved ${new Date(p.savedAt).toLocaleDateString()}` : ''].filter(Boolean).join(' · '),
      });
      const actions = document.createElement('div');
      actions.className = 'lib-actions';
      const btn = (label, fn, cls = '') => {
        const b = Object.assign(document.createElement('button'), { type: 'button', textContent: label, className: cls });
        b.addEventListener('click', fn);
        actions.append(b);
        return b;
      };
      btn('Load', async () => {
        if (state.unsaved && !confirm('Your new preset is not saved yet. Load this one anyway?')) return;
        try {
          await makeLive(state.library.get(p.uuid));
          state.unsaved = false;
          renderPresetHeader();
          selectTab($('#tab-tone'));
        } catch (err) {
          logLine('err', `load failed: ${err.message}`);
          reportError('load-preset', err);
        }
      }, 'primary');
      btn('Export', () => download(p.name, presetToJson(state.library.get(p.uuid))));
      btn('Delete', () => {
        if (confirm(`Delete "${p.name}" from My presets? (Presets stored on the amp are not affected.)`)) state.library.remove(p.uuid);
      });
      li.append(name, meta, actions);
      return li;
    }),
  );
}
state.library.addEventListener('change', renderLibrary);
renderLibrary();

$('#import').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  let ok = 0;
  for (const file of files) {
    try {
      // checked before it can reach the amp: types, lengths the wire format allows, values 0 to 1
      const preset = validatePreset(presetFromJson(JSON.parse(await file.text())));
      state.library.save({ ...preset, uuid: preset.uuid || randomUuid() });
      ok++;
    } catch (err) {
      logLine('err', `import of ${file.name} failed: ${err.message}`);
      alert(`Could not import ${file.name}: ${err.message}`);
    }
  }
  if (ok) logLine('info', `imported ${ok} preset${ok > 1 ? 's' : ''} into My presets`);
});

$('#export-current').addEventListener('click', async () => {
  if (!state.preset) return;
  download(state.preset.name, presetToJson(await liveTone()));
});

// ---------------------------------------------------------------------------
// rig (chain strip, amp head, pedalboard) -- see rig.js
// ---------------------------------------------------------------------------

const rig = createRig({
  root: $('#rig'),
  state,
  actions: {
    setParam: (effect, p, v) => state.connected && state.client?.setParam(effect, p, v).catch((e) => (logLine('err', e.message), reportError('set-param', e))),
    setOnOff: (effect, on) => state.connected && state.client?.setEffectOnOff(effect, on).catch((e) => (logLine('err', e.message), reportError('set-on-off', e))),
    async changeEffect(from, to) {
      if (!state.connected) {
        const fx = state.preset.pedals.find((f) => f.name === from);
        if (fx) Object.assign(fx, { name: to, params: defaultParams(to, fx.params.length) });
        state.unsaved = true;
        renderPreset();
        return true;
      }
      try {
        const { method, preset } = await state.client.swapEffect(from, to);
        state.preset = preset;
        if (method === 'preset') {
          // the amp ignored the swap message; the edited tone now lives in the temporary slot
          state.slot = TEMP_SLOT;
          state.unsaved = true;
          highlightSlot();
          logLine('info', `swap ${from} → ${to}: amp ignored 01 06, loaded the edited preset into the temporary slot`);
          toast('Changed the effect by loading the edited preset into the temporary slot. Nothing stored changed; use Save… to keep it.');
        }
        renderPreset();
        return true;
      } catch (err) {
        logLine('err', `could not change ${from} to ${to}: ${err.message}`);
        reportError('change-effect', err);
        toast(`Couldn't change the effect: ${err.message}`, 'warn', { label: 'Troubleshooting', run: () => openHelp('troubleshooting') });
        return false;
      }
    },
    async applyOrder(pedals) {
      if (!state.connected) {
        state.preset = { ...state.preset, pedals };
        state.unsaved = true;
        renderPreset();
        toast('Chain order changed. Connect to an amp to try it.');
        return;
      }
      try {
        toast('Trying the new order on the amp (temporary slot, nothing stored changes)…');
        const tone = await liveTone();
        const { accepted, preset } = await state.client.tryChainOrder({ ...tone, pedals: pedals.map((fx) => tone.pedals.find((t) => t.name === fx.name) ?? fx) });
        state.slot = TEMP_SLOT;
        state.unsaved = true;
        highlightSlot();
        state.preset = preset;
        renderPreset();
        logLine('info', `chain reorder ${accepted ? 'kept' : 'normalised'} by amp: ${preset.pedals.map((f) => f.name).join(' → ')}`);
        toast(
          accepted
            ? 'Your amp kept the new order. Listen to check it really processes it that way, then Save… if you like it.'
            : 'Your amp put the effects back in its fixed order (gate → comp → drive → amp → mod → delay → reverb). Its firmware doesn\'t support reordering. Nothing stored was changed.',
          accepted ? 'ok' : 'warn',
        );
      } catch (err) {
        logLine('err', `reorder failed: ${err.message}`);
        reportError('reorder', err);
        toast(`Reorder failed: ${err.message}`, 'warn');
      }
    },
  },
});

function renderPreset() {
  const p = state.preset;
  renderPresetHeader();
  $('#save-preset').disabled = !p;
  $('#export-current').disabled = !p;
  rig.render();
  renderLibrary();
}

function renderPresetHeader() {
  const p = state.preset;
  const name = $('#preset-name');
  name.textContent = p?.name || (p ? 'Untitled' : 'No preset loaded');
  if (p && state.unsaved) name.append(Object.assign(document.createElement('span'), { className: 'unsaved', textContent: 'not saved' }));
  $('#preset-desc').textContent = p ? [p.description, p.bpm ? `${Math.round(p.bpm)} BPM` : ''].filter(Boolean).join(' · ') : '';
}

let toastTimer;
/** Show a short message. `action` = { label, run } adds a button (e.g. open help). */
function toast(text, kind = 'info', action = null) {
  const t = $('#toast');
  t.replaceChildren(Object.assign(document.createElement('span'), { textContent: text }));
  if (action) {
    const b = Object.assign(document.createElement('button'), { type: 'button', className: 'toast-action', textContent: action.label });
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      t.hidden = true;
      action.run();
    });
    t.append(b);
  }
  t.dataset.kind = kind;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), kind === 'info' && !action ? 4000 : 10000);
}
$('#toast').addEventListener('click', () => ($('#toast').hidden = true));

// ---------------------------------------------------------------------------
// help: the user guide (src/guide/) in a panel, so the amp stays connected
// ---------------------------------------------------------------------------

/** Open the user guide, optionally at a section id (see src/guide/index.html). */
function openHelp(section = '') {
  const dialog = $('#help-dialog');
  const frame = $('#help-frame');
  const url = `guide/index.html${section ? `#${section}` : ''}`;
  $('#help-newtab').href = url;
  // open first: a closed dialog has no layout, so the guide couldn't scroll
  if (!dialog.open) dialog.showModal();
  const loaded = frame.getAttribute('src') && frame.contentDocument?.readyState === 'complete';
  if (!loaded) {
    frame.setAttribute('src', url); // the browser jumps to the #section on load
    return;
  }
  // already loaded: scroll to the section without reloading
  const doc = frame.contentDocument;
  const target = (section && doc.getElementById(section)) || doc.querySelector('main h1') || doc.body;
  target.scrollIntoView({ block: 'start' });
  frame.contentWindow.history.replaceState(null, '', url.split('/').pop());
}
function onHelpClick(e) {
  const b = e.target.closest('[data-help]');
  if (!b) return;
  e.preventDefault();
  window.focus(); // when clicked in the popped-out Console, Help opens here
  openHelp(b.dataset.help);
}
document.addEventListener('click', onHelpClick);
$('#help-close').addEventListener('click', () => $('#help-dialog').close());
// The native apps' web views can't open extra windows; keep the guide in the panel there.
if (CapacitorBleTransport.isAvailable()) $('#help-newtab').hidden = true;
// No donation link inside the store apps (app store payment rules); web and desktop only.
if (CapacitorBleTransport.isAvailable()) $('#coffee').hidden = true;

// ---------------------------------------------------------------------------
// settings + about, and the first-run question about error reports
// ---------------------------------------------------------------------------

const APP_LABEL = { desktop: 'Desktop', android: 'Android', ios: 'iPhone/iPad', web: 'Web' };

function explainReports(host) {
  host.replaceChildren($('#reports-explainer').content.cloneNode(true));
}

function openSettings() {
  const { app } = detectApp(window);
  $('#about-version').textContent = `${VERSION === 'dev' ? 'development build' : `version ${VERSION}`} · ${APP_LABEL[app] ?? app}`;
  const reports = errors.available && !useMock;
  $('#settings-reports').hidden = !reports;
  if (reports) {
    $('#error-reports-on').checked = errors.enabled;
    explainReports($('.settings-reports-body'));
  }
  $('#settings-log').hidden = !reports;
  $('#send-log-open').disabled = !errors.canSendLog;
  $('#settings-updates').hidden = !updater?.available;
  if (updater?.available) $('#updates-auto').checked = updater.auto;
  $('#settings-dialog').showModal();
}
$('#settings-open').addEventListener('click', openSettings);

// Send Console log: a one-off, previewed send that the user starts; independent of the
// error-report switch. The preview shows the scrubbed text, exactly as it is sent.
$('#send-log-open').addEventListener('click', () => {
  const text = scrubLog(consoleText());
  if (!text) return toast('The Console is empty. Connect and reproduce the problem first.');
  $('#settings-dialog').close();
  $('#log-preview').textContent = text;
  $('#log-lines').textContent = String(text.split('\n').length);
  $('#log-dialog').returnValue = '';
  $('#log-dialog').showModal();
});
$('#log-dialog').addEventListener('close', async () => {
  const dialog = $('#log-dialog');
  if (dialog.returnValue !== 'send') return;
  const issue = Number.parseInt($('#log-issue').value, 10);
  // the previewed text, not the Console as it is now: what was shown is what is sent
  const sent = await errors.sendLog($('#log-preview').textContent, { note: $('#log-note').value, issue: Number.isInteger(issue) ? issue : undefined });
  if (sent) {
    $('#log-note').value = '';
    $('#log-issue').value = '';
    toast(`Sent ${sent.lines} Console lines. Thank you!`, 'ok');
  } else toast('The log couldn\'t be sent (at most 3 per session).', 'warn');
});
$('#log-dialog').addEventListener('click', (e) => {
  if (e.target.closest('[data-help]')) $('#log-dialog').close();
});
$('#error-reports-on').addEventListener('change', (e) => (errors.enabled = e.target.checked));
// Help links inside these dialogs open the guide on top of them.
$('#settings-dialog').addEventListener('click', (e) => {
  if (e.target.closest('[data-help]')) $('#settings-dialog').close();
});

// In-app updates (updates.js, docs/APPS.md#in-app-updates): desktop and the Android APK from GitHub Releases.
// Not in the browser, dev builds, iOS, the Google Play app or with ?mock. The automatic check runs at most
// once a day and only offers; nothing is downloaded or installed until the user presses the button.
let updater = null;
let pendingUpdate = null;
const fmtSize = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} kB`);
const UPDATE_HOW = {
  android: 'Android asks you to confirm the install. The first time, it may ask you to allow installs from KindlingControl: allow it, come back and press the button again.',
  installer: 'The installer opens and KindlingControl closes, which disconnects the amp.',
  restart: 'KindlingControl replaces itself and restarts, which disconnects the amp.',
  open: 'The file is saved to your Downloads folder and opened with your system\'s installer, where you finish the update.',
};

function showUpdate(update) {
  queuedOffer = null;
  pendingUpdate = update;
  const d = $('#update-dialog');
  $('#update-version').textContent = update.version;
  $('#update-current').textContent = VERSION;
  $('#update-notes').href = update.page;
  $('#update-size').textContent = update.asset.size ? fmtSize(update.asset.size) : update.asset.name;
  $('#update-how').textContent = UPDATE_HOW[installKind(updater.target)];
  $('#update-progress').hidden = true;
  $('#update-bytes').textContent = '';
  const running = updater.downloading === update.version; // a download that carried on after the dialog closed
  $('#update-progress').hidden = !running;
  $('#update-state').textContent = running ? 'Downloading…' : updater.isDownloaded(update) ? 'Already downloaded and checked.' : '';
  $('#update-install').textContent = updater.isDownloaded(update) ? 'Install' : 'Download and install';
  $('#update-install').disabled = running;
  d.returnValue = '';
  if (!d.open) d.showModal();
}

async function checkUpdates({ manual }) {
  if (!updater?.available) return;
  const status = $('#updates-status');
  if (manual) {
    status.textContent = 'Checking…';
    $('#updates-check').disabled = true;
  }
  try {
    const update = await updater.check({ manual });
    logLine('info', update ? `update: ${update.version} is available (${update.asset.name})` : 'update: this is the newest version');
    if (manual) status.textContent = update ? `Version ${update.version} is available.` : `You have the newest version (${VERSION}).`;
    if (update) {
      if (manual) {
        $('#settings-dialog').close();
        showUpdate(update);
      } else offerUpdate(update);
    }
  } catch (err) {
    logLine('err', `update check failed: ${err.message}`);
    if (manual) status.textContent = `Couldn't check for updates: ${err.message}`;
  } finally {
    $('#updates-check').disabled = false;
  }
}

$('#updates-auto').addEventListener('change', (e) => (updater.auto = e.target.checked));
$('#updates-check').addEventListener('click', () => checkUpdates({ manual: true }));
$('#update-dialog').addEventListener('close', () => {
  if ($('#update-dialog').returnValue === 'skip' && pendingUpdate) updater.skip(pendingUpdate.version);
});
$('#update-dialog').addEventListener('click', (e) => {
  if (e.target.closest('[data-help]')) $('#update-dialog').close();
});
// Download, then install only if the dialog is still open: closing it (Later, Skip, Escape) mid-download
// lets the download finish in the background but never quits or restarts the app. The checked file is
// kept, so pressing Download and install again later installs it straight away.
$('#update-install').addEventListener('click', async () => {
  const update = pendingUpdate;
  if (!update) return;
  const d = $('#update-dialog');
  const bar = $('#update-progress');
  const bytes = $('#update-bytes');
  const say = (text) => ($('#update-state').textContent = text); // the live region: state changes only
  $('#update-install').disabled = true;
  try {
    if (!updater.isDownloaded(update)) {
      bar.hidden = false;
      bar.removeAttribute('value'); // indeterminate until the size is known
      say('Downloading…');
      await updater.download(update, {
        onProgress: ({ received, total }) => {
          if (total > 0) {
            bar.max = total;
            bar.value = received;
            bytes.textContent = `${fmtSize(received)} of ${fmtSize(total)}`;
          }
        },
      });
      bar.hidden = true;
      bytes.textContent = '';
      logLine('info', `update: downloaded and checked ${update.asset.name}`);
    }
    if (!d.open || pendingUpdate?.version !== update.version) {
      toast(`KindlingControl ${update.version} is downloaded. Install it from Settings → Updates.`, 'ok');
      return;
    }
    say('Installing…');
    const result = await updater.install(update);
    logLine('info', `update: ${update.version} ${result.status}`);
    if (result.status === 'permission') {
      say('Allow installs from KindlingControl in the screen that opened, then press Install.');
      $('#update-install').textContent = 'Install';
      $('#update-install').disabled = false;
    } else if (result.status === 'opened' || updater.target.app === 'android') {
      // the system installer may be cancelled or refuse the file: let the user try again with the checked file
      say(result.status === 'opened' ? 'Downloaded and checked. Finish the update in the installer that opened.' : 'Confirm the install in the window Android opened.');
      $('#update-install').textContent = 'Install';
      $('#update-install').disabled = false;
    }
  } catch (err) {
    logLine('err', `update failed: ${err.message}`);
    reportError('update', err);
    bar.hidden = true;
    bytes.textContent = '';
    if (d.open) say(`The update didn't work: ${err.message}`);
    else toast(`The update didn't work: ${err.message}`, 'warn');
    $('#update-install').textContent = updater.isDownloaded(update) ? 'Install' : 'Download and install';
    $('#update-install').disabled = false;
  }
});

/**
 * Show an update found by the automatic check, but never on top of another dialog: wait for it to close.
 * At most one offer waits, and showUpdate() (e.g. a manual check in the meantime) or a skip cancels it.
 */
let queuedOffer = null;
function offerUpdate(update) {
  queuedOffer = update;
  tryQueuedOffer();
}
function tryQueuedOffer() {
  if (!queuedOffer) return;
  const open = document.querySelector('dialog[open]');
  if (open) return open.addEventListener('close', tryQueuedOffer, { once: true });
  const update = queuedOffer;
  queuedOffer = null;
  if (updater.skipped !== update.version) showUpdate(update);
}

if (!useMock && VERSION !== 'dev') {
  updateTarget()
    .then((target) => {
      updater = createUpdater({ current: VERSION, target, storage: safeLocalStorage() });
      if (updater.due) setTimeout(() => checkUpdates({ manual: false }), 5000); // offerUpdate() waits for open dialogs
    })
    .catch((err) => logLine('err', `updates unavailable: ${err.message}`));
}

// First run: ask before sending anything. Until they answer, nothing is sent.
if (errors.needsConsent && !useMock) {
  const dialog = $('#consent-dialog');
  explainReports($('.consent-body', dialog));
  dialog.addEventListener('close', () => {
    // Escape / closing without choosing counts as "not now": ask again next launch.
    if (dialog.returnValue === 'on' || dialog.returnValue === 'off') errors.enabled = dialog.returnValue === 'on';
  });
  dialog.addEventListener('click', (e) => {
    if (e.target.closest('[data-help]')) dialog.close();
  });
  dialog.showModal();
}

// ---------------------------------------------------------------------------
// tuner
// ---------------------------------------------------------------------------

$('#tuner-on').addEventListener('change', (e) => {
  state.client?.setTuner(e.target.checked).catch((err) => logLine('err', err.message));
  if (!e.target.checked) showTuner(null);
});

function showTuner(t) {
  const needle = $('#tuner-needle');
  if (!t) {
    $('#tuner-note').textContent = '–';
    $('#tuner-cents').textContent = '';
    needle.style.insetInlineStart = '';
    return;
  }
  // offset is 0..1 with 0.5 = in tune (≈ ±50 cents range)
  const cents = Math.round((t.offset - 0.5) * 100);
  $('#tuner-note').textContent = t.noteName;
  $('#tuner-cents').textContent = `${cents > 0 ? '+' : ''}${cents} cents`;
  needle.style.insetInlineStart = `calc(${Math.min(1, Math.max(0, t.offset)) * 100}% - 0.175rem)`;
  needle.classList.toggle('in-tune', Math.abs(cents) <= 3);
}

// ---------------------------------------------------------------------------
// footswitch: keyboard-style and Bluetooth MIDI pedals (footswitch.js, midi-pedal.js; issue #10)
// ---------------------------------------------------------------------------

const PEDAL_RUN = {
  preset1: () => pedalSelect(state.bank * PRESETS_PER_BANK + 0),
  preset2: () => pedalSelect(state.bank * PRESETS_PER_BANK + 1),
  preset3: () => pedalSelect(state.bank * PRESETS_PER_BANK + 2),
  preset4: () => pedalSelect(state.bank * PRESETS_PER_BANK + 3),
  presetNext: () => pedalSelect(stepSlot(currentHwSlot(), 1, state.presetSlots)),
  presetPrev: () => pedalSelect(stepSlot(currentHwSlot(), -1, state.presetSlots)),
  bankUp: () => pedalBank(1),
  bankDown: () => pedalBank(-1),
  tuner: () => {
    const t = $('#tuner-on');
    if (t.disabled) return;
    t.checked = !t.checked;
    t.dispatchEvent(new Event('change'));
  },
};

/** The hardware slot the pedal steps from: the selected one, or the last one used in this bank. */
const currentHwSlot = () => (isHwSlot(state.slot) ? state.slot : state.bank * PRESETS_PER_BANK + state.lastIndex);

function pedalSelect(slot) {
  if (!state.connected || slot >= state.presetSlots) return;
  if (slot === state.slot) return;
  return selectSlot(slot);
}

function pedalBank(delta) {
  const banks = Math.ceil(state.presetSlots / PRESETS_PER_BANK);
  if (!state.connected || banks < 2) return;
  const bank = (((state.bank + delta) % banks) + banks) % banks;
  return selectSlot(bank * PRESETS_PER_BANK + state.lastIndex);
}

function pedalToggle(slot) {
  if (!state.connected || !state.preset) return;
  const i = findSlotBlock(state.preset, slot, slotOf);
  if (i < 0) return;
  const fx = state.preset.pedals[i];
  fx.isOn = !fx.isOn;
  rig.setOnOff(i, fx.isOn);
  rig.flash(i);
  state.client.setEffectOnOff(fx.name, fx.isOn).catch((e) => (logLine('err', e.message), reportError('set-on-off', e)));
}

const footswitch = new Footswitch({
  storage: safeLocalStorage(),
  run: (action, input) => {
    logLine('info', `footswitch: ${describeInput(input)} → ${ACTIONS.find((a) => a.id === action)?.label ?? action}`);
    if (action.startsWith('toggle:')) return pedalToggle(action.slice(7));
    PEDAL_RUN[action]?.();
  },
});

const midiPedal = useMock ? new MockMidiPedal() : new BleMidiPedal();
if (useMock) window.mockPedal = midiPedal; // devtools: mockPedal.cc(80), mockPedal.note(60)
midiPedal.onLog = (text) => logLine('info', text);
midiPedal.onMessage = (msg) => footswitch.handle(midiInput(msg), 'midi');
midiPedal.onDisconnect = () => {
  logLine('info', 'MIDI pedal disconnected');
  toast('The MIDI pedal disconnected.', 'warn');
  renderPedalDialog();
};

document.addEventListener('keydown', (e) => {
  // While learning, any usable key is taken (even in the dialog); otherwise only with keyboard pedals on
  // and no dialog open, so typing a preset name or using a dialog never changes the amp.
  const learning = !!footswitch.learning;
  if (!learning && (!footswitch.enabled || document.querySelector('dialog[open]'))) return;
  const el = e.target instanceof Element ? e.target : null;
  const target = learning ? {} : { tag: el?.tagName, type: el?.getAttribute?.('type') ?? (el?.tagName === 'INPUT' ? 'text' : ''), role: el?.getAttribute?.('role'), editable: !!el?.isContentEditable };
  const input = keyInput(e, target);
  if (!input) return;
  if (footswitch.handle(input, 'key')) e.preventDefault();
});

function renderPedalDialog() {
  $('#pedal-keys-on').checked = footswitch.enabled;
  const supported = useMock || BleMidiPedal.isSupported();
  $('#pedal-midi-connect').disabled = !supported;
  $('#pedal-midi-connect').textContent = midiPedal.connected ? 'Disconnect MIDI pedal' : 'Connect MIDI pedal…';
  $('#pedal-midi-status').textContent = !supported
    ? 'Bluetooth isn\'t available here.'
    : midiPedal.connected
      ? `Connected: ${midiPedal.name}`
      : 'No MIDI pedal connected.';
  const learning = footswitch.learning;
  $('#pedal-map').replaceChildren(
    ...ACTIONS.map((a) => {
      const li = document.createElement('li');
      li.classList.toggle('learning', learning === a.id);
      const inputs = footswitch.inputsFor(a.id);
      const label = Object.assign(document.createElement('span'), { className: 'pedal-action', textContent: a.label });
      const bound = Object.assign(document.createElement('span'), {
        className: 'pedal-inputs',
        textContent: learning === a.id ? 'Press a pedal button…' : inputs.length ? inputs.map(describeInput).join(', ') : 'Not set',
      });
      const buttons = Object.assign(document.createElement('span'), { className: 'pedal-buttons' });
      const learn = Object.assign(document.createElement('button'), { type: 'button', textContent: learning === a.id ? 'Cancel' : 'Learn' });
      learn.setAttribute('aria-label', `${learning === a.id ? 'Cancel learning' : 'Learn'}: ${a.label}`);
      learn.addEventListener('click', () => {
        if (footswitch.learning === a.id) return footswitch.cancelLearn();
        footswitch.learn(a.id).then((input) => input && toast(`${describeInput(input)} now does: ${a.label}`, 'ok'));
      });
      const clear = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Clear', disabled: !inputs.length });
      clear.setAttribute('aria-label', `Clear: ${a.label}`);
      clear.addEventListener('click', () => footswitch.clear(a.id));
      buttons.append(learn, clear);
      li.append(label, buttons, bound);
      return li;
    }),
  );
}

for (const [id, layout] of Object.entries(LAYOUTS)) $('#pedal-layout').append(new Option(layout.label, id));
$('#pedal-layout').addEventListener('change', (e) => {
  if (!e.target.value) return;
  footswitch.applyLayout(e.target.value);
  e.target.value = '';
});
$('#pedal-reset').addEventListener('click', () => {
  if (confirm('Reset all pedal buttons to the defaults (Ignitron and page-turner keys)?')) footswitch.reset();
});
$('#pedal-keys-on').addEventListener('change', (e) => (footswitch.enabled = e.target.checked));
footswitch.addEventListener('change', () => $('#pedal-dialog').open && renderPedalDialog());

$('#pedal-midi-connect').addEventListener('click', async () => {
  if (midiPedal.connected) return midiPedal.disconnect();
  const btn = $('#pedal-midi-connect');
  btn.disabled = true;
  $('#pedal-midi-status').textContent = 'Connecting…';
  btPickerFor = 'pedal';
  try {
    const { name } = await midiPedal.connect();
    logLine('info', `MIDI pedal connected: ${name}`);
  } catch (err) {
    if (err.name !== 'NotFoundError') {
      logLine('err', err.message);
      reportError('midi-connect', err);
      toast(`Couldn't connect the MIDI pedal: ${err.message}`, 'warn', { label: 'Troubleshooting', run: () => openHelp('footswitch') });
    }
  } finally {
    btPickerFor = 'amp';
    renderPedalDialog();
  }
});

$('#pedal-open').addEventListener('click', () => {
  $('#settings-dialog').close();
  renderPedalDialog();
  $('#pedal-dialog').showModal();
});
$('#pedal-dialog').addEventListener('close', () => footswitch.cancelLearn());
$('#pedal-dialog').addEventListener('click', (e) => {
  if (e.target.closest('[data-help]')) $('#pedal-dialog').close();
});

// ---------------------------------------------------------------------------
// console
// ---------------------------------------------------------------------------

const NOISY = new Set(['param', 'tuner']);

function logMessage(dir, m) {
  if (consoleEls.hideParams.checked && NOISY.has(m.type)) return;
  const li = document.createElement('li');
  li.className = `${dir}${m.type === 'unknown' || m.type === 'unparsed' ? ' unknown' : ''}`;
  li.append(formatMessage(dir, m));
  appendLog(consoleEls.log, li);
}

function formatMessage(dir, m) {
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  const arrow = dir === 'tx' ? '→' : '←';
  const fields = { ...m };
  for (const k of ['cmd', 'sub', 'key', 'type', 'raw', 'seq', 'checksumOk', 'direction', 'timeMs', 't', 'solicited']) delete fields[k];
  const meta = document.createElement('span');
  meta.className = 'meta';
  meta.textContent = `${m.t != null ? `${m.t.toFixed(3)}s ` : ''}${arrow} [${m.key}] #${(m.seq ?? 0).toString(16)} `;
  summary.append(meta, `${m.type}${m.checksumOk === false ? ' (BAD CHECKSUM)' : ''} ${summarize(fields)}`);
  details.append(summary);
  const pre = document.createElement('code');
  pre.className = 'hex';
  pre.textContent = (m.raw ?? []).map((b) => toHex(b)).join('\n');
  details.append(pre);
  return details;
}

function summarize(fields) {
  if (fields.preset) {
    const p = fields.preset;
    return `"${p.name}" slot=${p.current ? 'current' : p.slot} ${p.pedals.map((f) => (f.isOn ? f.name : `(${f.name})`)).join(' → ')}`;
  }
  return Object.entries(fields)
    .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : typeof v === 'number' && !Number.isInteger(v) ? v.toFixed(4) : v}`)
    .join(' ');
}

function logLine(cls, text) {
  const li = document.createElement('li');
  li.className = cls;
  li.textContent = text;
  appendLog(consoleEls.log, li);
}

function appendLog(list, li) {
  list.prepend(li);
  while (list.children.length > 500) list.lastElementChild.remove();
}

// Console as plain text, oldest first (the list is newest first), with each message's raw bytes.
function consoleText() {
  return [...consoleEls.log.children]
    .reverse()
    .map((li) => {
      const summary = li.querySelector('summary');
      if (!summary) return li.textContent;
      const hex = li.querySelector('.hex')?.textContent.trim().split('\n').join(' ');
      return `${summary.textContent}${hex ? `\n    ${hex}` : ''}`;
    })
    .join('\n');
}

$('#copy-log').addEventListener('click', async () => {
  const text = consoleText();
  if (!text) return toast('The Console is empty.');
  try {
    await navigator.clipboard.writeText(text);
    toast(`Copied ${consoleEls.log.children.length} Console lines.`, 'ok');
  } catch {
    toast('Couldn\'t copy automatically. Select the lines in the Console and copy them by hand.', 'warn');
  }
});

$('#clear-log').addEventListener('click', () => consoleEls.log.replaceChildren());

$('#raw-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.connected) return;
  const text = consoleEls.rawInput.value.trim();
  try {
    const bytes = fromHex(text);
    if (bytes[0] === 0x01 && bytes[1] === 0xfe) await state.client.sendRaw(bytes);
    else if (bytes.length >= 2) await state.client.send({ cmd: bytes[0], sub: bytes[1], data: bytes.subarray(2) });
    else throw new Error('need at least cmd and sub bytes');
  } catch (err) {
    logLine('err', err.message);
  }
});

// Pop-out: the live Console nodes move into console.html and back, keeping their
// listeners. The connection stays in this window, so closing it closes the pop-out.
let consoleWindow = null;

function popOutConsole() {
  if (consoleWindow && !consoleWindow.closed) return consoleWindow.focus();
  const win = window.open('console.html', 'kindling-console', 'popup,width=760,height=680');
  if (!win) return logLine('err', 'the browser blocked the Console window');
  consoleWindow = win;
  win.addEventListener('load', () => {
    win.document.getElementById('console-host').append(win.document.adoptNode(consoleEls.body));
    win.document.addEventListener('click', onHelpClick);
    $('#console-popout', win.document).hidden = true;
    $('#console-away').hidden = false;
    win.addEventListener('pagehide', returnConsole);
  });
}

function returnConsole() {
  if (consoleEls.body.ownerDocument !== document) $('#panel-console').append(document.adoptNode(consoleEls.body));
  $('#console-popout').hidden = false;
  $('#console-away').hidden = true;
  const win = consoleWindow;
  consoleWindow = null;
  if (win && !win.closed) win.close();
}

$('#console-popout').addEventListener('click', popOutConsole);
$('#console-return').addEventListener('click', returnConsole);
window.addEventListener('pagehide', () => consoleWindow?.close());
// The native apps' web views can't open extra windows.
if (CapacitorBleTransport.isAvailable()) $('#console-popout').hidden = true;

// ---------------------------------------------------------------------------
// capture decoder
// ---------------------------------------------------------------------------

let captureMessages = [];

$('#capture-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const { fragments, messages } = decodeBtsnoop(new Uint8Array(await file.arrayBuffer()));
    captureMessages = messages;
    const kinds = [...new Set(fragments.map((f) => f.transport))].join(', ') || 'none';
    const unknown = messages.filter((m) => m.type === 'unknown' || m.type === 'unparsed').length;
    $('#capture-summary').textContent = fragments.length
      ? `${messages.length} Spark messages (${unknown} not yet understood) from ${fragments.length} fragments over ${kinds}.`
      : 'No Spark traffic found in this capture. Was the official app connected while logging?';
    renderCapture();
  } catch (err) {
    $('#capture-summary').textContent = `Could not read capture: ${err.message}`;
  }
});
$('#capture-unknown').addEventListener('change', renderCapture);

function renderCapture() {
  const only = $('#capture-unknown').checked;
  const list = $('#capture-log');
  list.replaceChildren();
  for (const m of captureMessages) {
    if (only && m.type !== 'unknown' && m.type !== 'unparsed') continue;
    const li = document.createElement('li');
    const dir = m.direction === 'toAmp' ? 'tx' : 'rx';
    li.className = `${dir}${m.type === 'unknown' || m.type === 'unparsed' ? ' unknown' : ''}`;
    li.append(formatMessage(dir, m));
    list.append(li);
  }
}

// ---------------------------------------------------------------------------
// tabs (roving tabindex, arrow-key navigation)
// ---------------------------------------------------------------------------

const tabs = $$('[role="tab"]');
function selectTab(tab) {
  for (const t of tabs) {
    const on = t === tab;
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
    document.getElementById(t.getAttribute('aria-controls')).hidden = !on;
  }
}
tabs.forEach((t, i) => {
  t.addEventListener('click', () => selectTab(t));
  t.addEventListener('keydown', (e) => {
    const d = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!d) return;
    const next = tabs[(i + d + tabs.length) % tabs.length];
    selectTab(next);
    next.focus();
  });
});

// ---------------------------------------------------------------------------
// Electron: Chromium has no built-in Bluetooth chooser there, so the main
// process forwards the scan results and we show our own picker.
// ---------------------------------------------------------------------------

// What the next Bluetooth chooser is for: the amp (Connect) or a MIDI pedal (Footswitch).
let btPickerFor = 'amp';

function setupDesktopDevicePicker(desktop) {
  const dialog = $('#bt-picker');
  const list = $('#bt-list');
  let open = false;
  const choose = (id) => {
    desktop.selectBluetoothDevice(id);
    open = false;
    dialog.close();
  };
  desktop.onBluetoothDevices((devices) => {
    if (!open) {
      open = true;
      const pedal = btPickerFor === 'pedal';
      $('#bt-title').textContent = pedal ? 'Choose your MIDI pedal' : 'Choose your amp';
      $('#bt-scanning').textContent = pedal
        ? 'Scanning… make sure the pedal is on and not connected to anything else.'
        : 'Scanning… make sure the amp is on and the official app is closed.';
      dialog.showModal();
    }
    list.replaceChildren(
      ...devices.map((d) => {
        const li = document.createElement('li');
        const b = Object.assign(document.createElement('button'), { type: 'button', textContent: d.name || d.id });
        b.addEventListener('click', () => choose(d.id));
        li.append(b);
        return li;
      }),
    );
    $('#bt-scanning').hidden = devices.length > 0;
  });
  $('#bt-cancel').addEventListener('click', () => choose(''));
  dialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    choose('');
  });
}

if (useMock) setStatus('idle', 'Simulated amp');
// expose for poking around in devtools
window.spark = { state, EFFECTS };

function safeLocalStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}
