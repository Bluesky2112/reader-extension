// Speech text preparation: custom pronunciation dictionary + built-in
// Vietnamese normalisation (dates, times, percent, decimal comma).
//
// Pure ES module shared by the offscreen document (and the popup/tests). No
// network, no model, no DOM, no logging: callers pass the text through
// `prepareSpeechText()` right before sending it to the native host or the OS
// voice, so both engines speak the same processed text.
//
// Order of application (deliberate):
//   1. Custom dictionary rules, in array order, each rule applied once.
//   2. Built-in Vietnamese normalisation, unless `normalizeSpeech === false`.
//
// URLs, e-mail addresses, markdown links/images and code spans are protected
// from both stages: only the plain prose between them is rewritten.

import { MAX_TEXT_LENGTH } from './constants.js';

/** Hard limits for the custom dictionary (chrome.storage.sync per-item quota is 8192 bytes). */
export const DICTIONARY_LIMITS = {
  maxRules: 100,
  maxFindLength: 80,
  maxReplaceLength: 200,
  maxPatternLength: 80,
  // Leave headroom under chrome.storage.sync's 8 KB per-item quota.
  maxSerializedBytes: 6000,
};

const DEFAULT_RULE = {
  mode: 'literal',
  wholeWord: true,
  caseSensitive: false,
};

// ---------------------------------------------------------------------------
// Protected spans: URLs, e-mail addresses, markdown links/images, code
// ---------------------------------------------------------------------------

const PROTECTED_SOURCE = [
  '```[\\s\\S]*?```', // fenced code block
  '`[^`\\n]*`', // inline code
  '!?\\[[^\\]\\n]*\\]\\([^)\\n]*\\)', // markdown link / image
  '\\b(?:https?|ftp|file):\\/\\/[^\\s<>()\\[\\]]+', // URL
  '\\bwww\\.[^\\s<>()\\[\\]]+', // bare www host
  '[\\w.+/=%-]+@[\\w-]+(?:\\.[\\w-]+)+', // e-mail address
].join('|');

/**
 * Split `text` into ordered parts tagged `protected: true` (must be copied
 * verbatim) and `protected: false` (safe to rewrite).
 */
export function splitProtectedSpans(text) {
  const source = String(text ?? '');
  const pattern = new RegExp(PROTECTED_SOURCE, 'giu');
  const spans = [];
  let cursor = 0;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    if (match.index > cursor) {
      spans.push({ text: source.slice(cursor, match.index), protected: false });
    }
    spans.push({ text: match[0], protected: true });
    cursor = match.index + match[0].length;
    if (match[0].length === 0) pattern.lastIndex += 1;
  }
  if (cursor < source.length) {
    spans.push({ text: source.slice(cursor), protected: false });
  }
  return spans;
}

/** Run `transform` over unprotected spans only and paste protected spans back untouched. */
function mapProse(text, transform) {
  return splitProtectedSpans(text)
    .map((span) => (span.protected ? span.text : transform(span.text)))
    .join('');
}

// ---------------------------------------------------------------------------
// Dictionary validation / normalisation
// ---------------------------------------------------------------------------

const byteLength = (value) => new TextEncoder().encode(value).length;
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

