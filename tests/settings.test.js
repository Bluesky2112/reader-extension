// Tests for TEXT2SPEAK-20: shared settings contract (lib/settings.js).
//
// Pure Node tests (no DOM, no chrome.*): defaults/reset, versioned export,
// strict import validation (whitelisted keys, types/ranges, dictionary rules,
// size cap), tolerant storage normalisation and legacy migration.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULTS,
  DEFAULT_VOICE_ID,
  ENGINES,
  PAUSE_DEFAULTS,
  PAUSE_LIMITS,
} from '../lib/constants.js';
import {
  SETTINGS_EXPORT_FILENAME,
  SETTINGS_KEYS,
  SETTINGS_LIMITS,
  SETTINGS_SCHEMA,
  SETTINGS_SCHEMA_VERSION,
  SETTINGS_VERSION,
  buildSettingsExport,
  exportSettings,
  importSettings,
  migrateStoredSettings,
  parseSettingsImport,
  resetSettings,
  serializeSettingsExport,
  settingsDefaults,
  settingsFromStorage,
  validateSettingValue,
  validateSettings,
} from '../lib/settings.js';

const schemaPayload = (settings = {}) => ({
  schema: SETTINGS_SCHEMA,
  version: SETTINGS_SCHEMA_VERSION,
  settings,
});

const BOOLEAN_KEYS = [
  'isEnabled',
  'preload',
  'normalizeSpeech',
  'cleanText',
  'cleanAbbreviations',
  'smoothComma',
];

function expectRejected(input, pattern, label = '') {
  const result = parseSettingsImport(input);
  assert.equal(result.ok, false, `expected rejection${label ? ` (${label})` : ''}`);
  assert.equal(typeof result.error, 'string', 'rejected import must carry an error string');
  assert.ok(result.error.length > 0, 'rejected import must carry a clear error message');
  if (pattern) assert.match(result.error, pattern);
  assert.equal('settings' in result, false, 'rejected input must never return settings');
  assert.equal('payload' in result, false, 'rejected input must never return a payload');
  return result;
}

// ---------------------------------------------------------------------------
// defaults / reset
// ---------------------------------------------------------------------------

test('settings: defaults cover DEFAULTS + PAUSE_DEFAULTS and reset returns fresh copies', () => {
  const expectedKeys = [...Object.keys(DEFAULTS), ...Object.keys(PAUSE_DEFAULTS)];

  assert.equal(SETTINGS_SCHEMA, 'read-aloud-lite/settings');
  assert.equal(SETTINGS_SCHEMA_VERSION, 1);
  assert.equal(SETTINGS_VERSION, SETTINGS_SCHEMA_VERSION);
  assert.equal(SETTINGS_EXPORT_FILENAME, 'read-aloud-lite-settings.json');
  assert.equal(SETTINGS_LIMITS.voiceIdMaxLength, 120);
  assert.equal(SETTINGS_LIMITS.systemVoiceNameMaxLength, 200);
  assert.equal(SETTINGS_LIMITS.maxImportBytes, 64 * 1024);
  assert.equal(SETTINGS_LIMITS.rateMin, 0.5);
  assert.equal(SETTINGS_LIMITS.rateMax, 2);

  assert.deepEqual([...SETTINGS_KEYS], expectedKeys, 'SETTINGS_KEYS must be the documented union');
  assert.ok(Object.isFrozen(SETTINGS_KEYS), 'SETTINGS_KEYS must not be mutable');

  const defaults = settingsDefaults();
  assert.deepEqual(Object.keys(defaults), expectedKeys, 'defaults must contain the complete key set');
  assert.deepEqual(defaults, {
    ...DEFAULTS,
    ...PAUSE_DEFAULTS,
    speechDictionary: [],
  });
  assert.deepEqual(resetSettings(), defaults);

  // Mutating one copy must never leak into another (including the dictionary array).
  const first = settingsDefaults();
  first.isEnabled = !DEFAULTS.isEnabled;
  first.rate = 1.75;
  first.speechDictionary.push({
    find: 'A',
    replace: 'B',
    mode: 'literal',
    wholeWord: true,
    caseSensitive: false,
  });

  const second = settingsDefaults();
  assert.equal(second.isEnabled, DEFAULTS.isEnabled);
  assert.equal(second.rate, DEFAULTS.rate);
  assert.deepEqual(second.speechDictionary, []);
  assert.notEqual(first.speechDictionary, second.speechDictionary);
  assert.notEqual(first, second);

  const reset = resetSettings();
  assert.notEqual(reset, second);
  assert.notEqual(reset.speechDictionary, second.speechDictionary);
  assert.deepEqual(reset, second);
  reset.speechDictionary.push({ find: 'X', replace: 'Y' });
  assert.deepEqual(settingsDefaults().speechDictionary, []);
});

