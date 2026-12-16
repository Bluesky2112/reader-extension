// Text cleaning before speech preparation (TEXT2SPEAK-16).
//
// Pure ES module shared by the offscreen document (and the tests). It runs
// BEFORE the custom pronunciation dictionary and built-in Vietnamese
// normalisation, so both the native VieNeu host and the OS-voice fallback
// speak the same cleaned text. No DOM, no network, no logging.
//
// What it removes (all safe to call twice - clean(clean(x)) === clean(x)):
//   - fenced code blocks, markdown links/images, headings, blockquotes,
//     bullets, emphasis markers (`**`, `__`, `*`, `_`), inline backticks;
//   - emoji and decorative pictographs;
//   - bare URLs and e-mail addresses (default; options can keep them);
//   - a small, conservative list of Vietnamese abbreviations (optional).
// What it keeps: punctuation `. , ; : ? ! …`, newlines (pause hints), digits
// including decimal separators (`6,5`, `3.14`) and `%`.

import { MAX_TEXT_LENGTH } from './constants.js';

/** Default options for cleanText(). Every flag is opt-out (`false` disables). */
export const CLEAN_TEXT_DEFAULTS = {
  markdown: true,
  emoji: true,
  removeUrls: true,
  removeEmails: true,
  abbreviations: true,
};

/** Input cap so an oversized page selection cannot blow up processing. */
export const MAX_CLEAN_INPUT = MAX_TEXT_LENGTH;

const WORD_CHAR_CLASS = '\\p{L}\\p{N}_';

// ---------------------------------------------------------------------------
// Small, conservative Vietnamese abbreviation list
// ---------------------------------------------------------------------------
//
// Every entry matches a WHOLE token bounded by Unicode letters/digits/`_`.
// Except `v.v.`, entries are case-sensitive uppercase acronyms, so ordinary
// Vietnamese words ("ví dụ", "và", "video", "tp"...) are never rewritten.

const ABBREVIATION_RULES = [
  [/(?<![\p{L}\p{N}_])TP\.?[ \t]?HCM(?![\p{L}\p{N}_])/gu, 'thành phố Hồ Chí Minh'],
  [/(?<![\p{L}\p{N}_])TP\.?[ \t]?HN(?![\p{L}\p{N}_])/gu, 'thành phố Hà Nội'],
  [/(?<![\p{L}\p{N}_])PGS\.?[ \t]?TS(?![\p{L}\p{N}_])/gu, 'phó giáo sư tiến sĩ'],
  [/(?<![\p{L}\p{N}_])UBND(?![\p{L}\p{N}_])/gu, 'ủy ban nhân dân'],
  [/(?<![\p{L}\p{N}_])NXB(?![\p{L}\p{N}_])/gu, 'nhà xuất bản'],
  [/(?<![\p{L}\p{N}_])TP(?![\p{L}\p{N}_])/gu, 'thành phố'],
  [/(?<![\p{L}\p{N}_])VN(?![\p{L}\p{N}_])/gu, 'Việt Nam'],
  [/(?<![\p{L}\p{N}_])GS(?![\p{L}\p{N}_])/gu, 'giáo sư'],
  [/(?<![\p{L}\p{N}_])PGS(?![\p{L}\p{N}_])/gu, 'phó giáo sư'],
  [/(?<![\p{L}\p{N}_])TS(?![\p{L}\p{N}_])/gu, 'tiến sĩ'],
  [/(?<![\p{L}\p{N}_])ThS(?![\p{L}\p{N}_])/gu, 'thạc sĩ'],
  [/(?<![\p{L}\p{N}_])BS(?![\p{L}\p{N}_])/gu, 'bác sĩ'],
  [/(?<![\p{L}\p{N}_])ĐH(?![\p{L}\p{N}_])/gu, 'đại học'],
  [/(?<![\p{L}\p{N}_])CĐ(?![\p{L}\p{N}_])/gu, 'cao đẳng'],
  [/(?<![\p{L}\p{N}_])VD(?![\p{L}\p{N}_])/gu, 'ví dụ'],
  [/(?<![\p{L}\p{N}_])[vV]\.[vV]\.?(?![\p{L}\p{N}_])/gu, 'vân vân'],
];

/** Expand the small built-in Vietnamese abbreviation list (word-bounded). */
export function expandVietnameseAbbreviations(text) {
  let output = String(text ?? '');
  if (!output) return '';
  for (const [pattern, replacement] of ABBREVIATION_RULES) {
    output = output.replace(pattern, replacement);
  }
  return output;
}

// ---------------------------------------------------------------------------
// Fenced code blocks (line based so an unclosed fence fails safe)
// ---------------------------------------------------------------------------

function stripFencedBlocks(text) {
  const lines = text.split('\n');
  const kept = [];
  let fence = null;
  for (const line of lines) {
    if (fence) {
      const close = line.match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/u);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) {
        fence = null;
      }
      continue;
    }
    const open = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/u);
    if (open) {
      fence = { char: open[1][0], length: open[1].length };
      continue;
    }
    kept.push(line);
  }
  return kept.join('\n');
}

// ---------------------------------------------------------------------------
// Markdown helpers
// ---------------------------------------------------------------------------

function stripMarkdownLinks(text) {
  // Images disappear; links keep their visible label. Runs before URL removal
  // so a markdown link `[label](url)` becomes `label` instead of leaving brackets.
  return text
    .replace(/!\[[^\]\n]*\]\([^)\n]*\)/gu, '')
    .replace(/\[([^\]\n]+)\]\([^)\n]*\)/gu, '$1');
}

