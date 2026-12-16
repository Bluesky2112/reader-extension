// Tests for TEXT2SPEAK-16: clean page text before speech preparation
// (lib/clean-text.js), its popup toggles + storage persistence, README, and
// the offscreen SPEAK path for both the OS-voice engine and the native host.
//
// - Pure tests for cleanText()/expandVietnameseAbbreviations(): markdown,
//   emoji, URLs/e-mails, abbreviations, preserved punctuation/numbers/newlines,
//   whitespace collapse, length cap, options and idempotence.
// - Static pins for popup.html/popup.js, DEFAULTS, README and privacy.
// - Integration: offscreen.js is imported against a mocked `chrome`/audio/
//   speechSynthesis environment and driven with real SPEAK messages for both
//   `system` and `auto` engines, including toggle combinations.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  DEFAULTS,
  MAX_TEXT_LENGTH,
  MSG,
  TARGET,
} from '../lib/constants.js';
import {
  CLEAN_TEXT_DEFAULTS,
  MAX_CLEAN_INPUT,
  cleanText,
  expandVietnameseAbbreviations,
} from '../lib/clean-text.js';

const read = (relative) => readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8');

// ---------------------------------------------------------------------------
// pure cleaning
// ---------------------------------------------------------------------------

test('clean-text defaults and limits match the documented contract', () => {
  assert.deepEqual(CLEAN_TEXT_DEFAULTS, {
    markdown: true,
    emoji: true,
    removeUrls: true,
    removeEmails: true,
    abbreviations: true,
  });
  assert.equal(MAX_CLEAN_INPUT, MAX_TEXT_LENGTH);
  assert.equal(MAX_CLEAN_INPUT, 20_000);

  // Stored settings carry the two popup toggles, both on by default.
  assert.equal(DEFAULTS.cleanText, true);
  assert.equal(DEFAULTS.cleanAbbreviations, true);
});

test('cleanText: empty/non-string input returns an empty string', () => {
  assert.equal(cleanText(''), '');
  assert.equal(cleanText('   \n\t  '), '');
  assert.equal(cleanText(null), '');
  assert.equal(cleanText(undefined), '');
  assert.equal(cleanText('**a**', null), 'a');
});

test('cleanText: strips markdown headings, quotes, bullets, emphasis, code spans and links/images', () => {
  assert.equal(
    cleanText('# Tiêu đề\n\n> Đoạn trích\n\n- mục một\n- mục hai'),
    'Tiêu đề\nĐoạn trích\nmục một\nmục hai',
  );
  assert.equal(
    cleanText('Đậm **bold** nghiêng *italic* gạch chân _underline_ mạnh __strong__ snake_case'),
    'Đậm bold nghiêng italic gạch chân underline mạnh strong snake_case',
  );
  assert.equal(
    cleanText('Ảnh ![mô tả](anh.png) và [nhãn link](https://a.com/x) xong'),
    'Ảnh và nhãn link xong',
  );
  assert.equal(
    cleanText('Code:\n```js\nconst a = 1;\n```\nSau `inline code` nhé'),
    'Code:\nSau inline code nhé',
  );
  // An unclosed fence fails safe: everything after it is treated as code.
  assert.equal(cleanText('Trước\n```\nẩn hết'), 'Trước');

  // markdown: false keeps the markers untouched.
  assert.equal(cleanText('**bold** và _nghiêng_', { markdown: false }), '**bold** và _nghiêng_');
});

test('cleanText: removes emoji/decorative pictographs unless emoji is false', () => {
  assert.equal(cleanText('vui 😀 lắm'), 'vui lắm');
  assert.equal(cleanText('**Hôm nay** https://x.com VD 14:30 😀'), 'Hôm nay ví dụ 14:30');
  assert.equal(cleanText('vui 😀 lắm', { emoji: false }), 'vui 😀 lắm');
});