// ---------------------------------------------------------------------------
// versioned export / round-trip
// ---------------------------------------------------------------------------

test('versioned export: schema/version fields, all keys present as valid JSON', () => {
  const payload = buildSettingsExport();
  assert.deepEqual(Object.keys(payload), ['schema', 'version', 'settings']);
  assert.equal(payload.schema, SETTINGS_SCHEMA);
  assert.equal(payload.version, SETTINGS_SCHEMA_VERSION);
  assert.deepEqual(Object.keys(payload.settings), [...SETTINGS_KEYS]);
  assert.deepEqual(payload.settings, settingsDefaults());
  assert.deepEqual(exportSettings(), payload, 'exportSettings is an alias of buildSettingsExport');

  const custom = {
    isEnabled: false,
    engine: 'system',
    rate: 1.5,
    systemVoiceName: '  Linh  ',
    speechDictionary: [{ find: 'OpenAI', replace: 'ô pần ai' }],
  };
  const built = buildSettingsExport(custom);
  assert.equal(built.schema, SETTINGS_SCHEMA);
  assert.equal(built.version, SETTINGS_SCHEMA_VERSION);
  assert.equal(built.settings.isEnabled, false);
  assert.equal(built.settings.engine, 'system');
  assert.equal(built.settings.rate, 1.5);
  assert.equal(built.settings.systemVoiceName, 'Linh');
  assert.deepEqual(built.settings.speechDictionary, [
    { find: 'OpenAI', replace: 'ô pần ai', mode: 'literal', wholeWord: true, caseSensitive: false },
  ]);
  for (const key of SETTINGS_KEYS) {
    assert.ok(key in built.settings, `export must include ${key}`);
  }

  const text = serializeSettingsExport(custom);
  const parsed = JSON.parse(text);
  assert.deepEqual(parsed, built, 'serializeSettingsExport must produce the JSON of buildSettingsExport');
  assert.ok(text.includes('\n'), 'the exported JSON is pretty-printed for textarea/file use');
});

test('round-trip: serializeSettingsExport -> parseSettingsImport returns identical settings', () => {
  const custom = {
    isEnabled: false,
    engine: 'native',
    voiceId: 'Giọng khác',
    rate: 1.8,
    systemVoiceName: 'Microsoft Linh',
    preload: false,
    normalizeSpeech: false,
    cleanText: false,
    cleanAbbreviations: false,
    speechDictionary: [
      { find: 'TP.HCM', replace: 'thành phố Hồ Chí Minh' },
      { find: '\\bAI\\b', replace: 'ây ai', mode: 'regex', caseSensitive: true },
    ],
    commaPauseMs: 220,
    sentencePauseMs: 500,
    newlinePauseMs: 700,
    smoothComma: true,
  };
  const expected = settingsFromStorage(custom);
  const text = serializeSettingsExport(custom);

  const fromText = parseSettingsImport(text);
  assert.equal(fromText.ok, true);
  assert.equal('error' in fromText, false);
  assert.deepEqual(fromText.settings, expected);
  assert.deepEqual(fromText.payload, {
    schema: SETTINGS_SCHEMA,
    version: SETTINGS_SCHEMA_VERSION,
    settings: expected,
  });
  assert.deepEqual(importSettings(text), fromText, 'importSettings is an alias of parseSettingsImport');

  const fromObject = parseSettingsImport(JSON.parse(text));
  assert.equal(fromObject.ok, true);
  assert.deepEqual(fromObject.settings, expected);

  const fromPayload = parseSettingsImport(buildSettingsExport(custom));
  assert.equal(fromPayload.ok, true);
  assert.deepEqual(fromPayload.settings, expected);
});