/** A nested quantifier like `(a+)+` or `(a*)*` can hang the regex engine. */
const NESTED_QUANTIFIER = /\([^()]*(?:\\.|[^()\\])*[+*}](?:\\.|[^()\\])*\)\s*(?:[+*]|\{\d)/u;

/**
 * Validate one dictionary rule and return it with defaults filled in.
 * Returns `{ ok: true, rule }` or `{ ok: false, error }` (Vietnamese message).
 */
export function validateSpeechRule(rule, index = 0) {
  const where = `Rule ${index + 1}`;
  if (rule === null || typeof rule !== 'object' || Array.isArray(rule)) {
    return { ok: false, error: `${where}: mỗi rule phải là object {find, replace}.` };
  }

  if (typeof rule.find !== 'string') {
    return { ok: false, error: `${where}: 'find' phải là chuỗi và không được để trống.` };
  }
  if (rule.replace !== undefined && typeof rule.replace !== 'string') {
    return { ok: false, error: `${where}: 'replace' phải là chuỗi.` };
  }

  const find = rule.find.trim();
  const replace = (rule.replace ?? '').trim();
  if (!find) return { ok: false, error: `${where}: 'find' không được để trống.` };

  const mode = rule.mode === undefined || rule.mode === null || rule.mode === '' ? DEFAULT_RULE.mode : rule.mode;
  if (mode !== 'literal' && mode !== 'regex') {
    return { ok: false, error: `${where}: 'mode' phải là 'literal' hoặc 'regex'.` };
  }

  const wholeWord = rule.wholeWord === undefined ? DEFAULT_RULE.wholeWord : Boolean(rule.wholeWord);
  const caseSensitive =
    rule.caseSensitive === undefined ? DEFAULT_RULE.caseSensitive : Boolean(rule.caseSensitive);

  const maxFind = mode === 'regex' ? DICTIONARY_LIMITS.maxPatternLength : DICTIONARY_LIMITS.maxFindLength;
  if (find.length > maxFind) {
    return { ok: false, error: `${where}: 'find' quá dài (${find.length}/${maxFind} ký tự).` };
  }
  if (replace.length > DICTIONARY_LIMITS.maxReplaceLength) {
    return { ok: false, error: `${where}: 'replace' quá dài (${replace.length}/${DICTIONARY_LIMITS.maxReplaceLength} ký tự).` };
  }

  // A rule that writes back its own trigger would loop if ever re-applied.
  if (replace) {
    const loops = mode === 'regex'
      ? replace.includes(find)
      : caseSensitive
        ? replace.includes(find)
        : replace.toLowerCase().includes(find.toLowerCase());
    if (loops) {
      return { ok: false, error: `${where}: 'replace' chứa 'find' sẽ gây vòng lặp.` };
    }
  }

  if (mode === 'regex') {
    if (NESTED_QUANTIFIER.test(find)) {
      return { ok: false, error: `${where}: regex có lượng từ lồng nhau (nguy cơ treo) - hãy viết đơn giản hơn.` };
    }
    let compiled;
    try {
      compiled = new RegExp(find, `u${caseSensitive ? '' : 'i'}`);
    } catch (error) {
      return { ok: false, error: `${where}: regex không hợp lệ (${error?.message || 'syntax error'}).` };
    }
    if (compiled.test('')) {
      return { ok: false, error: `${where}: regex không được khớp chuỗi rỗng.` };
    }
  }

  return {
    ok: true,
    rule: {
      find,
      replace,
      mode,
      wholeWord: mode === 'literal' ? wholeWord : false,
      caseSensitive,
    },
  };
}

/**
 * Validate and normalise a dictionary (array or JSON string) into stored shape.
 * Empty/whitespace input means an empty dictionary. Returns
 * `{ ok: true, rules }` or `{ ok: false, error }`.
 */
export function normalizeSpeechDictionary(input) {
  let raw = input;
  if (raw === undefined || raw === null) raw = [];
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return { ok: true, rules: [] };
    try {
      raw = JSON.parse(text);
    } catch (error) {
      return { ok: false, error: `Từ điển không phải JSON hợp lệ: ${error?.message || 'lỗi cú pháp'}.` };
    }
  }
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'Từ điển phải là mảng JSON các rule {find, replace}.' };
  }
  if (raw.length > DICTIONARY_LIMITS.maxRules) {
    return {
      ok: false,
      error: `Từ điển tối đa ${DICTIONARY_LIMITS.maxRules} rule (hiện có ${raw.length}).`,
    };
  }

  const rules = [];
  for (let index = 0; index < raw.length; index += 1) {
    const result = validateSpeechRule(raw[index], index);
    if (!result.ok) return result;
    rules.push(result.rule);
  }

  const bytes = byteLength(JSON.stringify(rules));
  if (bytes > DICTIONARY_LIMITS.maxSerializedBytes) {
    return {
      ok: false,
      error: `Từ điển quá lớn (${bytes} byte, tối đa ${DICTIONARY_LIMITS.maxSerializedBytes} byte do giới hạn chrome.storage.sync).`,
    };
  }
  return { ok: true, rules };
}

