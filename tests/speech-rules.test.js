// Tests for TEXT2SPEAK-13: custom pronunciation dictionary + built-in Vietnamese
// normalisation (lib/speech-rules.js), their shared offscreen apply point, and
// the popup/README surface.
//
// - Pure tests for normalize/read/dictionary validate/apply/CRUD.
// - Static pins for popup UI, popup persistence and privacy (no text logging).
// - Integration: offscreen.js is imported against a mocked `chrome`/audio/
//   speechSynthesis environment and driven with real SPEAK messages typed for
//   both the OS-voice engine (`system`) and the native host (`auto`).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  DEFAULTS,
  MSG,
  TARGET,
} from '../lib/constants.js';
import {
  DICTIONARY_LIMITS,
  addSpeechRule,
  applySpeechDictionary,
  formatSpeechDictionary,
  normalizeSpeechDictionary,
  normalizeVietnameseSpeech,
  prepareSpeechText,
  readVietnameseNumber,
  removeSpeechRule,
  splitProtectedSpans,
  updateSpeechRule,
  validateSpeechRule,
} from '../lib/speech-rules.js';

const read = (relative) => readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8');

// ---------------------------------------------------------------------------
// built-in Vietnamese normalisation
// ---------------------------------------------------------------------------

test('normalizeVietnameseSpeech: the required examples', () => {
  assert.equal(
    normalizeVietnameseSpeech('10/2025'),
    'tháng mười năm hai nghìn không trăm hai mươi lăm',
  );
  assert.equal(
    normalizeVietnameseSpeech('10/12/2025'),
    'ngày mười tháng mười hai năm hai nghìn không trăm hai mươi lăm',
  );
  assert.equal(normalizeVietnameseSpeech('14:30'), 'mười bốn giờ ba mươi');
  assert.equal(normalizeVietnameseSpeech('6,5 triệu đô'), 'sáu phẩy năm triệu đô');
  assert.equal(normalizeVietnameseSpeech('2023 ổng nghỉ.'), '2023 ổng nghỉ.');
  assert.match(normalizeVietnameseSpeech('Tăng 50%'), /phần trăm$/u);
  assert.equal(normalizeVietnameseSpeech('Tăng 50%'), 'Tăng năm mươi phần trăm');
  assert.equal(normalizeVietnameseSpeech('còn 6,5%'), 'còn sáu phẩy năm phần trăm');
  assert.equal(normalizeVietnameseSpeech('dấu % lẻ'), 'dấu phần trăm lẻ');
});

test('normalizeVietnameseSpeech: date/time edge cases and invalid inputs stay untouched', () => {
  assert.equal(normalizeVietnameseSpeech('01/01/2000'), 'ngày một tháng một năm hai nghìn');
  assert.equal(normalizeVietnameseSpeech('1/2025'), 'tháng một năm hai nghìn không trăm hai mươi lăm');
  assert.equal(normalizeVietnameseSpeech('14:00'), 'mười bốn giờ');
  assert.equal(normalizeVietnameseSpeech('08:05'), 'tám giờ lẻ năm');
  assert.equal(normalizeVietnameseSpeech('09:15'), 'chín giờ mười lăm');

  for (const untouched of ['32/13/2025', '10/13/2025', '0/2025', '10/0000', '25:99', '24:00', '12:60']) {
    assert.equal(normalizeVietnameseSpeech(untouched), untouched, `invalid pattern ${untouched}`);
  }
});

test('normalizeVietnameseSpeech: number reader handles Vietnamese tens/units/zeros', () => {
  assert.equal(readVietnameseNumber(0), 'không');
  assert.equal(readVietnameseNumber(5), 'năm');
  assert.equal(readVietnameseNumber(10), 'mười');
  assert.equal(readVietnameseNumber(15), 'mười lăm');
  assert.equal(readVietnameseNumber(21), 'hai mươi mốt');
  assert.equal(readVietnameseNumber(25), 'hai mươi lăm');
  assert.equal(readVietnameseNumber(105), 'một trăm lẻ năm');
  assert.equal(readVietnameseNumber(110), 'một trăm mười');
  assert.equal(readVietnameseNumber(2025), 'hai nghìn không trăm hai mươi lăm');
  assert.equal(readVietnameseNumber(2005), 'hai nghìn không trăm lẻ năm');
  assert.equal(readVietnameseNumber(-1), null);
  assert.equal(readVietnameseNumber(1.5), null);
});