test('merge defaults: a partial settings object in a valid payload fills missing keys from defaults', () => {
  const result = parseSettingsImport(schemaPayload({ rate: 1.5, isEnabled: false }));
  assert.equal(result.ok, true);
  const defaults = settingsDefaults();

  assert.deepEqual(Object.keys(result.settings), [...SETTINGS_KEYS]);
  assert.equal(result.settings.rate, 1.5);
  assert.equal(result.settings.isEnabled, false);
  for (const key of SETTINGS_KEYS) {
    if (key === 'rate' || key === 'isEnabled') continue;
    assert.deepEqual(result.settings[key], defaults[key], `${key} must fall back to its default`);
  }

  assert.deepEqual(parseSettingsImport(schemaPayload({})).settings, defaults);
});

// ---------------------------------------------------------------------------
// strict rejection
// ---------------------------------------------------------------------------

test('import rejects bad top-level payloads with ok:false, a clear error and no settings', () => {
  expectRejected('', /trống/u, 'empty string');
  expectRejected('   \n\t ', /trống/u, 'whitespace string');
  expectRejected('{not json', /JSON hợp lệ/u, 'invalid JSON');
  expectRejected('[]', /object JSON/u, 'array JSON');
  expectRejected('null', /object JSON/u, 'null JSON');
  expectRejected('42', /object JSON/u, 'number JSON');
  expectRejected('"a string"', /object JSON/u, 'string JSON');
  expectRejected([], /object JSON/u, 'array object');
  expectRejected(null, /object JSON/u, 'null object');
  expectRejected(42, /object JSON/u, 'number object');

  expectRejected({ ...schemaPayload({}), extra: true }, /Khóa lạ ở cấp ngoài cùng.*extra/u, 'unknown top key');
  expectRejected({ schema: SETTINGS_SCHEMA, version: SETTINGS_SCHEMA_VERSION }, /Thiếu trường 'settings'/u, 'missing settings');
  expectRejected({ ...schemaPayload({}), schema: 'other/schema' }, /Schema cấu hình/u, 'wrong schema');
  expectRejected({ version: SETTINGS_SCHEMA_VERSION, settings: {} }, /Schema cấu hình/u, 'missing schema');
  expectRejected({ ...schemaPayload({}), version: 2 }, /Phiên bản cấu hình/u, 'wrong version number');
  expectRejected({ ...schemaPayload({}), version: '1' }, /Phiên bản cấu hình/u, 'string version');
  expectRejected({ schema: SETTINGS_SCHEMA, settings: {} }, /Phiên bản cấu hình/u, 'missing version');
});

test('import rejects unknown settings keys', () => {
  const unknown = expectRejected(
    schemaPayload({ unknownKey: true }),
    /Khóa cấu hình không hợp lệ: unknownKey/u,
  );
  assert.match(unknown.error, /Chỉ chấp nhận các khóa đã biết/u);

  const piper = expectRejected(schemaPayload({ piperVoice: 'x' }), /piperVoice/u);
  assert.match(piper.error, /Khóa cấu hình không hợp lệ/u);
});

test('import rejects non-boolean values for every boolean setting', () => {
  for (const key of BOOLEAN_KEYS) {
    for (const bad of ['true', 1, 0, null, [], {}]) {
      const result = expectRejected(
        schemaPayload({ [key]: bad }),
        /phải là boolean/u,
        `${key}=${JSON.stringify(bad)}`,
      );
      assert.match(result.error, new RegExp(`^${key}:`, 'u'));
    }
    // The real boolean is accepted on either side.
    for (const good of [true, false]) {
      const parsed = parseSettingsImport(schemaPayload({ [key]: good }));
      assert.equal(parsed.ok, true, `${key}=${good} must be accepted`);
      assert.equal(parsed.settings[key], good);
    }
  }
});