/** Pretty JSON shown in the popup textarea. */
export function formatSpeechDictionary(rules) {
  const normalized = normalizeSpeechDictionary(rules);
  return JSON.stringify(normalized.ok ? normalized.rules : [], null, 2);
}

/** CRUD helper: append one rule, validating the resulting dictionary as a whole. */
export function addSpeechRule(rules, rule) {
  const normalized = normalizeSpeechDictionary(rules);
  if (!normalized.ok) return { ok: false, error: normalized.error };
  const single = validateSpeechRule(rule, normalized.rules.length);
  if (!single.ok) return single;
  return normalizeSpeechDictionary([...normalized.rules, single.rule]);
}

/** CRUD helper: replace the rule at `index`. */
export function updateSpeechRule(rules, index, rule) {
  const normalized = normalizeSpeechDictionary(rules);
  if (!normalized.ok) return { ok: false, error: normalized.error };
  if (!Number.isInteger(index) || index < 0 || index >= normalized.rules.length) {
    return { ok: false, error: `Không có rule ở vị trí ${index}.` };
  }
  const single = validateSpeechRule(rule, index);
  if (!single.ok) return single;
  const next = normalized.rules.slice();
  next[index] = single.rule;
  return normalizeSpeechDictionary(next);
}

/** CRUD helper: remove the rule at `index`. */
export function removeSpeechRule(rules, index) {
  const normalized = normalizeSpeechDictionary(rules);
  if (!normalized.ok) return { ok: false, error: normalized.error };
  if (!Number.isInteger(index) || index < 0 || index >= normalized.rules.length) {
    return { ok: false, error: `Không có rule ở vị trí ${index}.` };
  }
  const next = normalized.rules.slice();
  next.splice(index, 1);
  return { ok: true, rules: next };
}

// ---------------------------------------------------------------------------
// Dictionary application
// ---------------------------------------------------------------------------

function applyRuleToSegment(segment, rule) {
  if (rule.mode === 'regex') {
    const flags = `gu${rule.caseSensitive ? '' : 'i'}`;
    const pattern = new RegExp(rule.find, flags);
    // Replacement string is intentional here so regex rules can use `$1`.
    return segment.replace(pattern, rule.replace);
  }

  let source = escapeRegExp(rule.find);
  if (rule.wholeWord) {
    source = `(?<![\\p{L}\\p{N}_])${source}(?![\\p{L}\\p{N}_])`;
  }
  const flags = `gu${rule.caseSensitive ? '' : 'i'}`;
  const pattern = new RegExp(source, flags);
  // Function replacer keeps `$5` in the replacement literal for literal rules.
  return segment.replace(pattern, () => rule.replace);
}

/**
 * Apply the custom dictionary to `text`. Invalid/corrupt dictionaries are
 * ignored (text returned unchanged) so a bad stored value never breaks a read.
 */
export function applySpeechDictionary(text, rules) {
  const source = String(text ?? '');
  if (!source) return '';
  const normalized = normalizeSpeechDictionary(rules);
  if (!normalized.ok || normalized.rules.length === 0) return source;

  // Safety cap while applying rules: a rule can expand text, and a later rule
  // would otherwise run over that expansion. Final output is capped again in
  // prepareSpeechText().
  const transientMax = MAX_TEXT_LENGTH * 4;

  return mapProse(source, (segment) => {
    let output = segment;
    for (const rule of normalized.rules) {
      output = applyRuleToSegment(output, rule);
      if (!output || output.length > transientMax) {
        if (output.length > transientMax) output = output.slice(0, transientMax);
        break;
      }
    }
    return output;
  });
}