test('normalizeVietnameseSpeech: protects URLs, e-mail, markdown and code spans', () => {
  const url = 'https://example.com/10/2025?t=14:30';
  assert.equal(normalizeVietnameseSpeech(`Xem ${url} nhé`), `Xem ${url} nhé`);

  const md = 'Xem [10/12/2025](https://a.example/14:30) và ![ảnh 10/2025](b.png)';
  assert.equal(normalizeVietnameseSpeech(md), md);

  const email = 'gửi tới a10/2025@example.com ngay';
  assert.equal(normalizeVietnameseSpeech(email), email);
  assert.equal(normalizeVietnameseSpeech('mail 10/2025@example.com'), 'mail 10/2025@example.com');

  const code = 'mã `10/12/2025` và ```14:30``` giữ nguyên';
  assert.equal(normalizeVietnameseSpeech(code), code);

  // Prose around protected spans is still normalised.
  assert.equal(
    normalizeVietnameseSpeech(`Lúc 14:30 mở ${url}`),
    `Lúc mười bốn giờ ba mươi mở ${url}`,
  );

  const spans = splitProtectedSpans(`a ${url} b`);
  assert.deepEqual(spans.map((span) => span.protected), [false, true, false]);
});

// ---------------------------------------------------------------------------
// dictionary validation / CRUD
// ---------------------------------------------------------------------------

test('validateSpeechRule: literal defaults are whole-word, case-insensitive', () => {
  const result = validateSpeechRule({ find: 'OpenAI', replace: 'ô pần ai' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.rule, {
    find: 'OpenAI',
    replace: 'ô pần ai',
    mode: 'literal',
    wholeWord: true,
    caseSensitive: false,
  });

  assert.equal(validateSpeechRule({ find: '  ', replace: 'x' }).ok, false);
  assert.equal(validateSpeechRule({ find: 'a', replace: 'A b' }).ok, false, 'self-loop rejected');
  assert.equal(validateSpeechRule(null).ok, false);
  assert.equal(validateSpeechRule({ find: 'a', replace: 'x', mode: 'weird' }).ok, false);
});

test('validateSpeechRule: length limits and regex controls', () => {
  assert.equal(
    validateSpeechRule({ find: 'x'.repeat(DICTIONARY_LIMITS.maxFindLength + 1), replace: 'y' }).ok,
    false,
  );
  assert.equal(
    validateSpeechRule({ find: 'x', replace: 'y'.repeat(DICTIONARY_LIMITS.maxReplaceLength + 1) }).ok,
    false,
  );

  const regexOk = validateSpeechRule({
    find: '\\bAI\\b',
    replace: 'ây ai',
    mode: 'regex',
  });
  assert.equal(regexOk.ok, true);
  assert.equal(regexOk.rule.mode, 'regex');

  assert.equal(validateSpeechRule({ find: '(', replace: 'x', mode: 'regex' }).ok, false);
  assert.equal(validateSpeechRule({ find: 'a*', replace: 'x', mode: 'regex' }).ok, false);
  assert.equal(validateSpeechRule({ find: '(a+)+', replace: 'x', mode: 'regex' }).ok, false);
});

test('normalizeSpeechDictionary: JSON parsing, count/size limits and clear errors', () => {
  assert.deepEqual(normalizeSpeechDictionary(''), { ok: true, rules: [] });
  assert.deepEqual(normalizeSpeechDictionary('   '), { ok: true, rules: [] });

  const parsed = normalizeSpeechDictionary('[{"find":"HN","replace":"Hà Nội"}]');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.rules.length, 1);
  assert.equal(parsed.rules[0].wholeWord, true);

  const syntax = normalizeSpeechDictionary('[{oops]');
  assert.equal(syntax.ok, false);
  assert.match(syntax.error, /JSON/u);

  const notArray = normalizeSpeechDictionary('{"find":"a"}');
  assert.equal(notArray.ok, false);
  assert.match(notArray.error, /mảng/u);

  const emptyRule = normalizeSpeechDictionary([{ find: '', replace: 'x' }]);
  assert.equal(emptyRule.ok, false);
  assert.match(emptyRule.error, /Rule 1/u);

  const tooMany = normalizeSpeechDictionary(
    Array.from({ length: DICTIONARY_LIMITS.maxRules + 1 }, (_, i) => ({
      find: `f${i}`,
      replace: `r${i}`,
    })),
  );
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.error, /tối đa/u);

  const bigReplace = 'ư'.repeat(DICTIONARY_LIMITS.maxReplaceLength);
  const tooBig = normalizeSpeechDictionary(
    Array.from({ length: 60 }, (_, i) => ({ find: `find${i}`, replace: bigReplace })),
  );
  assert.equal(tooBig.ok, false);
  assert.match(tooBig.error, /quá lớn|quá dài/u);
});