test('cleanText: removes bare URLs and e-mail, keeps trailing punctuation and has keep options', () => {
  assert.equal(cleanText('Mở https://example.com/a?b=1, rồi xem www.test.vn.'), 'Mở, rồi xem.');
  assert.equal(cleanText('Mail a@b.com nhé.'), 'Mail nhé.');

  // Opt-out: URL/e-mail survive verbatim (not mangled by markdown/abbrev).
  assert.equal(cleanText('Xem https://a.com/x?q=1, nhé', { removeUrls: false }), 'Xem https://a.com/x?q=1, nhé');
  assert.equal(cleanText('Xem https://x.com/VD nhé', { removeUrls: false }), 'Xem https://x.com/VD nhé');
  assert.equal(cleanText('Gửi a.b@c.com nhé', { removeEmails: false }), 'Gửi a.b@c.com nhé');
});

test('cleanText: expands the conservative Vietnamese abbreviation list, word-bounded', () => {
  assert.equal(
    cleanText(
      'TP.HCM TP HCM TPHCM TP.HN TP VN VD v.v. UBND NXB PGS.TS PGS GS TS ThS BS ĐH CĐ',
    ),
    'thành phố Hồ Chí Minh thành phố Hồ Chí Minh thành phố Hồ Chí Minh ' +
      'thành phố Hà Nội thành phố Việt Nam ví dụ vân vân ' +
      'ủy ban nhân dân nhà xuất bản phó giáo sư tiến sĩ phó giáo sư giáo sư ' +
      'tiến sĩ thạc sĩ bác sĩ đại học cao đẳng',
  );

  // Ordinary words and lowercase tokens are never rewritten.
  assert.equal(cleanText('video ví dụ và tp VDS'), 'video ví dụ và tp VDS');

  // abbreviations: false keeps the abbreviations while markdown/URL still clean.
  assert.equal(cleanText('**bold** https://x.com VD', { abbreviations: false }), 'bold VD');

  // Exported helper directly.
  assert.equal(expandVietnameseAbbreviations('TP.HCM và VD'), 'thành phố Hồ Chí Minh và ví dụ');
  assert.equal(expandVietnameseAbbreviations(''), '');
});

test('cleanText: preserves punctuation, decimals, percent, numbers and newlines', () => {
  assert.equal(cleanText('Giá 6,5% và 3.14 và 2023 ổng nghỉ.'), 'Giá 6,5% và 3.14 và 2023 ổng nghỉ.');
  assert.equal(cleanText('6,5 triệu đô.'), '6,5 triệu đô.');
  assert.equal(cleanText('2023 ổng nghỉ.'), '2023 ổng nghỉ.');
  assert.equal(cleanText('Hỏi? Đáp! Ừ…'), 'Hỏi? Đáp! Ừ…');
  assert.equal(cleanText('Dòng một.\nDòng hai.'), 'Dòng một.\nDòng hai.');
  assert.equal(cleanText('a\r\nb'), 'a\nb');
});

test('cleanText: collapses horizontal whitespace and excess blank lines', () => {
  assert.equal(cleanText('a\n\n\nb   c\t\td'), 'a\nb c d');
  assert.equal(cleanText('  **Hôm nay**   https://x.com   VD  '), 'Hôm nay ví dụ');
});

test('cleanText: caps oversized input/output at MAX_TEXT_LENGTH', () => {
  const long = 'x'.repeat(30_000);
  assert.equal(cleanText(long).length, MAX_CLEAN_INPUT);
  assert.ok(cleanText('10/2025 '.repeat(4000)).length <= MAX_CLEAN_INPUT);
  assert.ok(cleanText('10/2025 '.repeat(4000)).length <= MAX_TEXT_LENGTH);
});

