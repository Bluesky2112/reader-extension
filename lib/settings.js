// Shared settings contract for the Read Aloud Lite extension (TEXT2SPEAK-20).
//
// One pure ES module owns:
//   - the complete settings shape (DEFAULTS + PAUSE_DEFAULTS) and its keys,
//   - strict validation for imported configuration JSON (whitelisted keys,
//     exact types/ranges/lengths, valid pronunciation dictionary rules),
//   - versioned export/import with defaults merging and a reset helper,
//   - tolerant normalisation + migration of legacy stored settings.
//
// No DOM, no chrome.* calls, no network, no logging: the options page, popup,
// service worker and Node tests all share these functions. Importing anything
// unknown is rejected instead of being silently copied into chrome.storage.sync.

import {
  DEFAULTS,
  DEFAULT_VOICE_ID,
  ENGINES,
  PAUSE_DEFAULTS,
  PAUSE_LIMITS,
  POPUP_FONT_LIMITS,
  POPUP_THEMES,
  clampPause,
  clampPopupFontSize,
  clampRate,
  engineOrDefault,
  popupThemeOrDefault,
} from './constants.js';
import { normalizeSpeechDictionary } from './speech-rules.js';

/** Versioned export schema marker. Bump SETTINGS_SCHEMA_VERSION on breaking changes. */
export const SETTINGS_SCHEMA = 'read-aloud-lite/settings';
export const SETTINGS_SCHEMA_VERSION = 1;
export const SETTINGS_VERSION = SETTINGS_SCHEMA_VERSION;
export const SETTINGS_EXPORT_FILENAME = 'read-aloud-lite-settings.json';

export const SETTINGS_LIMITS = Object.freeze({
  voiceIdMaxLength: 120,
  systemVoiceNameMaxLength: 200,
  maxImportBytes: 64 * 1024,
  rateMin: 0.5,
  rateMax: 2,
});

// Voice ids that only ever existed in the removed Piper engine. A stored
// preference from an older install is migrated to the VieNeu default.
const LEGACY_VOICE_IDS = new Set(['vi_VN-vais1000-medium', 'vi_VN-vais1000', 'piper']);

const RULE_KEYS = new Set(['find', 'replace', 'mode', 'wholeWord', 'caseSensitive']);
const BOOLEAN_KEYS = new Set([
  'isEnabled',
  'preload',
  'normalizeSpeech',
  'cleanText',
  'cleanAbbreviations',
  'smoothComma',
]);

const ok = (value) => ({ ok: true, value });
const fail = (error) => ({ ok: false, error });

const isPlainObject = (value) =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

function byteLength(value) {
  try {
    return new TextEncoder().encode(value).length;
  } catch {
    return value.length * 2;
  }
}

/** Fresh copy of the complete default settings (safe to mutate in UI state). */
export function settingsDefaults() {
  return {
    ...DEFAULTS,
    ...PAUSE_DEFAULTS,
    speechDictionary: (DEFAULTS.speechDictionary || []).map((rule) => ({ ...rule })),
  };
}

/** Every persisted settings key, in canonical order. */
export const SETTINGS_KEYS = Object.freeze(Object.keys(settingsDefaults()));

export function resetSettings() {
  return settingsDefaults();
}

// ---------------------------------------------------------------------------
// Strict per-key validation (used by import)
// ---------------------------------------------------------------------------

function validateDictionary(value) {
  if (!Array.isArray(value)) {
    return fail('phải là mảng JSON các rule {find, replace}.');
  }

  for (let index = 0; index < value.length; index += 1) {
    const rule = value[index];
    const where = `rule ${index + 1}`;
    if (!isPlainObject(rule)) {
      return fail(`${where}: mỗi rule phải là object JSON.`);
    }
    for (const key of Object.keys(rule)) {
      if (!RULE_KEYS.has(key)) {
        return fail(`${where}: khóa lạ '${key}' không được phép trong từ điển.`);
      }
    }
    if (typeof rule.find !== 'string') {
      return fail(`${where}: 'find' phải là chuỗi.`);
    }
    if ('replace' in rule && typeof rule.replace !== 'string') {
      return fail(`${where}: 'replace' phải là chuỗi.`);
    }
    if ('mode' in rule && rule.mode !== 'literal' && rule.mode !== 'regex') {
      return fail(`${where}: 'mode' phải là 'literal' hoặc 'regex'.`);
    }
    if ('wholeWord' in rule && typeof rule.wholeWord !== 'boolean') {
      return fail(`${where}: 'wholeWord' phải là boolean.`);
    }
    if ('caseSensitive' in rule && typeof rule.caseSensitive !== 'boolean') {
      return fail(`${where}: 'caseSensitive' phải là boolean.`);
    }
  }

  const normalized = normalizeSpeechDictionary(value);
  if (!normalized.ok) return fail(normalized.error);
  return ok(normalized.rules);
}