test('dictionary CRUD helpers validate each operation', () => {
  const added = addSpeechRule([], { find: 'HN', replace: 'Hà Nội' });
  assert.equal(added.ok, true);
  assert.equal(added.rules.length, 1);

  const badAdd = addSpeechRule(added.rules, { find: '', replace: 'x' });
  assert.equal(badAdd.ok, false);

  const updated = updateSpeechRule(added.rules, 0, { find: 'HN', replace: 'Hà Nội city' });
  assert.equal(updated.ok, true);
  assert.equal(updated.rules[0].replace, 'Hà Nội city');
  assert.equal(updateSpeechRule(added.rules, 5, { find: 'a', replace: 'b' }).ok, false);

  const removed = removeSpeechRule(updated.rules, 0);
  assert.equal(removed.ok, true);
  assert.deepEqual(removed.rules, []);
  assert.equal(removeSpeechRule([], 0).ok, false);

  assert.equal(
    formatSpeechDictionary([{ find: 'HN', replace: 'Hà Nội' }]),
    JSON.stringify([{ find: 'HN', replace: 'Hà Nội', mode: 'literal', wholeWord: true, caseSensitive: false }], null, 2),
  );
});

// ---------------------------------------------------------------------------
// dictionary application + order / toggle
// ---------------------------------------------------------------------------

test('applySpeechDictionary: literal rules are whole-word and case-insensitive by default', () => {
  const rules = [{ find: 'api', replace: 'ây pi ai' }];
  assert.equal(applySpeechDictionary('API và apis', rules), 'ây pi ai và apis');
  assert.equal(applySpeechDictionary('API', [{ find: 'api', replace: 'ây pi ai', wholeWord: false }]), 'ây pi ai');
  assert.equal(applySpeechDictionary('API', [{ find: 'api', replace: 'ây pi ai', wholeWord: false, caseSensitive: true }]), 'API');
  assert.equal(applySpeechDictionary('OpenAI API', rules), 'OpenAI ây pi ai');
});

test('applySpeechDictionary: regex mode supports capture groups; literal $ stays literal', () => {
  const regexRules = [{ find: '(\\d+)-(\\d+)', replace: '$1 đến $2', mode: 'regex' }];
  assert.equal(applySpeechDictionary('10-20', regexRules), '10 đến 20');

  const literalRules = [{ find: 'giá', replace: '$5' }];
  assert.equal(applySpeechDictionary('giá $5', literalRules), '$5 $5');
});