test('import rejects invalid engine, voiceId, systemVoiceName and rate values', () => {
  for (const engine of ['piper', 'neural', 'AUTO', '', 1, null, true]) {
    const result = expectRejected(
      schemaPayload({ engine }),
      /phải là một trong auto, native, system/u,
      `engine=${JSON.stringify(engine)}`,
    );
    assert.match(result.error, /^engine:/u);
  }
  for (const engine of ENGINES) {
    assert.equal(parseSettingsImport(schemaPayload({ engine })).settings.engine, engine);
  }

  for (const bad of [1, null, true, {}, []]) {
    assert.match(expectRejected(schemaPayload({ voiceId: bad }), /phải là chuỗi/u).error, /^voiceId:/u);
  }
  for (const blank of ['', '   ', '\n\t']) {
    assert.match(expectRejected(schemaPayload({ voiceId: blank }), /không được để trống/u).error, /^voiceId:/u);
  }
  expectRejected(schemaPayload({ voiceId: 'a'.repeat(121) }), /quá dài \(121\/120 ký tự\)/u, 'voiceId too long');
  assert.equal(
    parseSettingsImport(schemaPayload({ voiceId: 'a'.repeat(120) })).settings.voiceId,
    'a'.repeat(120),
    '120 characters is the inclusive voiceId maximum',
  );
  assert.equal(parseSettingsImport(schemaPayload({ voiceId: '  Voice A  ' })).settings.voiceId, 'Voice A');

  for (const bad of [1, null, true, {}, []]) {
    assert.match(
      expectRejected(schemaPayload({ systemVoiceName: bad }), /phải là chuỗi/u).error,
      /^systemVoiceName:/u,
    );
  }
  expectRejected(
    schemaPayload({ systemVoiceName: 'a'.repeat(201) }),
    /quá dài \(201\/200 ký tự\)/u,
    'systemVoiceName too long',
  );
  assert.equal(parseSettingsImport(schemaPayload({ systemVoiceName: '' })).settings.systemVoiceName, '');
  assert.equal(
    parseSettingsImport(schemaPayload({ systemVoiceName: 'a'.repeat(200) })).settings.systemVoiceName,
    'a'.repeat(200),
    '200 characters is the inclusive systemVoiceName maximum',
  );
  assert.equal(
    parseSettingsImport(schemaPayload({ systemVoiceName: '  Linh  ' })).settings.systemVoiceName,
    'Linh',
  );

  for (const bad of ['1.5', null, true, {}, [], NaN, Infinity, -Infinity]) {
    assert.match(expectRejected(schemaPayload({ rate: bad }), /phải là số hữu hạn/u).error, /^rate:/u);
  }
  for (const bad of [0.49, 2.01, -1, 100]) {
    assert.match(
      expectRejected(schemaPayload({ rate: bad }), /phải nằm trong khoảng 0\.5\.\.2/u).error,
      /^rate:/u,
    );
  }
  for (const good of [0.5, 1, 1.25, 2]) {
    assert.equal(parseSettingsImport(schemaPayload({ rate: good })).settings.rate, good);
  }
});

test('import rejects invalid pause values per PAUSE_LIMITS', () => {
  for (const [key, limits] of Object.entries(PAUSE_LIMITS)) {
    for (const bad of ['150', null, true, {}, NaN, Infinity, -Infinity]) {
      assert.match(
        expectRejected(schemaPayload({ [key]: bad }), /phải là số hữu hạn/u, `${key}=${String(bad)}`).error,
        new RegExp(`^${key}:`, 'u'),
      );
    }
    const fractional = (limits.min + limits.max) / 2 + 0.25;
    assert.match(
      expectRejected(schemaPayload({ [key]: fractional }), /phải là số nguyên mili giây/u).error,
      new RegExp(`^${key}:`, 'u'),
    );
    const rangeRe = new RegExp(`phải nằm trong khoảng ${limits.min}\\.\\.${limits.max} ms`, 'u');
    expectRejected(schemaPayload({ [key]: limits.min - 1 }), rangeRe, `${key} below min`);
    expectRejected(schemaPayload({ [key]: limits.max + 1 }), rangeRe, `${key} above max`);

    assert.equal(parseSettingsImport(schemaPayload({ [key]: limits.min })).settings[key], limits.min);
    assert.equal(parseSettingsImport(schemaPayload({ [key]: limits.max })).settings[key], limits.max);
  }
});