/**
 * Validate and normalise one settings value. Returns `{ ok: true, value }` or
 * `{ ok: false, error }` where the error is safe to show in the options page.
 */
export function validateSettingValue(key, value) {
  if (BOOLEAN_KEYS.has(key)) {
    if (typeof value !== 'boolean') return fail('phải là boolean (true/false).');
    return ok(value);
  }

  switch (key) {
    case 'engine':
      if (!ENGINES.includes(value)) {
        return fail(`phải là một trong ${ENGINES.join(', ')}.`);
      }
      return ok(value);

    case 'voiceId': {
      if (typeof value !== 'string') return fail('phải là chuỗi.');
      const trimmed = value.trim();
      if (!trimmed) return fail('không được để trống.');
      if (trimmed.length > SETTINGS_LIMITS.voiceIdMaxLength) {
        return fail(`quá dài (${trimmed.length}/${SETTINGS_LIMITS.voiceIdMaxLength} ký tự).`);
      }
      return ok(trimmed);
    }

    case 'systemVoiceName': {
      if (typeof value !== 'string') return fail('phải là chuỗi.');
      const trimmed = value.trim();
      if (trimmed.length > SETTINGS_LIMITS.systemVoiceNameMaxLength) {
        return fail(
          `quá dài (${trimmed.length}/${SETTINGS_LIMITS.systemVoiceNameMaxLength} ký tự).`,
        );
      }
      return ok(trimmed);
    }

    case 'rate':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return fail('phải là số hữu hạn.');
      }
      if (value < SETTINGS_LIMITS.rateMin || value > SETTINGS_LIMITS.rateMax) {
        return fail(`phải nằm trong khoảng ${SETTINGS_LIMITS.rateMin}..${SETTINGS_LIMITS.rateMax}.`);
      }
      return ok(value);

    case 'speechDictionary':
      return validateDictionary(value);

    case 'popupFontSize':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return fail('phải là số hữu hạn (px).');
      }
      if (!Number.isInteger(value)) {
        return fail('phải là số nguyên pixel.');
      }
      if (value < POPUP_FONT_LIMITS.min || value > POPUP_FONT_LIMITS.max) {
        return fail(
          `phải nằm trong khoảng ${POPUP_FONT_LIMITS.min}..${POPUP_FONT_LIMITS.max} px.`,
        );
      }
      return ok(value);

    case 'popupTheme':
      if (!POPUP_THEMES.includes(value)) {
        return fail(`phải là một trong ${POPUP_THEMES.join(', ')}.`);
      }
      return ok(value);

    case 'commaPauseMs':
    case 'sentencePauseMs':
    case 'newlinePauseMs': {
      const limits = PAUSE_LIMITS[key];
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return fail('phải là số hữu hạn (ms).');
      }
      if (!Number.isInteger(value)) {
        return fail('phải là số nguyên mili giây.');
      }
      if (value < limits.min || value > limits.max) {
        return fail(`phải nằm trong khoảng ${limits.min}..${limits.max} ms.`);
      }
      return ok(value);
    }

    default:
      return fail(`khóa '${key}' không thuộc cấu hình được hỗ trợ.`);
  }
}

/**
 * Validate a settings object. Unknown keys are rejected. With `partial: true`
 * (default) missing keys are allowed and omitted from `settings`; with
 * `partial: false` every documented key is required.
 */