// ---------------------------------------------------------------------------
// Vietnamese number reading
// ---------------------------------------------------------------------------

const DIGITS = ['không', 'một', 'hai', 'ba', 'bốn', 'năm', 'sáu', 'bảy', 'tám', 'chín'];
const SCALES = ['', 'nghìn', 'triệu'];
const MAX_READABLE_INTEGER = 999_999_999;

function readThreeDigits(value, hasHigherGroup) {
  const hundreds = Math.floor(value / 100);
  const tens = Math.floor((value % 100) / 10);
  const units = value % 10;
  const parts = [];

  if (hundreds > 0) {
    parts.push(`${DIGITS[hundreds]} trăm`);
  } else if (hasHigherGroup && (tens > 0 || units > 0)) {
    parts.push('không trăm');
  }

  if (tens > 0) {
    if (tens === 1) {
      parts.push('mười');
    } else {
      parts.push(`${DIGITS[tens]} mươi`);
    }
    if (units > 0) {
      if (units === 1) parts.push('mốt');
      else if (units === 5) parts.push('lăm');
      else parts.push(DIGITS[units]);
    }
  } else if (units > 0) {
    if (hundreds > 0 || hasHigherGroup) parts.push('lẻ');
    parts.push(DIGITS[units]);
  }

  return parts.join(' ');
}

/**
 * Read a non-negative integer (0..999,999,999) as Vietnamese words.
 * Returns `null` for unsupported input so callers can leave it untouched.
 */
export function readVietnameseNumber(value) {
  if (!Number.isInteger(value) || value < 0 || value > MAX_READABLE_INTEGER) return null;
  if (value === 0) return DIGITS[0];

  const groups = [];
  let remaining = value;
  while (remaining > 0) {
    groups.push(remaining % 1000);
    remaining = Math.floor(remaining / 1000);
  }

  const parts = [];
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const group = groups[index];
    const hasHigherGroup = index < groups.length - 1;
    if (group === 0) continue;
    const words = readThreeDigits(group, hasHigherGroup);
    if (words) {
      const scale = SCALES[index] || '';
      parts.push(scale ? `${words} ${scale}` : words);
    }
  }
  return parts.join(' ').trim() || DIGITS[0];
}

function readDigits(sequence) {
  return [...sequence].map((character) => DIGITS[Number(character)] ?? character).join(' ');
}

function readDecimalOrInteger(raw) {
  const [integerPart, fractionPart] = raw.split(',');
  const integer = readVietnameseNumber(Number(integerPart));
  if (integer === null) return null;
  if (fractionPart === undefined) return integer;
  return `${integer} phẩy ${readDigits(fractionPart)}`;
}

// ---------------------------------------------------------------------------
// Built-in Vietnamese normalisation
// ---------------------------------------------------------------------------