test('import rejects invalid speechDictionary shapes and rules', () => {
  for (const bad of [{}, '[]', 5, null, true]) {
    expectRejected(schemaPayload({ speechDictionary: bad }), /phải là mảng JSON/u, `dictionary=${JSON.stringify(bad)}`);
  }

  for (const bad of [null, 'rule', [], 5]) {
    expectRejected(
      schemaPayload({ speechDictionary: [bad] }),
      /rule 1: mỗi rule phải là object JSON/u,
      `rule=${JSON.stringify(bad)}`,
    );
  }
  expectRejected(
    schemaPayload({ speechDictionary: [{ find: 'A' }, null] }),
    /rule 2: mỗi rule phải là object JSON/u,
    'second rule invalid',
  );
  expectRejected(
    schemaPayload({ speechDictionary: [{ find: 'A', extra: 1 }] }),
    /rule 1: khóa lạ 'extra'/u,
    'unknown rule key',
  );
  for (const rule of [{ find: 1 }, { find: null }, { replace: 'x' }]) {
    expectRejected(schemaPayload({ speechDictionary: [rule] }), /rule 1: 'find' phải là chuỗi/u);
  }
  expectRejected(
    schemaPayload({ speechDictionary: [{ find: '   ' }] }),
    /'find' không được để trống/u,
    'blank find',
  );
  expectRejected(
    schemaPayload({ speechDictionary: [{ find: 'A', replace: 1 }] }),
    /'replace' phải là chuỗi/u,
    'non-string replace',
  );
  for (const mode of ['glob', null, 1]) {
    expectRejected(
      schemaPayload({ speechDictionary: [{ find: 'A', mode }] }),
      /'mode' phải là 'literal' hoặc 'regex'/u,
      `mode=${JSON.stringify(mode)}`,
    );
  }
  expectRejected(
    schemaPayload({ speechDictionary: [{ find: 'A', wholeWord: 'yes' }] }),
    /'wholeWord' phải là boolean/u,
  );
  expectRejected(
    schemaPayload({ speechDictionary: [{ find: 'A', caseSensitive: 1 }] }),
    /'caseSensitive' phải là boolean/u,
  );
  expectRejected(
    schemaPayload({ speechDictionary: [{ find: '(', mode: 'regex' }] }),
    /regex không hợp lệ/u,
    'invalid regex',
  );
  expectRejected(
    schemaPayload({ speechDictionary: [{ find: '(a+)+', mode: 'regex' }] }),
    /lượng từ lồng nhau/u,
    'nested quantifier regex',
  );
  expectRejected(
    schemaPayload({ speechDictionary: [{ find: 'abc', replace: 'abc' }] }),
    /vòng lặp/u,
    'self-looping rule',
  );
});

test('import accepts and normalises valid dictionary rules', () => {
  const result = parseSettingsImport(
    schemaPayload({
      speechDictionary: [
        { find: '  OpenAI  ', replace: '  ô pần ai  ' },
        { find: 'TP.HCM', replace: 'thành phố Hồ Chí Minh', mode: 'literal', wholeWord: false, caseSensitive: true },
        { find: '\\bAI\\b', replace: 'ây ai', mode: 'regex', caseSensitive: true },
      ],
    }),
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.settings.speechDictionary, [
    { find: 'OpenAI', replace: 'ô pần ai', mode: 'literal', wholeWord: true, caseSensitive: false },
    { find: 'TP.HCM', replace: 'thành phố Hồ Chí Minh', mode: 'literal', wholeWord: false, caseSensitive: true },
    { find: '\\bAI\\b', replace: 'ây ai', mode: 'regex', wholeWord: false, caseSensitive: true },
  ]);

  assert.deepEqual(parseSettingsImport(schemaPayload({ speechDictionary: [] })).settings.speechDictionary, []);

  const single = validateSettingValue('speechDictionary', [{ find: 'A', replace: 'B' }]);
  assert.equal(single.ok, true);
  assert.deepEqual(single.value, [
    { find: 'A', replace: 'B', mode: 'literal', wholeWord: true, caseSensitive: false },
  ]);

  const bad = validateSettingValue('bogus', true);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /không thuộc cấu hình được hỗ trợ/u);
});