export function validateSettings(input, { partial = true } = {}) {
  if (!isPlainObject(input)) {
    return { ok: false, error: 'Cấu hình phải là object JSON gồm các khóa cài đặt.' };
  }

  const unknown = Object.keys(input).filter((key) => !SETTINGS_KEYS.includes(key));
  if (unknown.length) {
    return {
      ok: false,
      error: `Khóa cấu hình không hợp lệ: ${unknown.join(', ')}. Chỉ chấp nhận các khóa đã biết.`,
    };
  }

  const settings = {};
  for (const key of SETTINGS_KEYS) {
    if (!(key in input)) {
      if (!partial) return { ok: false, error: `Thiếu khóa cấu hình '${key}'.` };
      continue;
    }
    const result = validateSettingValue(key, input[key]);
    if (!result.ok) return { ok: false, error: `${key}: ${result.error}` };
    settings[key] = result.value;
  }
  return { ok: true, settings };
}

// ---------------------------------------------------------------------------
// Versioned export / strict import
// ---------------------------------------------------------------------------

/** Build the versioned export payload. All documented keys are present. */
export function buildSettingsExport(settings = {}) {
  const normalized = settingsFromStorage(settings);
  return {
    schema: SETTINGS_SCHEMA,
    version: SETTINGS_SCHEMA_VERSION,
    settings: normalized,
  };
}

/** Alias with the verb-first name used by tests/options tooling. */
export function exportSettings(settings = {}) {
  return buildSettingsExport(settings);
}

/** Pretty JSON text used by the textarea and the downloaded .json file. */
export function serializeSettingsExport(settings = {}) {
  return JSON.stringify(buildSettingsExport(settings), null, 2);
}

/**
 * Parse and validate an imported settings payload (JSON text or already parsed
 * object). The top level accepts only `schema`, `version` and `settings`.
 * Missing settings keys are merged over defaults; unknown keys/values are
 * rejected with a clear Vietnamese error. Returns `{ ok, settings }` or
 * `{ ok: false, error }`.
 */
export function parseSettingsImport(input) {
  let raw = input;

  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return { ok: false, error: 'Cấu hình JSON đang trống.' };
    const bytes = byteLength(text);
    if (bytes > SETTINGS_LIMITS.maxImportBytes) {
      return {
        ok: false,
        error: `Cấu hình quá lớn (${bytes} byte, tối đa ${SETTINGS_LIMITS.maxImportBytes} byte).`,
      };
    }
    try {
      raw = JSON.parse(text);
    } catch (error) {
      return {
        ok: false,
        error: `Cấu hình không phải JSON hợp lệ: ${error?.message || 'lỗi cú pháp'}.`,
      };
    }
  } else if (!isPlainObject(raw)) {
    return { ok: false, error: 'Cấu hình phải là object JSON.' };
  }

  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Cấu hình phải là object JSON.' };
  }

  const allowedTop = ['schema', 'version', 'settings'];
  const unknownTop = Object.keys(raw).filter((key) => !allowedTop.includes(key));
  if (unknownTop.length) {
    return {
      ok: false,
      error: `Khóa lạ ở cấp ngoài cùng: ${unknownTop.join(', ')}. Chỉ chấp nhận schema, version, settings.`,
    };
  }

  if (raw.schema !== SETTINGS_SCHEMA) {
    return {
      ok: false,
      error: `Schema cấu hình không hợp lệ hoặc không được hỗ trợ (mong đợi '${SETTINGS_SCHEMA}').`,
    };
  }
  if (raw.version !== SETTINGS_SCHEMA_VERSION) {
    return {
      ok: false,
      error: `Phiên bản cấu hình không được hỗ trợ (mong đợi version ${SETTINGS_SCHEMA_VERSION}).`,
    };
  }
  if (!('settings' in raw)) {
    return { ok: false, error: "Thiếu trường 'settings' trong cấu hình." };
  }

  const validated = validateSettings(raw.settings, { partial: true });
  if (!validated.ok) return { ok: false, error: validated.error };

  // Missing keys fall back to defaults ("merge/reset defaults").
  const settings = { ...settingsDefaults(), ...validated.settings };
  return {
    ok: true,
    settings,
    payload: { schema: SETTINGS_SCHEMA, version: SETTINGS_SCHEMA_VERSION, settings },
  };
}