test('applySpeechDictionary: order is array order; each rule runs once; bad rules are ignored', () => {
  const rules = [
    { find: 'HN', replace: 'Hà Nội' },
    { find: 'Hà Nội', replace: 'thủ đô' },
  ];
  assert.equal(applySpeechDictionary('HN', rules), 'thủ đô');
  assert.equal(
    applySpeechDictionary('HN', [{ find: 'HN', replace: 'Hà Nội' }, { find: '', replace: 'x' }]),
    'HN',
    'a corrupt dictionary is ignored safely',
  );
});

test('prepareSpeechText: dictionary first, then built-in; toggle disables built-in only', () => {
  const dictionary = [{ find: 'ngày ra mắt', replace: '10/12/2025' }];
  assert.equal(
    prepareSpeechText('Ngày ra mắt là 14:30', { dictionary }),
    'ngày mười tháng mười hai năm hai nghìn không trăm hai mươi lăm là mười bốn giờ ba mươi',
  );
  assert.equal(
    prepareSpeechText('Ngày ra mắt là 14:30', { dictionary, normalizeSpeech: false }),
    '10/12/2025 là 14:30',
  );
  assert.equal(
    prepareSpeechText('10/12/2025 14:30', { dictionary: [], normalizeSpeech: false }),
    '10/12/2025 14:30',
  );
  assert.equal(prepareSpeechText('', { dictionary }), '');
});

test('prepareSpeechText: protects URLs/email from dictionary too and caps output length', () => {
  const dictionary = [{ find: 'AI', replace: 'ây ai' }];
  assert.equal(
    prepareSpeechText('Mở https://ai.example/10/2025 lúc 14:30', { dictionary }),
    'Mở https://ai.example/10/2025 lúc mười bốn giờ ba mươi',
  );

  const longInput = '10/2025 '.repeat(4000);
  const out = prepareSpeechText(longInput, {});
  assert.ok(out.length <= 20_000, `output must be capped, got ${out.length}`);
});

// ---------------------------------------------------------------------------
// popup / docs / privacy static pins
// ---------------------------------------------------------------------------