function stripMarkdown(text) {
  let output = text;

  // Horizontal rules (before bullets so `---` is not mistaken for one).
  output = output.replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gmu, '');

  // Line-leading headings, blockquotes and bullets. Numbers are kept.
  output = output.replace(
    /^[ \t]*(?:#{1,6}[ \t]+|(?:>[ \t]?)+|[-*+][ \t]+|•[ \t]*)/gmu,
    '',
  );

  // Strikethrough and emphasis pairs.
  output = output.replace(/~~(?=\S)([^\n]*?\S)~~/gu, '$1');
  output = output.replace(/\*\*(?=\S)([^\n]*?\S)\*\*/gu, '$1');
  output = output.replace(
    /(?<![\p{L}\p{N}_])__(?=\S)([^\n]*?\S)__(?![\p{L}\p{N}_])/gu,
    '$1',
  );
  output = output.replace(/\*(?!\s)([^*\n]+?)(?<!\s)\*/gu, '$1');
  output = output.replace(
    /(?<![\p{L}\p{N}_])_(?!\s)([^_\n]+?)(?<!\s)_(?![\p{L}\p{N}_])/gu,
    '$1',
  );

  // Inline code: keep its readable content, drop the backticks.
  output = output.replace(/`([^`\n]*)`/gu, '$1');
  output = output.replace(/`/gu, '');

  // Any unmatched markers left over: replace with a space so adjacent
  // digits/words never fuse together (e.g. `2*3` stays `2 3`, not `23`).
  output = output.replace(/\*/gu, ' ');
  output = output.replace(/__+/gu, ' ');
  output = output.replace(
    new RegExp(`(?<![${WORD_CHAR_CLASS}])_|_(?![${WORD_CHAR_CLASS}])`, 'gu'),
    ' ',
  );

  return output;
}

// ---------------------------------------------------------------------------
// Emoji / decorative pictographs
// ---------------------------------------------------------------------------

const EMOJI_PATTERN =
  /(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier}|[\u{1F1E6}-\u{1F1FF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\uFE0E\uFE0F\u200D\u20E3])+/gu;

function stripEmoji(text) {
  return text.replace(EMOJI_PATTERN, ' ');
}

// ---------------------------------------------------------------------------
// URLs and e-mail addresses
// ---------------------------------------------------------------------------

const URL_PATTERN = /\b(?:https?:\/\/|ftp:\/\/|www\.)[^\s<>"'`)\]]+/giu;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/gu;

function removeUrlKeepPunctuation(match) {
  const trailing = match.match(/[.,;:!?]+$/u);
  if (!trailing) return ' ';
  return ` ${trailing[0]} `;
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

function limitOutput(text) {
  if (text.length <= MAX_TEXT_LENGTH) return text;
  const cut = text.slice(0, MAX_TEXT_LENGTH);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > MAX_TEXT_LENGTH / 2 ? cut.slice(0, lastSpace) : cut).trimEnd();
}

/**
 * Clean raw page text before speech preparation.
 *
 * @param {string} text
 * @param {object} [options]
 * @param {boolean} [options.markdown=true]      remove markdown syntax
 * @param {boolean} [options.emoji=true]         remove emoji/decorative symbols
 * @param {boolean} [options.removeUrls=true]    remove bare URLs
 * @param {boolean} [options.removeEmails=true]  remove e-mail addresses
 * @param {boolean} [options.abbreviations=true] expand the built-in VN list
 * @returns {string} cleaned text (never longer than MAX_TEXT_LENGTH)
 */
export function cleanText(text, options = {}) {
  const raw = String(text ?? '');
  if (!raw.trim()) return '';

  const config = options && typeof options === 'object' ? options : {};
  const enabled = (key) => config[key] !== false;
  const markdown = enabled('markdown');
  const emoji = enabled('emoji');
  const removeUrls = enabled('removeUrls');
  const removeEmails = enabled('removeEmails');
  const abbreviations = enabled('abbreviations');

  // Normalise line endings and NBSP, cap oversized input, and drop control
  // characters (keeping `\n` and `\t` until whitespace collapse) so the
  // internal placeholder characters below can never collide with user text.
  let output = raw
    .slice(0, MAX_CLEAN_INPUT)
    .replace(/\r\n?/gu, '\n')
    .replace(/\u00a0/gu, ' ')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, '');

  if (markdown) {
    output = stripFencedBlocks(output);
    output = stripMarkdownLinks(output);
  }

  const preserved = [];
  const stash = (value) => {
    preserved.push(value);
    return `\u0001${preserved.length - 1}\u0002`;
  };

  if (removeUrls) {
    output = output.replace(URL_PATTERN, removeUrlKeepPunctuation);
  } else {
    output = output.replace(URL_PATTERN, (match) => stash(match));
  }

  if (removeEmails) {
    output = output.replace(EMAIL_PATTERN, ' ');
  } else {
    output = output.replace(EMAIL_PATTERN, (match) => stash(match));
  }

  if (markdown) output = stripMarkdown(output);
  if (emoji) output = stripEmoji(output);
  if (abbreviations) output = expandVietnameseAbbreviations(output);

  // Collapse horizontal whitespace, trim each line, keep single newlines as
  // pause hints (multiple blank lines collapse to one newline).
  output = output
    .replace(/[ \t]+([.,;:?!…])/gu, '$1')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/gu, ' ').trim())
    .join('\n')
    .replace(/\n{2,}/gu, '\n')
    .trim();

  // Put back any URLs/e-mails the caller asked to keep, verbatim.
  if (preserved.length > 0) {
    output = output.replace(/\u0001(\d+)\u0002/gu, (match, index) => {
      const value = preserved[Number(index)];
      return value === undefined ? '' : value;
    });
  }

  return limitOutput(output);
}

export default cleanText;
