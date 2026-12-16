// Acceptance checks for TEXT2SPEAK-15: read the whole page/article, highlight
// the current paragraph, auto-scroll and remember the position per URL.
//
// - lib/article.js unit tests (pure heuristics, saved-position storage,
//   highlight/scroll decisions).
// - content.js's `[article-helpers]` block is extracted and executed against a
//   small fake DOM, so extraction, highlight + overlay fallback and
//   auto-scroll are tested for behaviour (not just pattern-matched).
// - parity pins keep content.js and lib/article.js in sync, plus static checks
//   for popup.html/popup.js/README.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  ARTICLE_LIMITS,
  HIGHLIGHT_NAME,
  HIGHLIGHT_OVERLAY_ID,
  HIGHLIGHT_STYLE_ID,
  MAX_SAVED_POSITIONS,
  PAGE_BLOCK_TAGS,
  PAGE_CANDIDATE_SELECTOR,
  PAGE_NOISE_ROLES,
  PAGE_NOISE_TAGS,
  READING_POSITIONS_STORAGE_KEY,
  anchorForText,
  anchorsMatch,
  clearSavedPosition,
  computeSegmentOffsets,
  getSavedPosition,
  isAdLikeText,
  isNoiseElementDescriptor,
  isNoiseRole,
  isNoiseTag,
  normalizeBlockText,
  normalizePageUrl,
  pickMainCandidate,
  prunePositionStore,
  resolveResumeIndex,
  scoreCandidate,
  setSavedPosition,
  shouldScrollIntoView,
  supportsCssHighlights,
  truncateBlockText,
  usableRect,
} from '../lib/article.js';

const read = (relative) => readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8');
const contentSource = read('content.js');

// ---------------------------------------------------------------------------
// Extract the self-contained article helpers from content.js
// ---------------------------------------------------------------------------

const BLOCK_START = '// [article-helpers:start]';
const BLOCK_END = '// [article-helpers:end]';
const blockStart = contentSource.indexOf(BLOCK_START);
const blockEnd = contentSource.indexOf(BLOCK_END);
assert.ok(blockStart >= 0 && blockEnd > blockStart, 'content.js must delimit its article-helpers block');
const BLOCK_SOURCE = contentSource.slice(blockStart, blockEnd);

const BLOCK_EXPORTS = [
  'ARTICLE_LIMITS',
  'MAX_SAVED_POSITIONS',
  'READING_POSITIONS_KEY',
  'HIGHLIGHT_NAME',
  'HIGHLIGHT_STYLE_ID',
  'HIGHLIGHT_OVERLAY_ID',
  'PAGE_NOISE_TAGS',
  'PAGE_NOISE_ROLES',
  'PAGE_BLOCK_TAGS',
  'PAGE_CANDIDATE_SELECTOR',
  'normalizeBlockText',
  'truncateBlockText',
  'computeSegmentOffsets',
  'anchorForText',
  'anchorsMatch',
  'resolveResumeIndex',
  'normalizePageUrl',
  'prunePositionStore',
  'isNoiseTag',
  'isNoiseRole',
  'isAdLikeText',
  'isNoiseElementDescriptor',
  'scoreCandidate',
  'pickMainCandidate',
  'supportsCssHighlights',
  'usableRect',
  'shouldScrollIntoView',
  'extractMainContent',
  'createSegmentRange',
  'highlightSegment',
  'clearHighlight',
  'positionHighlightOverlay',
  'scrollSegmentIntoView',
];

function loadArticleBlock(options = {}) {
  const factory = new Function(
    'document',
    'globalThis',
    `${BLOCK_SOURCE}\nreturn { ${BLOCK_EXPORTS.join(', ')} };`,
  );
  return factory(options.doc || null, options.env || {});
}

// ---------------------------------------------------------------------------
// Minimal fake DOM for the extracted extraction/highlight helpers
// ---------------------------------------------------------------------------

function matchesSimple(element, selector) {
  let rest = selector.trim();
  const tagMatch = rest.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
  if (tagMatch) {
    if (element.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length).trim();
  }
  while (rest.startsWith('[')) {
    const end = rest.indexOf(']');
    if (end < 0) return false;
    const body = rest.slice(1, end).trim();
    const bodyMatch = body.match(/^([a-zA-Z0-9_-]+)(?:(\*)?=)?(?:"([^"]*)"|'([^']*)'|([^\]]*))?$/u);
    if (!bodyMatch) return false;
    const [, name, star, dq, sq, bare] = bodyMatch;
    const expected = dq ?? sq ?? bare ?? '';
    const actual = element.getAttribute(name);
    if (actual === null || actual === undefined) return false;
    if (star) {
      if (!String(actual).includes(expected)) return false;
    } else if (body.includes('=')) {
      if (String(actual).toLowerCase() !== expected.toLowerCase()) return false;
    }
    rest = rest.slice(end + 1).trim();
  }
  return rest === '';
}