test('import rejects payloads over the 64 KB size cap', () => {
  const big = JSON.stringify({
    schema: SETTINGS_SCHEMA,
    version: SETTINGS_SCHEMA_VERSION,
    settings: { systemVoiceName: 'a'.repeat(SETTINGS_LIMITS.maxImportBytes) },
  });
  assert.ok(new TextEncoder().encode(big).length > SETTINGS_LIMITS.maxImportBytes);
  const result = expectRejected(big, /Cấu hình quá lớn/u, 'oversize JSON');
  assert.match(result.error, new RegExp(`${SETTINGS_LIMITS.maxImportBytes} byte`, 'u'));
});

test('validateSettings: partial vs complete objects and non-object inputs', () => {
  assert.deepEqual(validateSettings({}), { ok: true, settings: {} });

  const complete = validateSettings(settingsDefaults(), { partial: false });
  assert.equal(complete.ok, true);
  assert.deepEqual(complete.settings, settingsDefaults());

  const missing = validateSettings({ isEnabled: true }, { partial: false });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /Thiếu khóa cấu hình/u);
  assert.equal('settings' in missing, false);

  for (const bad of [null, undefined, [], 'x', 42]) {
    const result = validateSettings(bad);
    assert.equal(result.ok, false);
    assert.match(result.error, /object JSON/u);
  }
  assert.equal(validateSettings({ unknown: true }).ok, false);
});

// ---------------------------------------------------------------------------
// tolerant storage reads + legacy migration
// ---------------------------------------------------------------------------

test('settingsFromStorage: tolerant defaults for null/array/string/empty/garbage', () => {
  const defaults = settingsDefaults();
  const garbage = [undefined, null, 0, 42, 'string', '', true, false, [], ['rate'], () => {}];
  for (const input of garbage) {
    assert.deepEqual(
      settingsFromStorage(input),
      defaults,
      `settingsFromStorage(${String(input)}) must fall back to defaults`,
    );
  }
  assert.deepEqual(settingsFromStorage(), defaults);
});

test('settingsFromStorage: legacy engine/voice ids migrate and invalid values fall back', () => {
  assert.equal(settingsFromStorage({ engine: 'neural' }).engine, 'native');
  for (const engine of ['native', 'system', 'auto']) {
    assert.equal(settingsFromStorage({ engine }).engine, engine);
  }
  for (const bad of ['piper', 'AUTO', '', 1, null, {}, []]) {
    assert.equal(settingsFromStorage({ engine: bad }).engine, DEFAULTS.engine, `engine=${JSON.stringify(bad)}`);
  }

  for (const legacy of ['vi_VN-vais1000-medium', 'vi_VN-vais1000', 'piper', '  piper  ']) {
    assert.equal(
      settingsFromStorage({ voiceId: legacy }).voiceId,
      DEFAULT_VOICE_ID,
      `legacy Piper voice "${legacy}" must migrate to the VieNeu default`,
    );
  }
  for (const blank of ['', '   ', 42, null, true, {}, []]) {
    assert.equal(settingsFromStorage({ voiceId: blank }).voiceId, DEFAULT_VOICE_ID);
  }
  assert.equal(settingsFromStorage({ voiceId: '  Giọng mới  ' }).voiceId, 'Giọng mới');
  assert.equal(
    settingsFromStorage({ voiceId: 'a'.repeat(200) }).voiceId,
    'a'.repeat(SETTINGS_LIMITS.voiceIdMaxLength),
    'stored voiceId is truncated to the documented limit',
  );

  assert.equal(settingsFromStorage({ systemVoiceName: '  Linh  ' }).systemVoiceName, 'Linh');
  assert.equal(settingsFromStorage({ systemVoiceName: 123 }).systemVoiceName, '');
  assert.equal(
    settingsFromStorage({ systemVoiceName: 'a'.repeat(250) }).systemVoiceName.length,
    SETTINGS_LIMITS.systemVoiceNameMaxLength,
  );
});