/** Alias with the verb-first name used by the options page. */
export function importSettings(input) {
  return parseSettingsImport(input);
}

// ---------------------------------------------------------------------------
// Tolerant storage reads + legacy migration
// ---------------------------------------------------------------------------

function normaliseVoiceId(value) {
  if (typeof value !== 'string') return DEFAULT_VOICE_ID;
  const trimmed = value.trim();
  if (!trimmed || LEGACY_VOICE_IDS.has(trimmed)) return DEFAULT_VOICE_ID;
  return trimmed.slice(0, SETTINGS_LIMITS.voiceIdMaxLength);
}

/**
 * Turn whatever is stored in chrome.storage.sync into a complete, safe
 * settings object. Legacy Piper values (`engine: 'neural'`, Piper voice ids)
 * are migrated and invalid types/ranges fall back to defaults. Never throws.
 */
export function settingsFromStorage(stored) {
  const source = isPlainObject(stored) ? stored : {};
  const defaults = settingsDefaults();

  const hasRate =
    typeof source.rate === 'number' || (typeof source.rate === 'string' && source.rate.trim() !== '');
  const dictionary = normalizeSpeechDictionary(
    'speechDictionary' in source ? source.speechDictionary : defaults.speechDictionary,
  );

  return {
    isEnabled: typeof source.isEnabled === 'boolean' ? source.isEnabled : defaults.isEnabled,
    engine: source.engine === 'neural' ? 'native' : engineOrDefault(source.engine),
    voiceId: 'voiceId' in source ? normaliseVoiceId(source.voiceId) : defaults.voiceId,
    rate: hasRate ? clampRate(source.rate) : defaults.rate,
    systemVoiceName:
      typeof source.systemVoiceName === 'string'
        ? source.systemVoiceName.trim().slice(0, SETTINGS_LIMITS.systemVoiceNameMaxLength)
        : defaults.systemVoiceName,
    preload: typeof source.preload === 'boolean' ? source.preload : defaults.preload,
    normalizeSpeech:
      typeof source.normalizeSpeech === 'boolean' ? source.normalizeSpeech : defaults.normalizeSpeech,
    cleanText: typeof source.cleanText === 'boolean' ? source.cleanText : defaults.cleanText,
    cleanAbbreviations:
      typeof source.cleanAbbreviations === 'boolean'
        ? source.cleanAbbreviations
        : defaults.cleanAbbreviations,
    speechDictionary: dictionary.ok ? dictionary.rules.map((rule) => ({ ...rule })) : [],
    popupFontSize:
      'popupFontSize' in source
        ? clampPopupFontSize(source.popupFontSize)
        : defaults.popupFontSize,
    popupTheme: 'popupTheme' in source ? popupThemeOrDefault(source.popupTheme) : defaults.popupTheme,
    commaPauseMs: clampPause(source.commaPauseMs, 'commaPauseMs'),
    sentencePauseMs: clampPause(source.sentencePauseMs, 'sentencePauseMs'),
    newlinePauseMs: clampPause(source.newlinePauseMs, 'newlinePauseMs'),
    smoothComma: typeof source.smoothComma === 'boolean' ? source.smoothComma : defaults.smoothComma,
  };
}

function sameJsonValue(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Compute a migration patch for legacy/corrupt stored settings. Only keys that
 * were actually present in storage are compared, so missing keys keep being
 * filled by chrome.storage.sync.get(DEFAULTS) instead of being written eagerly.
 * Returns `{ settings, patch, changed }`.
 */
export function migrateStoredSettings(stored) {
  const source = isPlainObject(stored) ? stored : {};
  const settings = settingsFromStorage(source);
  const patch = {};
  for (const key of SETTINGS_KEYS) {
    if (!(key in source)) continue;
    if (!sameJsonValue(source[key], settings[key])) {
      patch[key] = settings[key];
    }
  }
  return { settings, patch, changed: Object.keys(patch).length > 0 };
}
