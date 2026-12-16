// Tests for TEXT2SPEAK-20: popup quick test ("Dán text để nghe thử"), the
// "Mở cài đặt" link, the collapsed advanced settings and the shared
// SPEAK/STOP pipeline (background settings snapshot + offscreen settingsFrom).
//
// - Static pins for popup.html/popup.js wiring and README docs.
// - Behaviour tests extract the self-contained createQuickTestController()
//   from popup.js and drive it with fake DOM/status/send callbacks.
// - Static pipeline pins for background.js and offscreen.js (both engines).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { MSG, TARGET } from '../lib/constants.js';

const read = (relative) => readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8');

function extractFunctionSource(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `expected to find "${signature}"`);

  // Destructuring parameters contain `{ ... }`: skip anything inside the
  // parameter parentheses before looking for the body's opening brace.
  let open = -1;
  let paren = 0;
  let quote = null;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && next === '/') {
      const nl = source.indexOf('\n', i);
      i = nl === -1 ? source.length : nl;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') paren += 1;
    else if (ch === ')') paren -= 1;
    else if (ch === '{' && paren === 0) {
      open = i;
      break;
    }
  }
  assert.ok(open >= 0, `expected an opening brace after "${signature}"`);

  let depth = 0;
  quote = null;
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && next === '/') {
      const nl = source.indexOf('\n', i);
      i = nl === -1 ? source.length : nl;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces while extracting "${signature}"`);
}

const popupJs = read('popup.js');
const QUICK_TEST_SIGNATURE =
  'function createQuickTestController({ send, getText, setStatus, setButton, msg = MSG }) {';
const quickTestSource = extractFunctionSource(popupJs, QUICK_TEST_SIGNATURE);
const createQuickTestController = new Function(
  'MSG',
  `${quickTestSource}\nreturn createQuickTestController;`,
)(MSG);

function createHarness(options = {}) {
  const sends = [];
  const statuses = [];
  const buttons = [];
  const buttonState = { label: '', ariaPressed: '' };
  let text = options.text ?? '';
  let responder = options.responder || (async () => ({ ok: true }));
  const msg = options.msg || { SPEAK: 'speak', STOP: 'stop' };

  const args = {
    send: async (payload) => {
      sends.push(payload);
      return responder(payload);
    },
    getText: () => text,
    setStatus: (message, tone = '') => {
      statuses.push({ message, tone });
    },
    setButton: (label, active) => {
      buttonState.label = label;
      buttonState.ariaPressed = active ? 'true' : 'false';
      buttons.push({ label, active });
    },
  };
  if (!options.omitMsg) args.msg = msg;

  const controller = createQuickTestController(args);
  return {
    controller,
    sends,
    statuses,
    buttons,
    buttonState,
    setText: (value) => {
      text = value;
    },
    setResponder: (fn) => {
      responder = fn;
    },
    lastStatus: () => statuses.at(-1),
    lastButton: () => buttons.at(-1),
  };
}

// ---------------------------------------------------------------------------
// popup.html pins
// ---------------------------------------------------------------------------

test('popup.html: quick test card, options link and collapsed advanced settings', () => {
  const html = read('popup.html');

  // Quick test textarea: label + placeholder + aria-label all name the action.
  const textareas = [...html.matchAll(/<textarea\b[^>]*>/gu)].map((match) => match[0]);
  const quickText = textareas.find((tag) => /id=["']quickTestText["']/u.test(tag));
  assert.ok(quickText, 'popup.html must have a #quickTestText textarea');
  assert.match(quickText, /placeholder=["']Dán text để nghe thử["']/u);
  assert.match(quickText, /aria-label=["']Dán text để nghe thử["']/u);
  const label = html.match(/<label[^>]*for=["']quickTestText["'][^>]*>([\s\S]*?)<\/label>/u);
  assert.ok(label, 'popup.html must have a <label for="quickTestText">');
  assert.match(label[1], /Dán text để nghe thử/u);

  const quickCard = html.match(/<div\b[^>]*id=["']quickTestCard["'][^>]*>/u)?.[0];
  assert.ok(quickCard, 'popup.html must have #quickTestCard');
  const button = html.match(/<button[^>]*id=["']quickTestButton["'][^>]*>([\s\S]*?)<\/button>/u);
  assert.ok(button, 'popup.html must have #quickTestButton');
  assert.match(button[0], /type=["']button["']/u);
  assert.match(button[1], /Nghe thử/u, 'quick test button must start as "Nghe thử"');
  const statusTag = html.match(/<[^>]*id=["']quickTestStatus["'][^>]*>/u)?.[0];
  assert.ok(statusTag, 'popup.html must have #quickTestStatus');
  assert.match(statusTag, /role=["']status["']/u);

  const link = html.match(/<a[^>]*id=["']openOptionsLink["'][^>]*>([\s\S]*?)<\/a>/u);
  assert.ok(link, 'popup.html must have #openOptionsLink');
  assert.match(link[1], /Mở cài đặt/u, 'options link must be labelled "Mở cài đặt"');

  // Advanced controls are collapsed inside <details id="advancedSettings">.
  const details = html.match(/<details\b[^>]*id=["']advancedSettings["'][^>]*>([\s\S]*?)<\/details>/u);
  assert.ok(details, 'popup.html must wrap advanced settings in <details id="advancedSettings">');
  assert.match(details[0], /<summary>/u);
  for (const id of ['systemVoiceSelect', 'dictionaryText', 'audioCacheCard', 'shortcutsCard']) {
    assert.match(
      details[1],
      new RegExp(`id=["']${id}["']`, 'u'),
      `#${id} must be inside the collapsed advanced section`,
    );
  }
  // Quick test must stay visible without expanding the advanced section.
  const detailsAt = html.indexOf('<details');
  assert.ok(html.indexOf('id="quickTestCard"') >= 0);
  assert.ok(html.indexOf('id="quickTestCard"') < detailsAt, 'quick test card must sit above the <details> block');

  assert.match(html, /<script[^>]+type=["']module["'][^>]+src=["']popup\.js["']/u);
  assert.doesNotMatch(html, /<script[^>]+src=["'](?:https?:)?\/\//u, 'popup script must stay local');
});

// ---------------------------------------------------------------------------
// createQuickTestController behaviour (extracted from popup.js)
// ---------------------------------------------------------------------------

test('createQuickTestController: controller source touches no tabs, chrome API or storage', () => {
  assert.doesNotMatch(quickTestSource, /\btabs\.|chrome\.|storage/u);
  // The SPEAK message carries only { type, text }: no tabId, no selection.
  assert.match(quickTestSource, /await\s+send\(\s*\{\s*type:\s*msg\.SPEAK,\s*text\s*\}\s*\)/u);
  assert.match(quickTestSource, /await\s+send\(\s*\{\s*type:\s*msg\.STOP\s*\}\s*\)/u);
});

test('createQuickTestController: initial render is inactive with "Nghe thử"', () => {
  const h = createHarness();

  assert.deepEqual(h.controller.snapshot(), { active: false });
  assert.deepEqual(h.buttons, [{ label: 'Nghe thử', active: false }]);
  assert.equal(h.buttonState.label, 'Nghe thử');
  assert.equal(h.buttonState.ariaPressed, 'false');
  assert.deepEqual(h.statuses, [], 'initial render must not overwrite the hint status');
  assert.deepEqual(h.sends, []);
});

test('createQuickTestController: empty/whitespace text is rejected without sending', async () => {
  for (const text of ['', '   \n\t ', undefined, null]) {
    const h = createHarness({ text });
    const result = await h.controller.toggle();

    assert.deepEqual(result, { action: 'speak', ok: false, error: 'empty' });
    assert.deepEqual(h.sends, [], 'must not send MSG.SPEAK for empty text');
    assert.deepEqual(h.lastStatus(), { message: 'Hãy dán văn bản để nghe thử.', tone: 'error' });
    assert.equal(h.buttonState.label, 'Nghe thử');
    assert.equal(h.buttonState.ariaPressed, 'false');
    assert.equal(h.controller.snapshot().active, false);
  }
});

test('createQuickTestController: speaks trimmed text via msg.SPEAK and activates', async () => {
  const h = createHarness({ text: '  Xin chào thế giới  ' });
  const result = await h.controller.toggle();

  assert.deepEqual(result, { action: 'speak', ok: true });
  assert.deepEqual(h.sends, [{ type: 'speak', text: 'Xin chào thế giới' }]);
  assert.equal('tabId' in h.sends[0], false, 'quick test must not target a tab');
  assert.equal(h.controller.snapshot().active, true);
  assert.equal(h.buttonState.label, 'Dừng');
  assert.equal(h.buttonState.ariaPressed, 'true');
  assert.deepEqual(h.statuses, [{ message: 'Đang nghe thử…', tone: '' }]);
  assert.deepEqual(h.lastButton(), { label: 'Dừng', active: true });
});

test('createQuickTestController: defaults to lib MSG.SPEAK/MSG.STOP when msg is omitted', async () => {
  const h = createHarness({ text: 'Xin chào', omitMsg: true });
  await h.controller.toggle();
  await h.controller.toggle();

  assert.deepEqual(h.sends, [{ type: MSG.SPEAK, text: 'Xin chào' }, { type: MSG.STOP }]);
  assert.equal(TARGET.BACKGROUND, 'background');
});

test('createQuickTestController: toggling while active sends STOP and returns to inactive', async () => {
  const h = createHarness({ text: 'Xin chào' });
  await h.controller.toggle();
  const result = await h.controller.toggle();

  assert.deepEqual(result, { action: 'stop', ok: true });
  assert.deepEqual(h.sends, [{ type: 'speak', text: 'Xin chào' }, { type: 'stop' }]);
  assert.equal(h.controller.snapshot().active, false);
  assert.equal(h.buttonState.label, 'Nghe thử');
  assert.equal(h.buttonState.ariaPressed, 'false');
  assert.deepEqual(h.lastStatus(), { message: 'Đã dừng nghe thử.', tone: '' });
  assert.equal(h.lastButton().active, false);
});

test('createQuickTestController: response ok:false deactivates with the response error', async () => {
  const h = createHarness({
    text: 'Xin chào',
    responder: async () => ({ ok: false, error: 'host chưa sẵn sàng' }),
  });
  const result = await h.controller.toggle();

  assert.deepEqual(result, { action: 'speak', ok: false, error: 'host chưa sẵn sàng' });
  assert.equal(h.controller.snapshot().active, false);
  assert.equal(h.buttonState.label, 'Nghe thử');
  assert.equal(h.buttonState.ariaPressed, 'false');
  assert.deepEqual(h.lastStatus(), {
    message: 'Không nghe thử được: host chưa sẵn sàng.',
    tone: 'error',
  });
});

test('createQuickTestController: null/ok:false response without an error uses the fallback message', async () => {
  for (const response of [null, { ok: false }]) {
    const h = createHarness({ text: 'Xin chào', responder: async () => response });
    const result = await h.controller.toggle();

    assert.deepEqual(result, { action: 'speak', ok: false, error: 'lỗi không rõ' });
    assert.deepEqual(h.lastStatus(), { message: 'Không nghe thử được: lỗi không rõ.', tone: 'error' });
    assert.equal(h.controller.snapshot().active, false);
    assert.equal(h.buttonState.label, 'Nghe thử');
  }
});

test('createQuickTestController: send throwing deactivates with a connection error', async () => {
  const h = createHarness({
    text: 'Xin chào',
    responder: async () => {
      throw new Error('mất kết nối');
    },
  });
  const result = await h.controller.toggle();

  assert.deepEqual(result, { action: 'speak', ok: false, error: 'mất kết nối' });
  assert.equal(h.controller.snapshot().active, false);
  assert.equal(h.buttonState.label, 'Nghe thử');
  assert.equal(h.buttonState.ariaPressed, 'false');
  assert.deepEqual(h.lastStatus(), {
    message: 'Không kết nối được extension: mất kết nối.',
    tone: 'error',
  });
});

test('createQuickTestController: handleEvent ignores events while inactive', () => {
  const h = createHarness();
  const events = [
    null,
    undefined,
    {},
    { type: 'stopped' },
    { type: 'ended' },
    { type: 'error', message: 'x' },
    { type: 'playback', tabId: 3 },
  ];
  for (const event of events) {
    assert.equal(h.controller.handleEvent(event), false);
  }
  assert.deepEqual(h.statuses, []);
  assert.deepEqual(h.buttons, [{ label: 'Nghe thử', active: false }]);
  assert.equal(h.controller.snapshot().active, false);
});

test('createQuickTestController: handleEvent terminal events deactivate while active', async () => {
  const cases = [
    { event: { type: 'stopped' }, status: 'Đã dừng nghe thử.', tone: '' },
    { event: { type: 'ended' }, status: 'Đã nghe xong.', tone: '' },
    { event: { type: 'error', message: 'host lỗi' }, status: 'Không nghe thử được: host lỗi.', tone: 'error' },
    { event: { type: 'error' }, status: 'Không nghe thử được: lỗi không rõ.', tone: 'error' },
    { event: { type: 'playback', tabId: 7 }, status: 'Đã dừng nghe thử.', tone: '' },
  ];

  for (const { event, status, tone } of cases) {
    const h = createHarness({ text: 'Xin chào' });
    await h.controller.toggle();
    assert.equal(h.controller.snapshot().active, true);

    assert.equal(h.controller.handleEvent(event), true, `event ${JSON.stringify(event)} must be handled`);
    assert.equal(h.controller.snapshot().active, false);
    assert.equal(h.buttonState.label, 'Nghe thử');
    assert.equal(h.buttonState.ariaPressed, 'false');
    assert.deepEqual(h.lastStatus(), { message: status, tone });
  }
});

test('createQuickTestController: unattributed playback and unknown events are ignored while active', async () => {
  const h = createHarness({ text: 'Xin chào' });
  await h.controller.toggle();
  const statusesBefore = h.statuses.length;
  const buttonsBefore = h.buttons.length;

  assert.equal(h.controller.handleEvent({ type: 'playback', tabId: null }), false);
  assert.equal(h.controller.handleEvent({ type: 'playback' }), false);
  assert.equal(h.controller.handleEvent({ type: 'status', ok: true }), false);

  assert.equal(h.controller.snapshot().active, true);
  assert.equal(h.statuses.length, statusesBefore);
  assert.equal(h.buttons.length, buttonsBefore);
});

test('createQuickTestController: stop() deactivates an active test and is a no-op when inactive', async () => {
  const h = createHarness({ text: 'Xin chào' });

  assert.equal(h.controller.stop(), false);
  await h.controller.toggle();
  assert.equal(h.controller.stop(), true);
  assert.equal(h.controller.snapshot().active, false);
  assert.deepEqual(h.lastStatus(), { message: 'Đã dừng nghe thử.', tone: '' });
  assert.equal(h.controller.stop(), false);
});

test('createQuickTestController: stale speak response after stop is ignored', async () => {
  let resolveSpeak;
  const pending = new Promise((resolve) => {
    resolveSpeak = resolve;
  });
  const h = createHarness({
    text: 'Xin chào',
    responder: (payload) => (payload.type === 'speak' ? pending : Promise.resolve({ ok: true })),
  });

  const first = h.controller.toggle();
  assert.equal(h.controller.snapshot().active, true);
  const stopResult = await h.controller.toggle();
  assert.deepEqual(stopResult, { action: 'stop', ok: true });
  assert.equal(h.controller.snapshot().active, false);
  assert.equal(h.buttonState.label, 'Nghe thử');

  resolveSpeak({ ok: true });
  const firstResult = await first;
  assert.deepEqual(firstResult, { action: 'speak', ok: false, stale: true });
  assert.equal(h.controller.snapshot().active, false, 'stale response must not re-activate the button');
  assert.equal(h.buttonState.label, 'Nghe thử');
  assert.equal(h.buttonState.ariaPressed, 'false');
  assert.deepEqual(h.lastStatus(), { message: 'Đã dừng nghe thử.', tone: '' });
});

// ---------------------------------------------------------------------------
// popup.js wiring pins
// ---------------------------------------------------------------------------

test('popup.js: quick test controller wiring, options link and event dispatch', () => {
  const js = popupJs;

  for (const id of ['quickTestText', 'quickTestButton', 'quickTestStatus', 'openOptionsLink']) {
    assert.match(js, new RegExp(`\\$\\(\\s*'${id}'\\s*\\)`, 'u'), `popup.js must look up #${id}`);
  }

  const wiringAt = js.indexOf('const quickTestController = createQuickTestController(');
  assert.ok(wiringAt >= 0, 'popup.js must create the quick test controller');
  const wiring = js.slice(wiringAt, js.indexOf('const ENGINE_HINTS', wiringAt));
  assert.match(wiring, /getText:\s*\(\)\s*=>\s*\(quickTestText\s*\?\s*quickTestText\.value\s*:\s*''\)/u);
  assert.match(
    wiring,
    /setAttribute\(\s*'aria-pressed'\s*,\s*active\s*\?\s*'true'\s*:\s*'false'\s*\)/u,
    'the button must expose aria-pressed from the active flag',
  );
  assert.match(
    wiring,
    /msg:\s*\{\s*SPEAK:\s*MSG\.SPEAK,\s*STOP:\s*MSG\.STOP\s*\}/u,
    'the popup must map the controller msg to the real MSG constants',
  );

  assert.match(
    js,
    /quickTestButton\.addEventListener\(\s*'click'\s*,\s*\(\)\s*=>\s*\{\s*quickTestController\.toggle\(\s*\);\s*\}\)/u,
    'the quick test button must call quickTestController.toggle()',
  );

  const linkAt = js.indexOf("openOptionsLink.addEventListener('click'");
  assert.ok(linkAt >= 0, 'popup.js must bind #openOptionsLink');
  const linkBlock = js.slice(linkAt, js.indexOf('quickTestButton.addEventListener', linkAt));
  assert.match(linkBlock, /event\.preventDefault\(\s*\)/u);
  assert.match(linkBlock, /typeof chrome\.runtime\.openOptionsPage === 'function'/u);
  assert.match(linkBlock, /chrome\.runtime\.openOptionsPage\(\s*\)/u);
  assert.match(
    linkBlock,
    /chrome\.tabs\.create\(\s*\{\s*url:\s*chrome\.runtime\.getURL\(\s*'options\.html'\s*\)\s*\}\s*\)/u,
    'the options link must fall back to opening options.html in a tab',
  );

  const listenerAt = js.indexOf('chrome.runtime.onMessage.addListener');
  assert.ok(listenerAt >= 0, 'popup.js must listen to runtime UI messages');
  const listener = js.slice(listenerAt);
  assert.match(
    listener,
    /message\.type === 'playback'[\s\S]{0,160}?quickTestController\.handleEvent\(\s*message\s*\)/u,
    'playback events must reach the quick test controller',
  );
  assert.match(
    listener,
    /message\.type === 'stopped' \|\| message\.type === 'ended' \|\| message\.type === 'error'[\s\S]{0,160}?quickTestController\.handleEvent\(\s*message\s*\)/u,
    'stopped/ended/error events must reach the quick test controller',
  );

  assert.doesNotMatch(js, /\bconsole\s*\./u, 'popup.js must not log (no console.* calls)');
});

// ---------------------------------------------------------------------------
// pipeline pins: background settings snapshot + offscreen handleSpeak
// ---------------------------------------------------------------------------

test('background.js: MSG.SPEAK is in NEEDS_SETTINGS and forwardToEngine attaches the settings snapshot', () => {
  const bg = read('background.js');

  const importMatch = bg.match(/import\s*\{([^}]*)\}\s*from\s*['"]\.\/lib\/settings\.js['"]/u);
  assert.ok(importMatch, 'background.js must import lib/settings.js');
  assert.match(importMatch[1], /\bsettingsFromStorage\b/u);
  assert.match(importMatch[1], /\bmigrateStoredSettings\b/u);

  const setMatch = bg.match(/NEEDS_SETTINGS\s*=\s*new\s+Set\(\s*\[([^\]]*)\]/u);
  assert.ok(setMatch, 'background.js must declare NEEDS_SETTINGS as a Set literal');
  assert.match(setMatch[1], /\bMSG\.SPEAK\b/u, 'NEEDS_SETTINGS must include MSG.SPEAK');

  const forwardBody = extractFunctionSource(bg, 'async function forwardToEngine(message, tabId) {');
  assert.match(forwardBody, /const payload = \{ \.\.\.message, target: TARGET\.OFFSCREEN, tabId \};/u);
  assert.match(forwardBody, /NEEDS_SETTINGS\.has\(\s*message\.type\s*\)/u);
  assert.match(forwardBody, /payload\.settings\s*=\s*await\s+readSettings\(\s*\)/u);

  const readBody = extractFunctionSource(bg, 'const readSettings = async () => {');
  assert.match(readBody, /chrome\.storage\.sync\.get\(\s*DEFAULTS\s*\)/u);
  assert.match(readBody, /chrome\.storage\.sync\.get\(\s*PAUSE_DEFAULTS\s*\)/u);
  assert.match(readBody, /return\s+settingsFromStorage\(/u, 'settings snapshots must be normalised');

  const migrateBody = extractFunctionSource(bg, 'async function migrateSettings() {');
  assert.match(migrateBody, /migrateStoredSettings\(\s*stored\s*\)/u);
  assert.match(migrateBody, /chrome\.storage\.sync\.set\(\s*patch\s*\)/u);

  // Extension-page messages (popup quick test) have no sender.tab: tabId is null,
  // so the quick test never needs a tab or a selection.
  assert.match(bg, /const tabId = sender\?\.tab\?\.id \?\? message\.tabId \?\? null;/u);
  assert.match(bg, /forwardToEngine\(message, tabId\)/u);
});

test('offscreen.js: handleSpeak normalises settings and runs system + native from the same text', () => {
  const off = read('offscreen.js');

  const importMatch = off.match(/import\s*\{([^}]*)\}\s*from\s*['"]\.\/lib\/settings\.js['"]/u);
  assert.ok(importMatch, 'offscreen.js must import lib/settings.js');
  assert.match(importMatch[1], /\bsettingsFromStorage\b/u);

  const settingsBody = extractFunctionSource(off, 'function settingsFrom(message) {');
  assert.match(settingsBody, /settingsFromStorage\(\s*message\?\.settings\s*\|\|\s*\{\}\s*\)/u);

  const speakBody = extractFunctionSource(off, 'async function handleSpeak(message) {');
  assert.match(speakBody, /const settings = settingsFrom\(message\)/u);
  assert.match(speakBody, /const mode = engineOrDefault\(settings\.engine\)/u);
  assert.match(speakBody, /const text = prepareSpeechText\(/u, 'both engines must share prepared text');
  assert.match(speakBody, /const base = \{[\s\S]*?\btext,/u);
  assert.match(
    speakBody,
    /if\s*\(\s*mode\s*===\s*'system'\s*\)\s*\{\s*startSystem\(base,\s*'forced'\)/u,
    'mode system must speak base directly',
  );
  assert.match(speakBody, /const active = \{ \.\.\.base, engine: 'native', generation \}/u);
  assert.match(
    speakBody,
    /type:\s*MSG\.NATIVE_SPEAK,[\s\S]{0,300}?\btext,/u,
    'the native path must send the same prepared text',
  );
  assert.match(speakBody, /options:\s*speechOptionsFrom\(settings\)/u);
});

// ---------------------------------------------------------------------------
// README docs
// ---------------------------------------------------------------------------

test('README documents quick test and the shared settings pipeline', () => {
  const doc = read('README.md');

  assert.match(doc, /Nghe thử nhanh/u);
  assert.match(doc, /Dán text để nghe thử/u);
  assert.match(doc, /createQuickTestController\(\)/u);
  assert.match(doc, /MSG\.SPEAK/u);
  assert.match(doc, /MSG\.STOP/u);
  assert.match(doc, /không cần bôi đen tab/u);
  assert.match(doc, /không ghi đè settings/u);
  assert.match(doc, /`playback`\/`stopped`\/`ended`\/`error`/u);
});