test('cleanText: idempotent across a representative table of inputs and options', () => {
  const cases = [
    ['**Hôm nay** https://x.com VD 14:30 😀', undefined],
    ['# Tiêu đề\n\n> Đoạn trích\n\n- mục một\n- mục hai', undefined],
    ['Code:\n```js\nconst a = 1;\n```\nSau `inline code` nhé', undefined],
    ['TP.HCM TP.HN VN VD v.v. UBND NXB PGS.TS', undefined],
    ['6,5 triệu đô. 2023 ổng nghỉ. 3.14%', undefined],
    ['Xem https://a.com/x?q=1, nhé', { removeUrls: false }],
    ['Gửi a.b@c.com nhé', { removeEmails: false }],
    ['**bold** https://x.com VD', { abbreviations: false }],
    [
      '**Hôm nay** https://x.com VD 14:30 😀',
      { markdown: false, emoji: false, removeUrls: false, removeEmails: false, abbreviations: true },
    ],
    [
      '**Hôm nay** https://x.com VD 14:30 😀',
      { markdown: false, emoji: false, removeUrls: false, removeEmails: false, abbreviations: false },
    ],
  ];

  for (const [input, options] of cases) {
    const once = cleanText(input, options);
    const twice = cleanText(once, options);
    assert.equal(twice, once, `not idempotent for ${JSON.stringify(input)} ${JSON.stringify(options)}`);
  }
});

// ---------------------------------------------------------------------------
// popup / docs / privacy static pins
// ---------------------------------------------------------------------------