test('settingsFromStorage: rate and pauses are string-clamped, range-clamped and rounded', () => {
  assert.equal(settingsFromStorage({ rate: '1.5' }).rate, 1.5);
  assert.equal(settingsFromStorage({ rate: ' 1.25 ' }).rate, 1.25);
  assert.equal(settingsFromStorage({ rate: '0.1' }).rate, 0.5);
  assert.equal(settingsFromStorage({ rate: '5' }).rate, 2);
  assert.equal(settingsFromStorage({ rate: 0.49 }).rate, 0.5);
  assert.equal(settingsFromStorage({ rate: 2.01 }).rate, 2);
  assert.equal(settingsFromStorage({ rate: 1.5 }).rate, 1.5);
  for (const bad of ['abc', '', '   ', NaN, Infinity, -Infinity, null, true, {}, []]) {
    assert.equal(settingsFromStorage({ rate: bad }).rate, DEFAULTS.rate, `rate=${String(bad)}`);
  }

  assert.equal(settingsFromStorage({ commaPauseMs: 999 }).commaPauseMs, 400);
  assert.equal(settingsFromStorage({ commaPauseMs: -5 }).commaPauseMs, 0);
  assert.equal(settingsFromStorage({ commaPauseMs: 123.6 }).commaPauseMs, 124);
  assert.equal(settingsFromStorage({ commaPauseMs: '210' }).commaPauseMs, 210);
  assert.equal(settingsFromStorage({ sentencePauseMs: 100 }).sentencePauseMs, 200);
  assert.equal(settingsFromStorage({ sentencePauseMs: 900 }).sentencePauseMs, 800);
  assert.equal(settingsFromStorage({ newlinePauseMs: 100 }).newlinePauseMs, 200);
  assert.equal(settingsFromStorage({ newlinePauseMs: 5000 }).newlinePauseMs, 1000);
  assert.equal(settingsFromStorage({ newlinePauseMs: 333.4 }).newlinePauseMs, 333);

  for (const bad of [null, undefined, '', '  ', true, false, 'abc', NaN, Infinity, {}]) {
    assert.equal(
      settingsFromStorage({ commaPauseMs: bad }).commaPauseMs,
      PAUSE_DEFAULTS.commaPauseMs,
      `commaPauseMs=${String(bad)} must fall back`,
    );
    assert.equal(
      settingsFromStorage({ sentencePauseMs: bad }).sentencePauseMs,
      PAUSE_DEFAULTS.sentencePauseMs,
    );
    assert.equal(
      settingsFromStorage({ newlinePauseMs: bad }).newlinePauseMs,
      PAUSE_DEFAULTS.newlinePauseMs,
    );
  }
});

test('settingsFromStorage: corrupt dictionaries become [], valid ones normalise, flags fall back', () => {
  for (const bad of ['not json', '{}', 5, true, { find: 'A' }, [{ find: '' }], [{ find: 'A', mode: 'glob' }]]) {
    assert.deepEqual(
      settingsFromStorage({ speechDictionary: bad }).speechDictionary,
      [],
      `dictionary=${JSON.stringify(bad)} must become []`,
    );
  }
  assert.deepEqual(settingsFromStorage({ speechDictionary: [{ find: 'OpenAI', replace: 'ô pần ai' }] }).speechDictionary, [
    { find: 'OpenAI', replace: 'ô pần ai', mode: 'literal', wholeWord: true, caseSensitive: false },
  ]);

  // Real booleans are preserved.
  assert.equal(settingsFromStorage({ isEnabled: false }).isEnabled, false);
  assert.equal(settingsFromStorage({ preload: false }).preload, false);
  assert.equal(settingsFromStorage({ normalizeSpeech: false }).normalizeSpeech, false);
  assert.equal(settingsFromStorage({ cleanText: false }).cleanText, false);
  assert.equal(settingsFromStorage({ cleanAbbreviations: false }).cleanAbbreviations, false);
  assert.equal(settingsFromStorage({ smoothComma: true }).smoothComma, true);

  const defaults = settingsDefaults();
  for (const key of BOOLEAN_KEYS) {
    for (const bad of ['true', 1, 0, null, undefined, [], {}]) {
      assert.equal(
        settingsFromStorage({ [key]: bad })[key],
        defaults[key],
        `${key}=${JSON.stringify(bad)} must fall back to ${defaults[key]}`,
      );
    }
  }
});