function normalizeSegment(segment) {
  let output = segment;

  // dd/mm/yyyy -> ngày <day> tháng <month> năm <year>
  output = output.replace(
    /(?<![\p{L}\p{N}_/])(\d{1,2})\/(\d{1,2})\/(\d{4})(?![\p{L}\p{N}_/])/gu,
    (match, dayRaw, monthRaw, yearRaw) => {
      const day = Number(dayRaw);
      const month = Number(monthRaw);
      const year = Number(yearRaw);
      if (day < 1 || day > 31 || month < 1 || month > 12 || year < 1000) return match;
      const yearWords = readVietnameseNumber(year);
      if (!yearWords) return match;
      const dayWords = readVietnameseNumber(day);
      const monthWords = readVietnameseNumber(month);
      if (!dayWords || !monthWords) return match;
      return `ngày ${dayWords} tháng ${monthWords} năm ${yearWords}`;
    },
  );

  // mm/yyyy -> tháng <month> năm <year>
  output = output.replace(
    /(?<![\p{L}\p{N}_/])(\d{1,2})\/(\d{4})(?![\p{L}\p{N}_/])/gu,
    (match, monthRaw, yearRaw) => {
      const month = Number(monthRaw);
      const year = Number(yearRaw);
      if (month < 1 || month > 12 || year < 1000) return match;
      const monthWords = readVietnameseNumber(month);
      const yearWords = readVietnameseNumber(year);
      if (!monthWords || !yearWords) return match;
      return `tháng ${monthWords} năm ${yearWords}`;
    },
  );

  // HH:MM -> <hour> giờ [lẻ] <minute>
  output = output.replace(
    /(?<![\p{L}\p{N}_:])([01]?\d|2[0-3]):([0-5]\d)(?![\p{L}\p{N}_:])/gu,
    (match, hourRaw, minuteRaw) => {
      const hour = Number(hourRaw);
      const minute = Number(minuteRaw);
      const hourWords = readVietnameseNumber(hour);
      if (!hourWords) return match;
      if (minute === 0) return `${hourWords} giờ`;
      const minuteWords = readVietnameseNumber(minute);
      if (!minuteWords) return match;
      return minute < 10
        ? `${hourWords} giờ lẻ ${minuteWords}`
        : `${hourWords} giờ ${minuteWords}`;
    },
  );

  // <number>% -> "<number> phần trăm"
  output = output.replace(
    /(?<![\p{L}\p{N}_.,])(\d+(?:,\d+)?)\s*%/gu,
    (match, numberRaw) => {
      const words = readDecimalOrInteger(numberRaw);
      if (!words) return `${numberRaw} phần trăm`;
      return `${words} phần trăm`;
    },
  );

  // A leftover percent sign with no number still speaks as "phần trăm".
  output = output.replace(/%/gu, 'phần trăm');

  // Decimal comma (Vietnamese): 6,5 -> "sáu phẩy năm".
  output = output.replace(
    /(?<![\p{L}\p{N}.,])(\d+),(\d+)(?!\d)(?!,\d)/gu,
    (match, integerRaw, fractionRaw) => {
      const integerWords = readVietnameseNumber(Number(integerRaw));
      if (!integerWords) return match;
      return `${integerWords} phẩy ${readDigits(fractionRaw)}`;
    },
  );

  return output;
}

/**
 * Built-in Vietnamese normalisation. Idempotent for plain text without the
 * patterns; URLs/e-mails/markdown links/code spans are copied verbatim.
 */
export function normalizeVietnameseSpeech(text) {
  const source = String(text ?? '');
  if (!source) return '';
  return mapProse(source, normalizeSegment);
}

// ---------------------------------------------------------------------------
// Entry point used by the offscreen document
// ---------------------------------------------------------------------------

function limitOutput(text) {
  if (text.length <= MAX_TEXT_LENGTH) return text;
  const cut = text.slice(0, MAX_TEXT_LENGTH);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > MAX_TEXT_LENGTH / 2 ? cut.slice(0, lastSpace) : cut).trimEnd();
}

/**
 * Prepare raw text for speech:
 *   1. custom pronunciation dictionary (always, dictionary first),
 *   2. built-in Vietnamese normalisation (unless `normalizeSpeech === false`).
 *
 * Returns the processed text (possibly empty if rules removed everything),
 * capped at MAX_TEXT_LENGTH characters for safety.
 */
export function prepareSpeechText(text, options = {}) {
  const source = String(text ?? '');
  if (!source) return '';
  const { dictionary = [], normalizeSpeech = true } = options ?? {};
  let output = applySpeechDictionary(source, dictionary);
  if (normalizeSpeech !== false) output = normalizeVietnameseSpeech(output);
  return limitOutput(output);
}