test('popup.html/popup.js expose dictionary CRUD + normalize toggle and persist settings', () => {
  const html = read('popup.html');
  for (const id of [
    'normalizeSpeechToggle',
    'dictionaryText',
    'dictionaryStatus',
    'addDictionaryRule',
    'saveDictionary',
    'clearDictionary',
    'resetDictionary',
  ]) {
    assert.match(html, new RegExp(`id=["']${id}["']`, 'u'), `popup.html must have #${id}`);
  }
  assert.match(html, /id=["']normalizeSpeechToggle["'][^>]*type=["']checkbox["']|type=["']checkbox["'][^>]*id=["']normalizeSpeechToggle["']/u);

  const js = read('popup.js');
  assert.match(js, /from\s*['"]\.\/lib\/speech-rules\.js['"]/u, 'popup.js must import lib/speech-rules.js');
  assert.match(js, /normalizeSpeechDictionary\s*\(/u);
  assert.match(js, /addSpeechRule\s*\(/u);
  assert.match(js, /chrome\.storage\.sync\.set\(\s*\{\s*normalizeSpeech\s*:/u, 'toggle persists normalizeSpeech');
  assert.match(js, /chrome\.storage\.sync\.set\(\s*\{\s*speechDictionary\s*:/u, 'dictionary persists speechDictionary');
  assert.match(js, /DEFAULTS\.speechDictionary/u, 'reset uses DEFAULTS');
  assert.match(js, /changes\.normalizeSpeech/u, 'popup syncs normalizeSpeech changes');
  assert.match(js, /changes\.speechDictionary/u, 'popup syncs speechDictionary changes');

  const readme = read('README.md');
  assert.match(readme, /Chuẩn hóa tiếng Việt & từ điển phát âm/u);
  assert.match(readme, /10\/12\/2025/u);
  assert.match(readme, /14:30/u);
  assert.match(readme, /phần trăm/u);
  assert.match(readme, /sáu phẩy năm/u);
  assert.match(readme, /speechDictionary/u);
  assert.match(readme, /chrome\.storage\.sync/u);
  const hostDoc = read('docs/native-host.md');
  assert.match(hostDoc, /Chuẩn hóa trước khi gửi host/u);
});

test('privacy: speech-rules/offscreen never log text or dictionary; offscreen applies rules before both engines', () => {
  const rules = read('lib/speech-rules.js');
  assert.doesNotMatch(rules, /console\.(?:log|info|warn|error|debug)\s*\(/u, 'speech-rules must not log');
  assert.doesNotMatch(rules, /fetch\s*\(|XMLHttpRequest|WebSocket/u, 'speech-rules must not touch the network');

  const offscreen = read('offscreen.js');
  assert.match(offscreen, /import\s*\{[^}]*\bprepareSpeechText\b[^}]*\}\s*from\s*['"]\.\/lib\/speech-rules\.js['"]/u);
  const speak = offscreen.slice(offscreen.indexOf('async function handleSpeak'), offscreen.indexOf('// Voices / warm / status'));
  assert.ok(speak.length > 0);
  assert.match(speak, /prepareSpeechText\s*\(/u, 'handleSpeak must call prepareSpeechText');
  assert.match(speak, /dictionary\s*:\s*settings\.speechDictionary/u);
  assert.match(speak, /normalizeSpeech\s*:\s*settings\.normalizeSpeech\s*!==\s*false/u);
  assert.ok(
    speak.indexOf('prepareSpeechText') < speak.indexOf('const base ='),
    'text must be prepared before base (used by startSystem and native speak)',
  );
  assert.doesNotMatch(speak, /console\.(?:log|info|warn|error|debug)\s*\(/u, 'handleSpeak must not log text/settings');

  // Settings snapshot carries the new keys from DEFAULTS automatically.
  assert.equal(DEFAULTS.normalizeSpeech, true);
  assert.deepEqual(DEFAULTS.speechDictionary, []);
});

// ---------------------------------------------------------------------------
// integration: offscreen.js SPEAK path for system + native engines
// ---------------------------------------------------------------------------

test('offscreen SPEAK integration: both engines receive text processed by dictionary then built-in', async () => {
  const realSetInterval = globalThis.setInterval;
  const realSetTimeout = globalThis.setTimeout;
  const realChrome = globalThis.chrome;
  const realSpeechSynthesis = globalThis.speechSynthesis;
  const realUtterance = globalThis.SpeechSynthesisUtterance;
  const realAudioContext = globalThis.AudioContext;
  const wait = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms));

  const sent = [];
  const spoken = [];
  let listener = null;

  const fakeChrome = {
    runtime: {
      lastError: undefined,
      onMessage: { addListener: (fn) => { listener = fn; } },
      sendMessage: (message) => {
        sent.push(message);
        if (message?.type === MSG.NATIVE_CONNECT) {
          return Promise.resolve({ ok: true, available: true, state: 'ready', modelLoaded: true });
        }
        return Promise.resolve({ ok: true });
      },
      connect: () => ({
        postMessage() {},
        onMessage: { addListener() {} },
        onDisconnect: { addListener() {} },
      }),
    },
  };

  class FakeUtterance {
    constructor(text) {
      this.text = text;
    }
  }

  class FakeAudioContext {
    constructor() {
      this.state = 'running';
      this.currentTime = 0;
      this.sampleRate = 48_000;
      this.destination = {};
    }
    resume() {
      this.state = 'running';
      return Promise.resolve();
    }
    suspend() {
      this.state = 'suspended';
      return Promise.resolve();
    }
    createBuffer(channels, length, sampleRate) {
      return { length, sampleRate, getChannelData: () => new Float32Array(length || 1) };
    }
    createBufferSource() {
      return { buffer: null, onended: null, connect: () => ({ connect() {} }), start() {}, stop() {}, disconnect() {} };
    }
    createGain() {
      return { gain: { value: 0 }, connect: () => ({ connect() {} }), disconnect() {} };
    }
  }

  try {
    globalThis.setInterval = (fn, ms, ...args) => {
      const timer = realSetInterval(fn, ms, ...args);
      timer.unref?.();
      return timer;
    };
    globalThis.setTimeout = (fn, ms, ...args) => {
      const timer = realSetTimeout(fn, ms, ...args);
      timer.unref?.();
      return timer;
    };
    globalThis.chrome = fakeChrome;
    globalThis.speechSynthesis = {
      getVoices: () => [{ name: 'Vi', lang: 'vi-VN' }],
      addEventListener() {},
      speak: (utterance) => spoken.push(utterance),
      cancel() {},
      pause() {},
      resume() {},
    };
    globalThis.SpeechSynthesisUtterance = FakeUtterance;
    globalThis.AudioContext = FakeAudioContext;

    await import(`../offscreen.js?integration=${Date.now()}`);
    assert.equal(typeof listener, 'function', 'offscreen.js must register its runtime listener');

    const dispatchSpeak = (text, settings) => {
      listener(
        { target: TARGET.OFFSCREEN, type: MSG.SPEAK, text, tabId: 1, settings: { ...DEFAULTS, ...settings } },
        {},
        () => {},
      );
    };

    const dictionary = [{ find: 'Hôm nay', replace: 'Hôm ni' }];

    // 1. OS-voice fallback (`system`): utterance carries processed text.
    dispatchSpeak('Hôm nay 14:30 tăng 50%', {
      engine: 'system',
      speechDictionary: dictionary,
      normalizeSpeech: true,
    });
    for (let i = 0; i < 50 && spoken.length === 0; i += 1) await wait(5);
    assert.ok(spoken.length >= 1, 'system engine must speak an utterance');
    assert.equal(spoken[spoken.length - 1].text, 'Hôm ni mười bốn giờ ba mươi tăng năm mươi phần trăm');

    // 2. OS-voice with built-in toggle off: only the dictionary applies.
    dispatchSpeak('Hôm nay 14:30', {
      engine: 'system',
      speechDictionary: dictionary,
      normalizeSpeech: false,
    });
    for (let i = 0; i < 50 && spoken.length < 2; i += 1) await wait(5);
    assert.equal(spoken[spoken.length - 1].text, 'Hôm ni 14:30');

    // 3. Native engine (`auto`, host ready): the speak frame carries processed text.
    dispatchSpeak('10/12/2025 14:30', {
      engine: 'auto',
      speechDictionary: [],
      normalizeSpeech: true,
    });
    let nativeSpeak = null;
    for (let i = 0; i < 100 && !nativeSpeak; i += 1) {
      nativeSpeak = sent.find((message) => message?.type === MSG.NATIVE_SPEAK) || null;
      if (!nativeSpeak) await wait(5);
    }
    assert.ok(nativeSpeak, 'native engine must send a NATIVE_SPEAK frame');
    assert.equal(
      nativeSpeak.text,
      'ngày mười tháng mười hai năm hai nghìn không trăm hai mươi lăm mười bốn giờ ba mươi',
    );

    // 4. Native engine with dictionary + toggle off.
    sent.length = 0;
    dispatchSpeak('Hôm nay 14:30', {
      engine: 'auto',
      speechDictionary: dictionary,
      normalizeSpeech: false,
    });
    let secondNativeSpeak = null;
    for (let i = 0; i < 100 && !secondNativeSpeak; i += 1) {
      secondNativeSpeak = sent.find((message) => message?.type === MSG.NATIVE_SPEAK) || null;
      if (!secondNativeSpeak) await wait(5);
    }
    assert.ok(secondNativeSpeak, 'native engine must send a second NATIVE_SPEAK frame');
    assert.equal(secondNativeSpeak.text, 'Hôm ni 14:30');

    // No log of the text / dictionary during preparation.
    assert.doesNotMatch(read('lib/speech-rules.js'), /console\./u);
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.setTimeout = realSetTimeout;
    globalThis.chrome = realChrome;
    globalThis.speechSynthesis = realSpeechSynthesis;
    globalThis.SpeechSynthesisUtterance = realUtterance;
    globalThis.AudioContext = realAudioContext;
  }
});