test('settingsFromStorage: never throws and always returns the complete key set', () => {
  const weird = [
    Object.create(null),
    { rate: {} },
    { speechDictionary: { length: 3 } },
    { voiceId: {} },
    { engine: [] },
    { isEnabled: 'false' },
    { commaPauseMs: null, sentencePauseMs: 'x', newlinePauseMs: {} },
    { speechDictionary: [{ find: 'A', replace: 'B' }], rate: '1.5' },
  ];
  for (const [index, input] of weird.entries()) {
    let output;
    assert.doesNotThrow(() => {
      output = settingsFromStorage(input);
    }, `settingsFromStorage must never throw (case ${index})`);
    assert.deepEqual(Object.keys(output), [...SETTINGS_KEYS]);
  }
});

test('migrateStoredSettings: clean/minimal input yields no patch and adds no missing keys', () => {
  for (const stored of [
    {},
    { isEnabled: false, rate: 1.5 },
    { engine: 'native', voiceId: 'Giọng mới', rate: 1 },
  ]) {
    const result = migrateStoredSettings(stored);
    assert.equal(result.changed, false, `clean input ${JSON.stringify(stored)} must not migrate`);
    assert.deepEqual(result.patch, {});
    assert.deepEqual(result.settings, settingsFromStorage(stored));
  }

  const minimal = migrateStoredSettings({ isEnabled: true });
  assert.equal(minimal.changed, false);
  assert.deepEqual(minimal.patch, {});
  assert.equal('voiceId' in minimal.patch, false, 'missing keys must not be added to the patch');
  assert.equal('engine' in minimal.patch, false);

  const nonObject = migrateStoredSettings(null);
  assert.equal(nonObject.changed, false);
  assert.deepEqual(nonObject.patch, {});
  assert.deepEqual(nonObject.settings, settingsDefaults());
});

test('migrateStoredSettings: legacy engine/voice/rate/pause/dictionary/flags produce a minimal patch', () => {
  const legacyEngine = migrateStoredSettings({ engine: 'neural' });
  assert.equal(legacyEngine.changed, true);
  assert.deepEqual(legacyEngine.patch, { engine: 'native' });
  assert.deepEqual(Object.keys(legacyEngine.patch), ['engine'], 'only the present changed key goes into the patch');
  assert.equal(legacyEngine.settings.engine, 'native');

  for (const legacyVoice of ['vi_VN-vais1000-medium', 'vi_VN-vais1000', 'piper']) {
    const result = migrateStoredSettings({ voiceId: legacyVoice });
    assert.equal(result.changed, true, `${legacyVoice} must migrate`);
    assert.deepEqual(result.patch, { voiceId: DEFAULT_VOICE_ID });
    assert.equal(result.settings.voiceId, DEFAULT_VOICE_ID);
  }

  const invalidEngine = migrateStoredSettings({ engine: 'neural-engine' });
  assert.equal(invalidEngine.changed, true);
  assert.deepEqual(invalidEngine.patch, { engine: DEFAULTS.engine });

  const rateString = migrateStoredSettings({ rate: '1.5' });
  assert.equal(rateString.changed, true);
  assert.deepEqual(rateString.patch, { rate: 1.5 });
  const clampedHigh = migrateStoredSettings({ rate: 5 });
  assert.equal(clampedHigh.changed, true);
  assert.deepEqual(clampedHigh.patch, { rate: 2 });
  const clampedLow = migrateStoredSettings({ rate: 0.1 });
  assert.equal(clampedLow.changed, true);
  assert.deepEqual(clampedLow.patch, { rate: 0.5 });

  const pauses = migrateStoredSettings({
    commaPauseMs: 999,
    sentencePauseMs: 100,
    newlinePauseMs: 500.4,
  });
  assert.equal(pauses.changed, true);
  assert.deepEqual(pauses.patch, { commaPauseMs: 400, sentencePauseMs: 200, newlinePauseMs: 500 });

  const corruptDict = migrateStoredSettings({ speechDictionary: 'garbage' });
  assert.equal(corruptDict.changed, true);
  assert.deepEqual(corruptDict.patch, { speechDictionary: [] });
  assert.deepEqual(corruptDict.settings.speechDictionary, []);

  const flags = migrateStoredSettings({ preload: 'yes', smoothComma: 1, isEnabled: 'no' });
  assert.equal(flags.changed, true);
  assert.deepEqual(flags.patch, { isEnabled: true, preload: true, smoothComma: false });
  assert.deepEqual(Object.keys(flags.patch).sort(), ['isEnabled', 'preload', 'smoothComma']);
});