function createFakeDom() {
  class FakeText {
    constructor(value) {
      this.nodeType = 3;
      this.nodeValue = String(value);
      this.parentNode = null;
    }
    get textContent() {
      return this.nodeValue;
    }
  }

  class FakeElement {
    constructor(tag) {
      this.nodeType = 1;
      this.tagName = String(tag).toUpperCase();
      this.nodeName = this.tagName;
      this._attrs = new Map();
      this.id = '';
      this.className = '';
      this.childNodes = [];
      this.parentNode = null;
      this.style = { cssText: '' };
      this._ownText = null;
      this._rect = null;
      this._scrollCalls = [];
    }
    get children() {
      return this.childNodes.filter((node) => node.nodeType === 1);
    }
    get firstChild() {
      return this.childNodes[0] || null;
    }
    get textContent() {
      if (this.childNodes.length === 0 && this._ownText !== null) return this._ownText;
      return this.childNodes.map((node) => node.textContent || '').join('');
    }
    set textContent(value) {
      for (const child of this.childNodes) child.parentNode = null;
      this.childNodes = [];
      this._ownText = String(value ?? '');
    }
    appendChild(node) {
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.childNodes.push(node);
      return node;
    }
    removeChild(node) {
      const index = this.childNodes.indexOf(node);
      if (index >= 0) {
        this.childNodes.splice(index, 1);
        node.parentNode = null;
      }
      return node;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    setAttribute(name, value) {
      const key = String(name).toLowerCase();
      if (key === 'id') this.id = String(value);
      if (key === 'class') this.className = String(value);
      this._attrs.set(key, String(value));
    }
    getAttribute(name) {
      const key = String(name).toLowerCase();
      if (key === 'id') return this.id || this._attrs.get('id') || null;
      if (key === 'class') return this.className || this._attrs.get('class') || null;
      return this._attrs.has(key) ? this._attrs.get(key) : null;
    }
    hasAttribute(name) {
      const key = String(name).toLowerCase();
      if (key === 'id') return Boolean(this.id);
      if (key === 'class') return Boolean(this.className);
      return this._attrs.has(key);
    }
    querySelectorAll(selector) {
      const selectors = String(selector)
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
      const matches = [];
      const visit = (node) => {
        for (const child of node.childNodes) {
          if (child.nodeType !== 1) continue;
          if (selectors.some((part) => matchesSimple(child, part))) matches.push(child);
          visit(child);
        }
      };
      visit(this);
      return matches;
    }
    getBoundingClientRect() {
      return this._rect || { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
    }
    scrollIntoView(options) {
      this._scrollCalls.push(options);
    }
  }

  const doc = {
    _rangeRects: [],
    createElement(tag) {
      return new FakeElement(tag);
    },
    createTextNode(value) {
      return new FakeText(value);
    },
    createRange() {
      return {
        startContainer: null,
        startOffset: 0,
        endContainer: null,
        endOffset: 0,
        setStart(node, offset) {
          this.startContainer = node;
          this.startOffset = offset;
        },
        setEnd(node, offset) {
          this.endContainer = node;
          this.endOffset = offset;
        },
        getClientRects() {
          return doc._rangeRects || [];
        },
        getBoundingClientRect() {
          return (
            (doc._rangeRects || [])[0] || { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }
          );
        },
      };
    },
    getElementById(id) {
      const find = (node) => {
        for (const child of node.childNodes || []) {
          if (child.nodeType !== 1) continue;
          if (child.id === id) return child;
          const nested = find(child);
          if (nested) return nested;
        }
        return null;
      };
      return doc.documentElement ? find(doc.documentElement) : null;
    },
    querySelectorAll(selector) {
      return doc.documentElement ? doc.documentElement.querySelectorAll(selector) : [];
    },
  };

  const html = doc.createElement('html');
  const head = doc.createElement('head');
  const body = doc.createElement('body');
  html.appendChild(head);
  html.appendChild(body);
  doc.documentElement = html;
  doc.head = head;
  doc.body = body;

  const h = (tag, attrs = {}, ...children) => {
    const element = doc.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (key === 'id') element.id = String(value);
      else if (key === 'class' || key === 'className') {
        element.className = String(value);
        element.setAttribute('class', String(value));
      } else if (key === 'hidden' && value === true) {
        element.setAttribute('hidden', '');
      } else {
        element.setAttribute(key, String(value));
      }
    }
    for (const child of children.flat(Infinity)) {
      if (child === null || child === undefined) continue;
      element.appendChild(typeof child === 'string' ? new FakeText(child) : child);
    }
    return element;
  };

  return { doc, html, head, body, h };
}
// ---------------------------------------------------------------------------
// 1. lib/article.js unit tests
// ---------------------------------------------------------------------------

test('ARTICLE_LIMITS and storage constants document the safety bounds', () => {
  assert.equal(ARTICLE_LIMITS.maxChars, 20_000, 'page reads share the 20 000-char safety cap');
  assert.equal(ARTICLE_LIMITS.maxBlocks, 500);
  assert.equal(ARTICLE_LIMITS.minCandidateChars, 80);
  assert.equal(ARTICLE_LIMITS.anchorLength, 60);
  assert.equal(MAX_SAVED_POSITIONS, 100);
  assert.equal(READING_POSITIONS_STORAGE_KEY, 'readingPositions');
  assert.equal(HIGHLIGHT_NAME, 'read-aloud-current');
  assert.equal(HIGHLIGHT_STYLE_ID, 'fb-reader-highlight-style');
  assert.equal(HIGHLIGHT_OVERLAY_ID, 'fb-reader-highlight-overlay');
});

test('normalizeBlockText / truncateBlockText collapse whitespace and cut on word boundaries', () => {
  assert.equal(normalizeBlockText('  Xin\u00a0chào\r\nbạn\t\ttốt  '), 'Xin chào bạn tốt');
  assert.equal(normalizeBlockText(null), '');

  const short = truncateBlockText('Một đoạn ngắn.', 50);
  assert.deepEqual(short, { text: 'Một đoạn ngắn.', truncated: false });

  const long = truncateBlockText('một hai ba bốn năm sáu bảy tám chín mười', 20);
  assert.equal(long.truncated, true);
  assert.ok(long.text.length <= 20, 'truncated text stays within the limit');
  assert.ok(!long.text.endsWith(' '), 'no trailing space');
  assert.equal(long.text, 'một hai ba bốn năm');

  assert.deepEqual(truncateBlockText('abc', 0), { text: '', truncated: true });
  assert.equal(truncateBlockText('một hai', 3).text, 'một');
});

test('computeSegmentOffsets matches the joined page text (newline separator)', () => {
  const texts = ['Đoạn một.', 'Đoạn hai dài hơn.', 'Ba'];
  const joined = texts.join('\n');
  const offsets = computeSegmentOffsets(texts);
  assert.deepEqual(offsets, [0, 10, 28]);
  texts.forEach((text, index) => {
    assert.equal(joined.slice(offsets[index], offsets[index] + text.length), text);
  });
  assert.deepEqual(computeSegmentOffsets([]), []);
  assert.deepEqual(computeSegmentOffsets(null), []);
});

test('anchors are short, normalized and matched by prefix; resume index falls back safely', () => {
  const anchor = anchorForText('  Đoạn\u00a0MỘT   có nội dung rất dài '.repeat(5));
  assert.ok(anchor.length <= 60 && anchor.length >= 50, 'anchor is capped at 60 chars');
  assert.ok(anchor.startsWith('đoạn một có nội dung'));
  assert.equal(anchorForText('abc', 2), 'ab');

  assert.equal(anchorsMatch('đoạn một', 'ĐOẠN   MỘT'), true);
  assert.equal(anchorsMatch('đoạn văn một hai ba', 'đoạn văn một hai ba bốn'), true, 'long prefix matches');
  assert.equal(anchorsMatch('ngắn', 'ngắn hơn'), false, 'too-short prefix is not trusted');
  assert.equal(anchorsMatch('', 'x'), false);
  assert.equal(anchorsMatch(null, null), false);

  const anchors = ['đoạn một nội dung', 'đoạn hai nội dung', 'đoạn ba nội dung'];
  assert.equal(resolveResumeIndex({ index: 1, anchor: 'đoạn hai nội dung' }, anchors), 1);
  assert.equal(
    resolveResumeIndex({ index: 0, anchor: 'đoạn ba nội dung' }, anchors),
    2,
    'anchor match wins when paragraphs shifted',
  );
  assert.equal(resolveResumeIndex({ index: 2, anchor: 'nội dung đã đổi' }, anchors), 0, 'unknown anchor restarts');
  assert.equal(resolveResumeIndex({ index: 99, anchor: '' }, anchors), 0);
  assert.equal(resolveResumeIndex(null, anchors), 0);
  assert.equal(resolveResumeIndex({ index: 1, anchor: 'đoạn hai nội dung' }, []), 0);
});

test('normalizePageUrl keeps http/https without hash and rejects internal URLs', () => {
  assert.equal(
    normalizePageUrl('https://Example.com/Bai/Viet?x=1&y=2#phan-cuoi'),
    'https://example.com/Bai/Viet?x=1&y=2',
  );
  assert.equal(normalizePageUrl('http://example.com'), 'http://example.com/');
  assert.equal(
    normalizePageUrl('https://example.com/bai#doan-1'),
    normalizePageUrl('https://example.com/bai'),
    'hash fragments do not create a second saved position',
  );
  assert.notEqual(
    normalizePageUrl('https://example.com/bai?a=1'),
    normalizePageUrl('https://example.com/bai?a=2'),
    'query changes are a different page',
  );
  for (const rejected of ['chrome://extensions', 'edge://settings', 'file:///c:/x.html', 'javascript:alert(1)', '', null, 42, 'not a url']) {
    assert.equal(normalizePageUrl(rejected), '', `unsupported URL rejected: ${String(rejected)}`);
  }
});

test('saved-position store: one short entry per URL, pruned, never stores page content', () => {
  const url = 'https://example.com/bai-viet';
  const original = {};
  const pageText = 'Nội dung toàn bộ trang viết '.repeat(400);
  const next = setSavedPosition(
    original,
    url,
    { index: 4, offset: 321, anchor: pageText },
    5000,
  );

  assert.deepEqual(original, {}, 'helpers do not mutate the input store');
  const entry = next[url];
  assert.deepEqual(Object.keys(entry).sort(), ['anchor', 'index', 'offset', 'updatedAt']);
  assert.equal(entry.index, 4);
  assert.equal(entry.offset, 321);
  assert.equal(entry.updatedAt, 5000);
  assert.ok(entry.anchor.length > 0 && entry.anchor.length <= ARTICLE_LIMITS.anchorLength, 'only a short anchor is stored');
  assert.ok(JSON.stringify(next).length < 400, 'full page content is never saved');

  assert.deepEqual(getSavedPosition(next, `${url}#frag`), {
    index: 4,
    offset: 321,
    anchor: entry.anchor,
    updatedAt: 5000,
  });
  assert.equal(getSavedPosition(next, 'https://example.com/khac'), null);
  assert.equal(getSavedPosition(null, url), null);
  assert.equal(getSavedPosition({ [url]: { index: -1, offset: 0, anchor: 'x' } }, url), null);
  assert.equal(getSavedPosition({ [url]: { index: 1.5, offset: 0, anchor: 'x' } }, url), null);
  assert.equal(getSavedPosition({ [url]: { index: 0, offset: -2, anchor: 'x' } }, url), null);
  assert.equal(getSavedPosition({ [url]: { index: 0, offset: 0 } }, url), null, 'anchor is required');

  assert.equal(setSavedPosition({}, 'chrome://extensions', { index: 1, anchor: 'x' })['chrome://extensions'], undefined);
  assert.deepEqual(setSavedPosition(next, url, { index: -3, anchor: 'x' }), next, 'invalid index ignored');
  assert.equal(setSavedPosition({}, url, { index: 2, anchor: 'x', offset: -5 })[url].offset, 0);

  const cleared = clearSavedPosition(next, `${url}#frag`);
  assert.equal(cleared[url], undefined);
  assert.ok(next[url], 'clear returns a new store and leaves the input untouched');
});

test('prunePositionStore keeps the newest 100 URLs and drops garbage', () => {
  let store = {};
  for (let index = 0; index < 105; index += 1) {
    store = setSavedPosition(
      store,
      `https://example.com/p/${index}`,
      { index: 1, offset: 0, anchor: `đoạn ${index}` },
      index,
    );
  }
  assert.equal(Object.keys(store).length, MAX_SAVED_POSITIONS);
  assert.equal(store['https://example.com/p/0'], undefined, 'oldest entry pruned');
  assert.equal(store['https://example.com/p/104'].updatedAt, 104);

  assert.deepEqual(prunePositionStore(null), {});
  assert.deepEqual(prunePositionStore({ a: { updatedAt: 1 } }, 1), { a: { updatedAt: 1 } });
  assert.deepEqual(prunePositionStore({ a: { updatedAt: 5 }, b: { updatedAt: 9 } }, 1), { b: { updatedAt: 9 } });
});

test('noise heuristics strip nav/aside/footer/ads/hidden but keep article content', () => {
  for (const tag of ['script', 'style', 'noscript', 'nav', 'aside', 'footer', 'form', 'button', 'iframe', 'svg']) {
    assert.equal(isNoiseTag(tag), true, `${tag} is noise`);
    assert.equal(isNoiseTag(tag.toUpperCase()), true, 'tag matching is case-insensitive');
  }
  assert.equal(isNoiseTag('article'), false);
  assert.equal(isNoiseTag('p'), false);
  assert.equal(isNoiseTag('main'), false);

  assert.equal(isNoiseRole('navigation'), true);
  assert.equal(isNoiseRole('complementary'), true);
  assert.equal(isNoiseRole('contentinfo'), true);
  assert.equal(isNoiseRole('main'), false);

  for (const token of ['ad', 'ad-banner', 'ads', 'adsbygoogle', 'share-buttons', 'comments', 'comment-list', 'sidebar', 'newsletter-signup', 'cookie-consent', 'promo-box', 'sponsored']) {
    assert.equal(isAdLikeText(token), true, `${token} is boilerplate`);
  }
  for (const token of ['post-content', 'article-body', 'entry-content', 'download', 'shadow', 'reader', 'loading']) {
    assert.equal(isAdLikeText(token), false, `${token} is not boilerplate`);
  }
  assert.equal(isAdLikeText(''), false);

  assert.equal(
    isNoiseElementDescriptor({ tag: 'article', id: 'main', className: 'post-content', role: 'main' }),
    false,
  );
  assert.equal(isNoiseElementDescriptor({ tag: 'div', hidden: true }), true);
  assert.equal(isNoiseElementDescriptor({ tag: 'div', ariaHidden: 'true' }), true);
  assert.equal(isNoiseElementDescriptor({ tag: 'div', style: 'display: none' }), true);
  assert.equal(isNoiseElementDescriptor({ tag: 'div', style: 'visibility:hidden' }), true);
  assert.equal(isNoiseElementDescriptor({ tag: 'div', id: 'sidebar' }), true);
  assert.equal(isNoiseElementDescriptor({ tag: 'div', className: 'share-buttons' }), true);
  assert.equal(isNoiseElementDescriptor({ tag: 'div', role: 'navigation' }), true);
  assert.equal(isNoiseElementDescriptor({ tag: 'div', style: 'color: red' }), false);
});

test('scoreCandidate/pickMainCandidate prefer prose article roots and ignore tiny cards', () => {
  const articleScore = scoreCandidate({ tag: 'article', textLength: 500, linkTextLength: 20, paragraphCount: 4 });
  const plainScore = scoreCandidate({ tag: 'div', textLength: 500, linkTextLength: 20, paragraphCount: 4 });
  const linkHeavy = scoreCandidate({ tag: 'div', textLength: 500, linkTextLength: 450, paragraphCount: 0 });
  assert.ok(articleScore > plainScore, 'article tag bonus');
  assert.ok(plainScore > linkHeavy, 'link-heavy navigation loses to prose');
  assert.equal(scoreCandidate({ tag: 'main', textLength: 0 }), 250);
  assert.equal(scoreCandidate({ tag: 'div', role: 'main', textLength: 0 }), 250);
  assert.equal(scoreCandidate({ tag: 'div', hasArticleBody: true, textLength: 0 }), 200);
  assert.equal(scoreCandidate({ textLength: 10, linkTextLength: 9999 }), 0, 'never negative');

  const candidates = [
    { tag: 'div', textLength: 10, score: 9999 },
    { tag: 'article', textLength: 400, score: 900 },
    { tag: 'div', textLength: 900, score: 1200 },
  ];
  assert.equal(pickMainCandidate(candidates), 2);
  assert.equal(pickMainCandidate([{ tag: 'article', textLength: 10, score: 999 }]), -1);
  assert.equal(pickMainCandidate(null), -1);
  assert.equal(pickMainCandidate([]), -1);
});

test('highlight support and auto-scroll decisions are pure and defensive', () => {
  const registry = { set() {} };
  assert.equal(supportsCssHighlights({ CSS: { highlights: registry }, Highlight: function Highlight() {} }), true);
  assert.equal(supportsCssHighlights({}), false);
  assert.equal(supportsCssHighlights({ CSS: { highlights: {} }, Highlight: function Highlight() {} }), false);
  assert.equal(supportsCssHighlights(null), false);
  const throwing = {
    get CSS() {
      throw new Error('blocked');
    },
  };
  assert.equal(supportsCssHighlights(throwing), false, 'feature detection never throws');

  assert.deepEqual(usableRect({ left: 1, top: 2, width: 3, height: 4 }), {
    left: 1,
    top: 2,
    width: 3,
    height: 4,
    right: 4,
    bottom: 6,
  });
  assert.deepEqual(usableRect({ left: 1, top: 2, right: 11, bottom: 22 }), {
    left: 1,
    top: 2,
    width: 10,
    height: 20,
    right: 11,
    bottom: 22,
  });
  assert.equal(usableRect({ left: 0, top: 0, width: 0, height: 10 }), null);
  assert.equal(usableRect(null), null);

  const viewport = { top: 0, bottom: 1000 };
  assert.equal(shouldScrollIntoView({ left: 0, top: 300, width: 500, height: 40 }, viewport), false);
  assert.equal(shouldScrollIntoView({ left: 0, top: 10, width: 500, height: 40 }, viewport), true, 'inside top margin');
  assert.equal(shouldScrollIntoView({ left: 0, top: -100, width: 500, height: 40 }, viewport), true);
  assert.equal(shouldScrollIntoView({ left: 0, top: 990, width: 500, height: 60 }, viewport), true);
  assert.equal(shouldScrollIntoView({ left: 0, top: 0, width: 0, height: 0 }, viewport), false);
  assert.equal(shouldScrollIntoView({ left: 0, top: 10, width: 10, height: 10 }, { top: 0, bottom: 0 }), false);
  assert.equal(shouldScrollIntoView({ left: 0, top: 10, width: 10, height: 10 }, viewport, 0), false);
});
// ---------------------------------------------------------------------------
// 2. content.js article helpers: extraction behaviour
// ---------------------------------------------------------------------------

test('extractMainContent picks article, strips nav/aside/footer/script/ads and keeps paragraphs', () => {
  const { doc, body, h } = createFakeDom();
  const main = h(
    'article',
    { class: 'article-body' },
    h('h1', {}, 'Tiêu đề bài viết'),
    h('p', {}, 'Đoạn văn thứ nhất có nội dung chính của bài viết và đủ dài để được chọn.'),
    h('div', { class: 'ad-banner' }, 'QUẢNG CÁO'),
    h('p', {}, 'Đoạn văn thứ hai ', h('strong', {}, 'có chữ đậm'), ' và tiếp tục nội dung.'),
    h('aside', {}, 'Bài liên quan'),
    h('script', {}, 'console.log(1)'),
    h('footer', {}, 'Chân trang bài viết'),
    h('div', { 'aria-hidden': 'true' }, 'Nội dung ẩn'),
    h('div', { style: 'display: none' }, 'Không hiển thị'),
    h('div', { role: 'complementary' }, 'Sidebar trong bài'),
  );
  body.appendChild(h('nav', {}, h('a', { href: '/a' }, 'Trang chủ'), h('a', { href: '/b' }, 'Tin tức')));
  body.appendChild(main);
  body.appendChild(h('footer', {}, 'Bản quyền trang'));

  const block = loadArticleBlock();
  const childCountBefore = main.childNodes.length;
  const htmlChildrenBefore = doc.documentElement.childNodes.length;
  const extracted = block.extractMainContent(doc);

  assert.deepEqual(
    extracted.segments.map((segment) => segment.text),
    [
      'Tiêu đề bài viết',
      'Đoạn văn thứ nhất có nội dung chính của bài viết và đủ dài để được chọn.',
      'Đoạn văn thứ hai có chữ đậm và tiếp tục nội dung.',
    ],
  );
  assert.equal(extracted.text, extracted.segments.map((segment) => segment.text).join('\n'));
  assert.equal(extracted.truncated, false);
  assert.equal(main.childNodes.length, childCountBefore, 'extraction never mutates the page DOM');
  assert.equal(doc.documentElement.childNodes.length, htmlChildrenBefore);
  assert.deepEqual(
    extracted.segments.map((segment) => segment.offset),
    computeSegmentOffsets(extracted.segments.map((segment) => segment.text)),
  );
  assert.ok(extracted.segments.every((segment) => segment.anchor.length <= 60 && segment.anchor === segment.anchor.toLowerCase()));

  const [heading, firstParagraph, secondParagraph] = extracted.segments;
  assert.equal(heading.startNode.nodeType, 3);
  assert.equal(heading.startNode.nodeValue, 'Tiêu đề bài viết');
  assert.equal(firstParagraph.endOffset, firstParagraph.endNode.nodeValue.length);
  assert.equal(secondParagraph.startNode.nodeValue, 'Đoạn văn thứ hai ');
  assert.equal(secondParagraph.endNode.nodeValue, ' và tiếp tục nội dung.');
  assert.equal(secondParagraph.element.tagName, 'P');
});

test('extractMainContent falls back to body, handles inline-only pages and prefers content blocks', () => {
  const block = loadArticleBlock();

  const fallbackDom = createFakeDom();
  fallbackDom.body.appendChild(fallbackDom.h('nav', {}, 'Menu'));
  fallbackDom.body.appendChild(fallbackDom.h('p', {}, 'Đoạn nội dung chính nằm trực tiếp trong body của trang.'));
  fallbackDom.body.appendChild(fallbackDom.h('div', { class: 'comments' }, 'Bình luận'));
  fallbackDom.body.appendChild(fallbackDom.h('p', {}, 'Đoạn thứ hai.'));
  const fallback = block.extractMainContent(fallbackDom.doc);
  assert.deepEqual(
    fallback.segments.map((segment) => segment.text),
    ['Đoạn nội dung chính nằm trực tiếp trong body của trang.', 'Đoạn thứ hai.'],
  );

  const contentDom = createFakeDom();
  contentDom.body.appendChild(contentDom.h('div', { id: 'top' }, 'Đầu trang'));
  const content = contentDom.h(
    'div',
    { id: 'content' },
    contentDom.h('p', {}, 'Nội dung chính của bài viết nằm trong khung content và đủ dài để thắng ứng viên.'),
    contentDom.h('p', {}, 'Đoạn tiếp theo của bài viết.'),
  );
  contentDom.body.appendChild(content);
  const picked = block.extractMainContent(contentDom.doc);
  assert.deepEqual(
    picked.segments.map((segment) => segment.text),
    [
      'Nội dung chính của bài viết nằm trong khung content và đủ dài để thắng ứng viên.',
      'Đoạn tiếp theo của bài viết.',
    ],
  );

  const inlineDom = createFakeDom();
  inlineDom.body.appendChild(inlineDom.h('span', {}, 'Xin chào ', inlineDom.h('em', {}, 'bạn đọc'), '.'));
  const inline = block.extractMainContent(inlineDom.doc);
  assert.equal(inline.segments.length, 1);
  assert.equal(inline.segments[0].text, 'Xin chào bạn đọc.');
});

test('extractMainContent returns empty for blank/noisy pages and caps long pages at 20 000 chars', () => {
  const block = loadArticleBlock();

  const emptyDom = createFakeDom();
  emptyDom.body.appendChild(emptyDom.h('nav', {}, emptyDom.h('a', {}, 'Menu')));
  emptyDom.body.appendChild(emptyDom.h('script', {}, 'var x = 1;'));
  emptyDom.body.appendChild(emptyDom.h('footer', {}, 'Chân trang'));
  const empty = block.extractMainContent(emptyDom.doc);
  assert.deepEqual(empty.segments, []);
  assert.equal(empty.text, '');
  assert.equal(empty.truncated, false);

  assert.deepEqual(block.extractMainContent(null), { segments: [], text: '', truncated: false });
  assert.deepEqual(loadArticleBlock().extractMainContent(createFakeDom().doc), {
    segments: [],
    text: '',
    truncated: false,
  });

  const longDom = createFakeDom();
  for (let index = 0; index < 30; index += 1) {
    longDom.body.appendChild(
      longDom.h('p', {}, `Đoạn ${index} ${'nội dung dài của bài viết '.repeat(40)}`),
    );
  }
  const long = block.extractMainContent(longDom.doc);
  assert.equal(long.truncated, true, 'long pages are flagged as truncated');
  assert.ok(long.text.length <= ARTICLE_LIMITS.maxChars, `text stays <= ${ARTICLE_LIMITS.maxChars}, got ${long.text.length}`);
  assert.ok(long.segments.length > 0 && long.segments.length < 30, 'later paragraphs are dropped');
  const last = long.segments[long.segments.length - 1];
  assert.equal(long.text.length, last.offset + last.text.length);
  assert.ok(!/\s$/u.test(last.text), 'cut happens on a word boundary');
});
// ---------------------------------------------------------------------------
// 3. content.js article helpers: highlight, fallback and auto-scroll
// ---------------------------------------------------------------------------

function fixtureForHighlight() {
  const dom = createFakeDom();
  const article = dom.h(
    'article',
    {},
    dom.h('h1', {}, 'Tiêu đề đủ dài cho bài viết'),
    dom.h('p', {}, 'Đoạn văn thứ nhất của bài viết cần được highlight khi đang đọc to.'),
    dom.h('p', {}, 'Đoạn văn thứ hai của bài viết cũng cần được highlight khi đang đọc to.'),
  );
  dom.body.appendChild(article);
  dom.doc._rangeRects = [
    { left: 10, top: 20, width: 320, height: 18, right: 330, bottom: 38 },
    { left: 10, top: 42, width: 200, height: 18, right: 210, bottom: 60 },
  ];
  const block = loadArticleBlock({ doc: dom.doc });
  const extracted = block.extractMainContent(dom.doc);
  return { dom, article, block, segments: extracted.segments };
}

function createHighlightEnv() {
  const registry = new Map();
  const env = {
    CSS: {
      highlights: {
        set(name, highlight) {
          registry.set(name, highlight);
        },
        delete(name) {
          registry.delete(name);
        },
      },
    },
    Highlight: class FakeHighlight {
      constructor(range) {
        this.range = range;
      }
    },
  };
  return { env, registry };
}

test('highlightSegment prefers CSS Custom Highlight API, injects its style and clears cleanly', () => {
  const { dom, article, block, segments } = fixtureForHighlight();
  const { env, registry } = createHighlightEnv();
  const childrenBefore = article.childNodes.length;

  const mode = block.highlightSegment(segments[1], { doc: dom.doc, env });
  assert.equal(mode, 'css');
  assert.equal(registry.size, 1);
  const highlight = registry.get(HIGHLIGHT_NAME);
  assert.ok(highlight, 'Highlight registered under read-aloud-current');
  assert.ok(highlight.range, 'Highlight wraps the segment range');
  assert.equal(highlight.range.startContainer.nodeValue, 'Đoạn văn thứ nhất của bài viết cần được highlight khi đang đọc to.');

  const style = dom.doc.getElementById(HIGHLIGHT_STYLE_ID);
  assert.ok(style, 'one style node is injected for ::highlight()');
  assert.match(style.textContent, /::highlight\(read-aloud-current\)/u);
  assert.equal(dom.doc.getElementById(HIGHLIGHT_OVERLAY_ID), null, 'no overlay when CSS highlights work');
  assert.equal(article.childNodes.length, childrenBefore, 'page content DOM is untouched');
  assert.equal(dom.doc.head.childNodes.filter((node) => node.id === HIGHLIGHT_STYLE_ID).length, 1);

  block.highlightSegment(segments[2], { doc: dom.doc, env });
  assert.equal(dom.doc.head.childNodes.filter((node) => node.id === HIGHLIGHT_STYLE_ID).length, 1);
  assert.equal(
    registry.get(HIGHLIGHT_NAME).range.startContainer.nodeValue,
    'Đoạn văn thứ hai của bài viết cũng cần được highlight khi đang đọc to.',
  );

  block.clearHighlight({ doc: dom.doc, env });
  assert.equal(registry.has(HIGHLIGHT_NAME), false, 'clear removes the CSS highlight');

  const throwingEnv = {
    CSS: {
      highlights: {
        set() {},
        delete() {
          throw new Error('nope');
        },
      },
    },
    Highlight: class {},
  };
  assert.doesNotThrow(() => block.clearHighlight({ doc: dom.doc, env: throwingEnv }));
});

test('highlightSegment falls back to a fixed pointer-events:none overlay when CSS highlights are missing or throw', () => {
  const { dom, article, block, segments } = fixtureForHighlight();
  const childrenBefore = article.childNodes.length;

  const mode = block.highlightSegment(segments[1], { doc: dom.doc, env: {} });
  assert.equal(mode, 'overlay');
  const overlay = dom.doc.getElementById(HIGHLIGHT_OVERLAY_ID);
  assert.ok(overlay, 'fallback overlay is appended');
  assert.match(overlay.style.cssText, /position:\s*fixed/u);
  assert.match(overlay.style.cssText, /pointer-events:\s*none/u);
  assert.equal(overlay.childNodes.length, 2, 'one bar per range rect');
  assert.match(overlay.childNodes[0].style.cssText, /left:\s*10px/u);
  assert.match(overlay.childNodes[0].style.cssText, /pointer-events:\s*none/u);
  assert.equal(article.childNodes.length, childrenBefore, 'fallback never injects nodes into content');
  assert.equal(dom.body.childNodes.length, 1, 'overlay lives on documentElement, not body');

  dom.doc._rangeRects = [{ left: 5, top: 100, width: 150, height: 20, right: 155, bottom: 120 }];
  block.positionHighlightOverlay({ doc: dom.doc });
  assert.equal(overlay.childNodes.length, 1);
  assert.match(overlay.childNodes[0].style.cssText, /top:\s*100px/u);

  block.clearHighlight({ doc: dom.doc, env: {} });
  assert.equal(dom.doc.getElementById(HIGHLIGHT_OVERLAY_ID), null);
  assert.equal(dom.doc.documentElement.childNodes.length, 2, 'only head + body remain');

  const throwingEnv = {
    CSS: {
      highlights: {
        set() {
          throw new Error('unsupported');
        },
        delete() {},
      },
    },
    Highlight: class {},
  };
  const second = block.highlightSegment(segments[0], { doc: dom.doc, env: throwingEnv });
  assert.equal(second, 'overlay');
  assert.ok(dom.doc.getElementById(HIGHLIGHT_OVERLAY_ID));
  block.clearHighlight({ doc: dom.doc, env: throwingEnv });

  dom.doc._rangeRects = [];
  const third = block.highlightSegment(segments[0], { doc: dom.doc, env: {} });
  assert.equal(third, 'none');
  assert.equal(dom.doc.getElementById(HIGHLIGHT_OVERLAY_ID), null);
  assert.equal(block.highlightSegment(null, { doc: dom.doc, env: {} }), 'none');
  assert.equal(block.positionHighlightOverlay({ doc: dom.doc }), 'none');
});

test('scrollSegmentIntoView scrolls only when the current paragraph is outside the safe viewport', () => {
  const { dom, block, segments } = fixtureForHighlight();
  const paragraph = segments[1];
  const win = { innerHeight: 800, scrollY: 120, scrollTo: () => {} };

  paragraph.element._rect = { left: 20, top: 200, width: 500, height: 40, right: 520, bottom: 240 };
  assert.equal(block.scrollSegmentIntoView(paragraph, { doc: dom.doc, win }), false);
  assert.equal(paragraph.element._scrollCalls.length, 0, 'already visible paragraph is not scrolled');

  paragraph.element._rect = { left: 20, top: -80, width: 500, height: 40, right: 520, bottom: -40 };
  assert.equal(block.scrollSegmentIntoView(paragraph, { doc: dom.doc, win }), true);
  assert.deepEqual(paragraph.element._scrollCalls, [
    { block: 'center', inline: 'nearest', behavior: 'smooth' },
  ]);

  const second = segments[2];
  second.element._rect = { left: 20, top: 900, width: 500, height: 40, right: 520, bottom: 940 };
  assert.equal(block.scrollSegmentIntoView(second, { doc: dom.doc, win }), true);
  assert.equal(second.element._scrollCalls.length, 1, 'below-the-fold paragraph scrolls into view');

  const fallbackSegment = {
    element: { getBoundingClientRect: () => ({ left: 0, top: 900, width: 100, height: 20, right: 100, bottom: 920 }) },
    startNode: null,
    endNode: null,
  };
  const scrollToCalls = [];
  const fallbackWin = { innerHeight: 800, scrollY: 50, scrollTo: (options) => scrollToCalls.push(options) };
  assert.equal(block.scrollSegmentIntoView(fallbackSegment, { doc: dom.doc, win: fallbackWin }), true);
  assert.equal(scrollToCalls.length, 1);
  assert.equal(scrollToCalls[0].behavior, 'smooth');
  assert.ok(scrollToCalls[0].top > 0);

  assert.equal(block.scrollSegmentIntoView(null, { doc: dom.doc, win }), false);
  dom.doc._rangeRects = [];
  assert.equal(
    block.scrollSegmentIntoView({ element: null, startNode: null, endNode: null }, { doc: dom.doc, win }),
    false,
  );
});
// ---------------------------------------------------------------------------
// 4. parity between content.js helpers and lib/article.js + static pins
// ---------------------------------------------------------------------------

test('content.js article helpers stay in sync with lib/article.js', () => {
  const block = loadArticleBlock();

  assert.deepEqual(block.ARTICLE_LIMITS, ARTICLE_LIMITS);
  assert.equal(block.MAX_SAVED_POSITIONS, MAX_SAVED_POSITIONS);
  assert.equal(block.READING_POSITIONS_KEY, READING_POSITIONS_STORAGE_KEY);
  assert.equal(block.HIGHLIGHT_NAME, HIGHLIGHT_NAME);
  assert.equal(block.HIGHLIGHT_STYLE_ID, HIGHLIGHT_STYLE_ID);
  assert.equal(block.HIGHLIGHT_OVERLAY_ID, HIGHLIGHT_OVERLAY_ID);
  assert.deepEqual([...block.PAGE_NOISE_TAGS], [...PAGE_NOISE_TAGS]);
  assert.deepEqual([...block.PAGE_NOISE_ROLES], [...PAGE_NOISE_ROLES]);
  assert.deepEqual([...block.PAGE_BLOCK_TAGS], [...PAGE_BLOCK_TAGS]);
  assert.equal(block.PAGE_CANDIDATE_SELECTOR, PAGE_CANDIDATE_SELECTOR);

  assert.equal(block.normalizeBlockText('  A\u00a0b\n c '), normalizeBlockText('  A\u00a0b\n c '));
  assert.deepEqual(block.truncateBlockText('một hai ba bốn', 10), truncateBlockText('một hai ba bốn', 10));
  assert.deepEqual(block.truncateBlockText('một hai ba'), truncateBlockText('một hai ba'));
  assert.deepEqual(block.computeSegmentOffsets(['ab', 'cde']), computeSegmentOffsets(['ab', 'cde']));
  assert.equal(block.anchorForText('Đoạn MỘT dài'), anchorForText('Đoạn MỘT dài'));
  assert.equal(block.anchorsMatch('đoạn văn dài hơn', 'ĐOẠN VĂN DÀI'), anchorsMatch('đoạn văn dài hơn', 'ĐOẠN VĂN DÀI'));
  const anchors = ['đoạn một nội dung', 'đoạn hai nội dung'];
  for (const saved of [null, { index: 1, anchor: 'đoạn hai nội dung' }, { index: 0, anchor: 'đoạn hai nội dung' }, { index: 1, anchor: 'khác hoàn toàn' }]) {
    assert.equal(block.resolveResumeIndex(saved, anchors), resolveResumeIndex(saved, anchors));
  }
  for (const url of ['https://example.com/a?x=1#frag', 'http://example.com', 'chrome://x', '', null]) {
    assert.equal(block.normalizePageUrl(url), normalizePageUrl(url));
  }
  const store = { 'https://example.com/a': { index: 1, offset: 2, anchor: 'đoạn', updatedAt: 5 } };
  assert.deepEqual(block.prunePositionStore(store, 1), prunePositionStore(store, 1));
  for (const tag of ['script', 'nav', 'article', 'p']) assert.equal(block.isNoiseTag(tag), isNoiseTag(tag));
  for (const role of ['navigation', 'main']) assert.equal(block.isNoiseRole(role), isNoiseRole(role));
  for (const token of ['ad-banner', 'post-content', 'share', 'download']) {
    assert.equal(block.isAdLikeText(token), isAdLikeText(token));
  }
  const candidate = { tag: 'article', textLength: 500, linkTextLength: 30, paragraphCount: 4 };
  assert.equal(block.scoreCandidate(candidate), scoreCandidate(candidate));
  assert.equal(
    block.pickMainCandidate([candidate, { tag: 'div', textLength: 900, score: 700 }]),
    pickMainCandidate([candidate, { tag: 'div', textLength: 900, score: 700 }]),
  );
  const env = { CSS: { highlights: { set() {} } }, Highlight: function Highlight() {} };
  assert.equal(block.supportsCssHighlights(env), supportsCssHighlights(env));
  assert.equal(block.supportsCssHighlights({}), supportsCssHighlights({}));
  assert.deepEqual(block.usableRect({ left: 1, top: 2, right: 5, bottom: 8 }), usableRect({ left: 1, top: 2, right: 5, bottom: 8 }));
  for (const rect of [
    { left: 0, top: 300, width: 500, height: 40 },
    { left: 0, top: -10, width: 500, height: 40 },
    { left: 970, top: 10, width: 500, height: 40 },
  ]) {
    assert.equal(
      block.shouldScrollIntoView(rect, { top: 0, bottom: 1000 }),
      shouldScrollIntoView(rect, { top: 0, bottom: 1000 }),
    );
  }
});

test('content.js wires read-page through the shared pipeline, highlights only page reads and clears on end/stop', () => {
  const source = contentSource;
  assert.match(source, /action\s*===\s*'read-page'/u, 'content handles the popup read-page command');
  assert.match(source, /function\s+startPageReading\s*\(/u);
  assert.match(source, /function\s+speakPageSegment\s*\(/u);
  assert.match(source, /function\s+advancePageSession\s*\(/u);
  assert.match(source, /function\s+endPageSession\s*\(/u);

  const speakBlock = source.slice(source.indexOf('function speakPageSegment'), source.indexOf('function advancePageSession'));
  assert.ok(speakBlock.length > 0);
  assert.match(speakBlock, /type:\s*'tts\/speak'/u, 'page segments use the existing tts/speak message');
  assert.match(speakBlock, /highlightSegment\s*\(\s*segment\s*\)/u, 'current segment is highlighted');
  assert.match(speakBlock, /scrollSegmentIntoView\s*\(\s*segment\s*\)/u, 'current segment is auto-scrolled');
  assert.match(speakBlock, /persistPagePosition\s*\(\s*session\s*,\s*segment\s*\)/u, 'position is saved per segment');

  const startBlock = source.slice(source.indexOf('function startPageReading'), source.indexOf('function startReading'));
  assert.match(startBlock, /extractMainContent\s*\(\s*document\s*\)/u);
  assert.match(startBlock, /Không tìm thấy nội dung chính để đọc - hãy bôi đen đoạn văn bản rồi bấm Đọc\./u);
  assert.match(startBlock, /resolveResumeIndex\s*\(/u, 'resume maps the saved position onto current segments');

  const selectionBlock = source.slice(source.indexOf('function startReading'), source.indexOf('function stopReading'));
  assert.match(selectionBlock, /function startReading\(text\)\s*\{[\s\S]{0,160}?endPageSession\(\);/u, 'selection reading ends/clears the page session');

  const stopBlock = source.slice(source.indexOf('function stopReading'), source.indexOf('function finishSpeaking'));
  assert.match(stopBlock, /endPageSession\s*\(\s*\)/u, 'stopReading clears the highlight');
  const finishBlock = source.slice(source.indexOf('function finishSpeaking'), source.indexOf('// Event wiring'));
  assert.match(finishBlock, /endPageSession\s*\(\s*\)/u, 'finishSpeaking clears the highlight on ended/error');
  assert.match(
    source,
    /case\s*'ended':\s*if\s*\(\s*pageSession\s*&&\s*speaking\s*\)\s*\{\s*advancePageSession\s*\(\s*\);/u,
    'ended advances only an active page session; selection reads still finish',
  );
  const advanceBlock = source.slice(source.indexOf('function advancePageSession'), source.indexOf('function startPageReading'));
  assert.match(advanceBlock, /finishSpeaking\s*\(\s*\)/u);
  assert.match(advanceBlock, /clearSavedPagePosition\s*\(/u, 'finishing the page clears the saved position');
  const teardownBlock = source.slice(source.indexOf('function teardown'));
  assert.match(teardownBlock, /endPageSession\s*\(\s*\)/u, 'teardown clears the highlight');
  assert.match(source, /chrome\.storage\.local\.set\(\s*\{\s*\[READING_POSITIONS_KEY\]/u, 'positions are stored in chrome.storage.local');
  assert.doesNotMatch(source, /console\.(?:log|info|warn|error|debug)\s*\(/u, 'content never logs page text');

  assert.match(source, /window\.top\s*&&\s*window\.top\s*!==\s*window/u, 'iframes ignore read-page');
});

test('popup exposes "Đọc trang này", resume/restart/clear controls and reads saved positions', () => {
  const html = read('popup.html');
  for (const id of [
    'readPageButton',
    'resumePageButton',
    'restartPageButton',
    'clearPagePositionButton',
    'pageReadHint',
  ]) {
    assert.match(html, new RegExp(`id=["']${id}["']`, 'u'), `popup.html must have #${id}`);
  }
  for (const label of [
    'Đọc trang này',
    'Tiếp tục đọc từ đoạn đã dừng',
    'Đọc từ đầu',
    'Xóa vị trí đã lưu',
  ]) {
    assert.ok(html.includes(label), `popup.html must show "${label}"`);
  }

  const js = read('popup.js');
  assert.match(js, /from\s*['"]\.\/lib\/article\.js['"]/u, 'popup.js shares lib/article.js helpers');
  assert.match(js, /\$\(\s*'readPageButton'\s*\)/u);
  assert.match(js, /\$\(\s*'resumePageButton'\s*\)/u);
  assert.match(js, /\$\(\s*'restartPageButton'\s*\)/u);
  assert.match(js, /\$\(\s*'clearPagePositionButton'\s*\)/u);
  assert.match(js, /action:\s*'read-page'/u, 'popup sends the read-page command');
  assert.match(js, /mode\s*===\s*'resume'/u, 'resume mode is wired');
  assert.match(js, /chrome\.tabs\.sendMessage\(/u, 'popup asks the tab content script to read the page');
  assert.match(js, /frameId:\s*0/u, 'only the top frame reads the page');
  assert.match(js, /READING_POSITIONS_STORAGE_KEY/u, 'popup reads the saved position map from chrome.storage.local');
  assert.match(js, /getSavedPosition\s*\(\s*positionStore\s*,\s*url\s*\)/u);
  assert.match(js, /clearSavedPosition\s*\(/u);
  assert.match(js, /area\s*===\s*'local'[\s\S]{0,200}renderPageReadState\s*\(\s*\)/u, 'popup refreshes resume state on local storage changes');
  assert.doesNotMatch(js, /console\.(?:log|info|warn|error|debug)\s*\(/u, 'popup never logs page text');
});

test('README documents page reading, highlight/fallback, auto-scroll and saved positions', () => {
  const doc = read('README.md');
  assert.match(doc, /Đọc trang này/u);
  assert.match(doc, /Tiếp tục đọc từ đoạn đã dừng/u);
  assert.match(doc, /Đọc từ đầu/u);
  assert.match(doc, /CSS Custom Highlight/u);
  assert.match(doc, /::highlight\(read-aloud-current\)/u);
  assert.match(doc, /fb-reader-highlight-overlay/u);
  assert.match(doc, /pointer-events:\s*none/u);
  assert.match(doc, /shouldScrollIntoView/u);
  assert.match(doc, /20 000 ký tự/u);
  assert.match(doc, /readingPositions/u);
  assert.match(doc, /chrome\.storage\.local/u);
  assert.match(doc, /resolveResumeIndex/u);
  assert.match(doc, /không lưu toàn bộ nội dung trang/iu);
  assert.match(doc, /Không tìm thấy nội dung chính để đọc - hãy bôi đen đoạn văn bản rồi bấm Đọc\./u);
  assert.match(doc, /selection thường không highlight/iu);
});