test('popup.html/popup.js expose cleanText + cleanAbbreviations toggles and persist them', () => {
  const html = read('popup.html');
  for (const id of [
    'cleanTextToggle',
    'cleanTextLabel',
    'cleanTextHint',
    'cleanAbbreviationsToggle',
    'cleanAbbreviationsLabel',
    'cleanAbbreviationsHint',
  ]) {
    assert.match(html, new RegExp(`id=["']${id}["']`, 'u'), `popup.html must have #${id}`);
  }
  assert.match(
    html,
    /id=["']cleanTextToggle["'][^>]*type=["']checkbox["']|type=["']checkbox["'][^>]*id=["']cleanTextToggle["']/u,
  );
  assert.match(
    html,
    /id=["']cleanAbbreviationsToggle["'][^>]*type=["']checkbox["']|type=["']checkbox["'][^>]*id=["']cleanAbbreviationsToggle["']/u,
  );
  assert.match(
    html,
    /id=["']cleanTextLabel["'][^>]*>Làm sạch văn bản trước khi đọc</u,
    'cleanText toggle label must be the documented Vietnamese label',
  );
  assert.match(
    html,
    /id=["']cleanAbbreviationsLabel["'][^>]*>Mở rộng viết tắt tiếng Việt</u,
    'cleanAbbreviations toggle label must be the documented Vietnamese label',
  );

  const js = read('popup.js');
  assert.match(js, /chrome\.storage\.sync\.get\(\s*DEFAULTS\s*\)/u, 'popup loads the new toggles via DEFAULTS');
  assert.match(js, /chrome\.storage\.sync\.set\(\s*\{\s*cleanText\s*:/u, 'toggle persists cleanText');
  assert.match(js, /chrome\.storage\.sync\.set\(\s*\{\s*cleanAbbreviations\s*:/u, 'toggle persists cleanAbbreviations');
  assert.match(js, /changes\.cleanText/u, 'popup syncs cleanText changes');
  assert.match(js, /changes\.cleanAbbreviations/u, 'popup syncs cleanAbbreviations changes');
  assert.match(js, /cleanTextToggle\.checked\s*=\s*settings\.cleanText\s*!==\s*false/u);
  assert.match(js, /cleanAbbreviationsToggle\.checked\s*=\s*settings\.cleanAbbreviations\s*!==\s*false/u);
});

test('README documents text cleaning, its order/options and preserved data', () => {
  const readme = read('README.md');
  assert.match(readme, /## Làm sạch văn bản trước khi đọc \(TEXT2SPEAK-16\)/u);
  assert.match(readme, /cleanText\(\)/u);
  assert.match(readme, /prepareSpeechText\(\)/u);
  assert.match(readme, /cleanText/u);
  assert.match(readme, /cleanAbbreviations/u);
  assert.match(readme, /removeUrls:\s*false/u);
  assert.match(readme, /removeEmails:\s*false/u);
  assert.match(readme, /TP\.HCM/u);
  assert.match(readme, /VD/u);
  assert.match(readme, /6,5/u);
  assert.match(readme, /3\.14/u);
  assert.match(readme, /2023/u);
  assert.match(readme, /chrome\.storage\.sync/u);
  assert.match(readme, /idempotent/u);
});

test('privacy: clean-text is pure; offscreen cleans before prepareSpeechText before both engines', () => {
  const clean = read('lib/clean-text.js');
  assert.doesNotMatch(clean, /console\.(?:log|info|warn|error|debug)\s*\(/u, 'clean-text must not log');
  assert.doesNotMatch(clean, /fetch\s*\(|XMLHttpRequest|WebSocket/u, 'clean-text must not touch the network');
  assert.doesNotMatch(clean, /\b(?:document|window|chrome)\s*\./u, 'clean-text must stay pure (no DOM/extension APIs)');

  const offscreen = read('offscreen.js');
  assert.match(
    offscreen,
    /import\s*\{[^}]*\bcleanText\b[^}]*\}\s*from\s*['"]\.\/lib\/clean-text\.js['"]/u,
    'offscreen.js must import cleanText',
  );

  const speak = offscreen.slice(
    offscreen.indexOf('async function handleSpeak'),
    offscreen.indexOf('// Voices / warm / status'),
  );
  assert.ok(speak.length > 0);
  assert.match(speak, /cleanText\s*\(/u, 'handleSpeak must call cleanText');
  assert.match(speak, /prepareSpeechText\s*\(/u, 'handleSpeak must call prepareSpeechText');
  assert.match(speak, /settings\.cleanText\s*!==\s*false/u);
  assert.match(speak, /settings\.cleanAbbreviations\s*!==\s*false/u);
  assert.match(speak, /markdown:\s*cleaningOn/u);
  assert.match(speak, /emoji:\s*cleaningOn/u);
  assert.match(speak, /removeUrls:\s*cleaningOn/u);
  assert.match(speak, /removeEmails:\s*cleaningOn/u);
  assert.match(speak, /abbreviations:\s*abbreviationsOn/u);
  assert.ok(
    speak.indexOf('cleanText') < speak.indexOf('prepareSpeechText'),
    'cleaning must run before dictionary/normalisation',
  );
  assert.ok(
    speak.indexOf('prepareSpeechText') < speak.indexOf('const base ='),
    'text must be prepared before base (used by startSystem and native speak)',
  );
  assert.doesNotMatch(speak, /console\.(?:log|info|warn|error|debug)\s*\(/u, 'handleSpeak must not log text/settings');
});

// ---------------------------------------------------------------------------
// integration: offscreen.js SPEAK path for system + native engines
// ---------------------------------------------------------------------------

test('offscreen SPEAK integration: cleanText runs before dictionary/normalisation on both engines', async () => {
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

    await import(`../offscreen.js?integration=clean-text-${Date.now()}`);
    assert.equal(typeof listener, 'function', 'offscreen.js must register its runtime listener');

    const cleanFlags = (settings) => ({ cleanText: true, cleanAbbreviations: true, ...settings });
    const dispatchSpeak = (text, settings) => {
      listener(
        { target: TARGET.OFFSCREEN, type: MSG.SPEAK, text, tabId: 1, settings: { ...DEFAULTS, ...cleanFlags(settings) } },
        {},
        () => {},
      );
    };

    const waitFor = async (predicate, label) => {
      for (let i = 0; i < 200 && !predicate(); i += 1) await wait(5);
      assert.ok(predicate(), label);
    };

    const speakSystem = async (text, settings) => {
      const before = spoken.length;
      dispatchSpeak(text, { engine: 'system', ...settings });
      await waitFor(() => spoken.length > before, 'system engine must speak an utterance');
      return spoken[spoken.length - 1].text;
    };

    const nativeFrames = () => sent.filter((message) => message?.type === MSG.NATIVE_SPEAK);
    const speakNative = async (text, settings) => {
      const before = nativeFrames().length;
      dispatchSpeak(text, { engine: 'auto', ...settings });
      await waitFor(() => nativeFrames().length > before, 'native engine must send a NATIVE_SPEAK frame');
      return nativeFrames().at(-1).text;
    };

    const marked = '**Hôm nay** https://x.com VD 14:30 😀';
    const dictionary = [{ find: 'Hôm nay', replace: 'Hôm ni' }];

    // 1. System engine, defaults: markdown/URL/emoji removed, VD expanded and
    //    the dictionary applies to the cleaned text (Hôm nay -> Hôm ni).
    assert.equal(
      await speakSystem(marked, {
        speechDictionary: dictionary,
        normalizeSpeech: true,
      }),
      'Hôm ni ví dụ mười bốn giờ ba mươi',
    );

    // 2. System engine, cleanText:false + normalizeSpeech:false, abbreviations
    //    still on: markdown/URL/emoji stay, VD still expands.
    assert.equal(
      await speakSystem(marked, {
        speechDictionary: [],
        normalizeSpeech: false,
        cleanText: false,
        cleanAbbreviations: true,
      }),
      '**Hôm nay** https://x.com ví dụ 14:30 😀',
    );

    // 3. System engine, cleanAbbreviations:false: markdown/URL/emoji are
    //    removed while VD is kept.
    assert.equal(
      await speakSystem(marked, {
        speechDictionary: [],
        normalizeSpeech: true,
        cleanAbbreviations: false,
      }),
      'Hôm nay VD mười bốn giờ ba mươi',
    );

    // 4. System engine, both cleaning flags off: raw text (trimmed) passes
    //    through untouched.
    assert.equal(
      await speakSystem(marked, {
        speechDictionary: [],
        normalizeSpeech: false,
        cleanText: false,
        cleanAbbreviations: false,
      }),
      marked,
    );

    // 5. Numbers and punctuation survive cleaning (no normalization). Two
    //    single-sentence inputs so each produces one utterance to inspect.
    assert.equal(
      await speakSystem('6,5 triệu đô.', {
        speechDictionary: [],
        normalizeSpeech: false,
      }),
      '6,5 triệu đô.',
    );
    assert.equal(
      await speakSystem('2023 ổng nghỉ.', {
        speechDictionary: [],
        normalizeSpeech: false,
      }),
      '2023 ổng nghỉ.',
    );

    // 6. Native engine (auto, host ready), defaults: date/decimal normalised
    //    after cleaning, VD expanded.
    assert.equal(
      await speakNative('10/12/2025 VD 6,5 triệu đô.', {
        speechDictionary: [],
        normalizeSpeech: true,
      }),
      'ngày mười tháng mười hai năm hai nghìn không trăm hai mươi lăm ví dụ sáu phẩy năm triệu đô.',
    );

    // 7. Native engine, cleanText:false + normalizeSpeech:false: abbreviations
    //    still expand while markdown/URL/emoji are kept.
    assert.equal(
      await speakNative(marked, {
        speechDictionary: [],
        normalizeSpeech: false,
        cleanText: false,
        cleanAbbreviations: true,
      }),
      '**Hôm nay** https://x.com ví dụ 14:30 😀',
    );

    // 8. Native engine, cleanAbbreviations:false: markdown/URL/emoji removed
    //    but VD stays, then built-in normalisation still applies.
    assert.equal(
      await speakNative('**Hôm nay** VD 14:30', {
        speechDictionary: [],
        normalizeSpeech: true,
        cleanAbbreviations: false,
      }),
      'Hôm nay VD mười bốn giờ ba mươi',
    );

    // 9. Native engine, both cleaning flags off: raw text passes through.
    assert.equal(
      await speakNative(marked, {
        speechDictionary: [],
        normalizeSpeech: false,
        cleanText: false,
        cleanAbbreviations: false,
      }),
      marked,
    );
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.setTimeout = realSetTimeout;
    globalThis.chrome = realChrome;
    globalThis.speechSynthesis = realSpeechSynthesis;
    globalThis.SpeechSynthesisUtterance = realUtterance;
    globalThis.AudioContext = realAudioContext;
  }
});
