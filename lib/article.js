// Page/article reading helpers (TEXT2SPEAK-15): pure heuristics for extracting
// the main article content, highlight/scroll decisions and saved reading
// positions keyed by URL (chrome.storage.local).
//
// Everything here is DOM-free and chrome-free so it runs in Node tests and is
// shared with popup.js. content.js is a classic content script and cannot
// import ES modules, so it repeats the same literals/heuristics in its
// `[article-helpers]` block; tests pin the two against each other. Nothing in
// this module logs page text or stores full page content.

/** Safety limits for extracting one page. */
export const ARTICLE_LIMITS = Object.freeze({
  maxChars: 20_000,
  maxBlocks: 500,
  minCandidateChars: 80,
  anchorLength: 60,
});

/** Saved positions are capped so chrome.storage.local cannot grow unbounded. */
export const MAX_SAVED_POSITIONS = 100;

/** chrome.storage.local key holding the URL -> position map. */
export const READING_POSITIONS_STORAGE_KEY = 'readingPositions';

/** CSS Custom Highlight registry name + injected style/overlay ids. */
export const HIGHLIGHT_NAME = 'read-aloud-current';
export const HIGHLIGHT_STYLE_ID = 'fb-reader-highlight-style';
export const HIGHLIGHT_OVERLAY_ID = 'fb-reader-highlight-overlay';

/** Elements that never contain readable article prose. Lowercase tags. */
export const PAGE_NOISE_TAGS = Object.freeze([
  'script',
  'style',
  'noscript',
  'template',
  'iframe',
  'svg',
  'canvas',
  'form',
  'button',
  'select',
  'textarea',
  'input',
  'nav',
  'aside',
  'footer',
  'dialog',
  'menu',
]);

/** ARIA roles that are chrome/boilerplate rather than article content. */
export const PAGE_NOISE_ROLES = Object.freeze([
  'navigation',
  'complementary',
  'contentinfo',
  'banner',
  'search',
  'dialog',
  'menu',
  'menubar',
]);

/** id/class tokens that mark ads, sharing widgets, sidebars, comments, etc. */
export const PAGE_NOISE_TOKEN_PATTERN =
  /(?:^|[\s_-])(?:ad|ads|advert|advertisement|advertising|adsbygoogle|sponsor|sponsored|promo|promotion|banner|newsletter|social|share|sharing|related|recommended|comments?|sidebar|cookie|popup|modal|subscribe|breadcrumb|breadcrumbs|pagination|pager|toolbar|widget)(?:[\s_-]|$)/i;

/** Tags treated as block-level containers when walking the DOM. Lowercase. */
export const PAGE_BLOCK_TAGS = Object.freeze([
  'p',
  'div',
  'section',
  'article',
  'main',
  'header',
  'footer',
  'aside',
  'nav',
  'form',
  'figure',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'li',
  'ul',
  'ol',
  'blockquote',
  'pre',
  'td',
  'th',
  'table',
  'tbody',
  'thead',
  'tr',
  'dd',
  'dt',
  'figcaption',
  'body',
]);

/** Candidate root selector for the "main content" heuristic. */
export const PAGE_CANDIDATE_SELECTOR =
  'article, main, [role="main"], [itemprop="articleBody"], [class*="article"], [class*="content"], [class*="post"], [class*="entry"], [class*="markdown"], [class*="prose"], [id*="article"], [id*="content"], [id*="main"]';

/** Inline style values that hide an element (and its text) from the user. */
export const PAGE_HIDDEN_STYLE_PATTERN = /display\s*:\s*none|visibility\s*:\s*hidden/i;

/** Collapse whitespace/NBSP/newlines into single spaces without dropping words. */
export function normalizeBlockText(value) {
  return String(value ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Cut a block's text to at most `maxChars` characters on a word boundary.
 * Returns `{ text, truncated }`; never splits a word when a boundary exists.
 */
export function truncateBlockText(text, maxChars = ARTICLE_LIMITS.maxChars) {
  const normalized = normalizeBlockText(text);
  const rawLimit = Number(maxChars);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 0;
  if (normalized.length <= limit) return { text: normalized, truncated: false };
  if (limit <= 0) return { text: '', truncated: true };
  const cut = normalized.slice(0, limit);
  const lastSpace = cut.lastIndexOf(' ');
  return { text: (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trim(), truncated: true };
}

/**
 * Character offsets of each segment inside the page text (segments joined by a
 * single newline). Pure so the saved `offset` field is deterministic.
 */
export function computeSegmentOffsets(texts) {
  let offset = 0;
  return (Array.isArray(texts) ? texts : []).map((text) => {
    const current = offset;
    const length = String(text ?? '').length;
    offset = current + length + 1;
    return current;
  });
}

/** Lowercase + collapse whitespace, used for short saved anchors. */
export function normalizeAnchorText(text) {
  return String(text ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Short anchor (first N chars) that identifies a paragraph without storing it. */
export function anchorForText(text, maxLength = ARTICLE_LIMITS.anchorLength) {
  const limit = Number.isFinite(Number(maxLength)) && Number(maxLength) > 0
    ? Math.floor(Number(maxLength))
    : ARTICLE_LIMITS.anchorLength;
  return normalizeAnchorText(text).slice(0, limit).trimEnd();
}

/** Two anchors match when equal or when a long enough prefix is shared. */
export function anchorsMatch(a, b) {
  const left = normalizeAnchorText(a);
  const right = normalizeAnchorText(b);
  if (!left || !right) return false;
  if (left === right) return true;
  const shorter = left.length <= right.length ? left : right;
  const longer = left.length <= right.length ? right : left;
  return shorter.length >= 12 && longer.startsWith(shorter);
}

/**
 * Where a saved position maps to in the current segment list. Matches the
 * anchor first (the page may have shifted), then falls back to the saved
 * index; an unknown anchor starts from the top instead of guessing.
 */
export function resolveResumeIndex(saved, anchors) {
  if (!saved || !Array.isArray(anchors) || anchors.length === 0) return 0;
  const anchor = typeof saved.anchor === 'string' ? saved.anchor : '';
  const index = Number(saved.index);
  if (
    Number.isInteger(index) &&
    index >= 0 &&
    index < anchors.length &&
    anchorsMatch(anchors[index], anchor)
  ) {
    return index;
  }
  if (anchor) {
    for (let position = 0; position < anchors.length; position += 1) {
      if (anchorsMatch(anchors[position], anchor)) return position;
    }
  }
  return 0;
}

/**
 * Normalise a page URL for position storage: http/https only, hash dropped
 * (in-page anchors / #fragments do not change the article), query kept.
 * Returns '' for unsupported URLs (chrome://, file://, ...).
 */
export function normalizePageUrl(rawUrl) {
  const text = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!text) return '';
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  parsed.hash = '';
  return parsed.href;
}

/** Validate one stored entry; returns null when malformed. */
export function getSavedPosition(store, url) {
  const key = normalizePageUrl(url);
  if (!key || !store || typeof store !== 'object' || Array.isArray(store)) return null;
  const entry = store[key];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const index = Number(entry.index);
  const offset = Number(entry.offset);
  if (!Number.isInteger(index) || index < 0) return null;
  if (!Number.isInteger(offset) || offset < 0) return null;
  if (typeof entry.anchor !== 'string') return null;
  const updatedAt = Number(entry.updatedAt);
  return {
    index,
    offset,
    anchor: anchorForText(entry.anchor),
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
  };
}

/** Keep at most `maxEntries` newest positions (updatedAt descending). */
export function prunePositionStore(store, maxEntries = MAX_SAVED_POSITIONS) {
  const entries = Object.entries(store && typeof store === 'object' && !Array.isArray(store) ? store : {})
    .filter(([key, value]) => typeof key === 'string' && key.length > 0 && value && typeof value === 'object');
  entries.sort((a, b) => (Number(b[1].updatedAt) || 0) - (Number(a[1].updatedAt) || 0));
  const limit = Number.isInteger(Number(maxEntries)) && Number(maxEntries) > 0
    ? Number(maxEntries)
    : MAX_SAVED_POSITIONS;
  const result = {};
  for (const [key, value] of entries.slice(0, limit)) result[key] = value;
  return result;
}

/**
 * Return a new store with one position saved. Only index/offset/anchor/
 * updatedAt are written; the anchor is bounded to `anchorLength` chars so the
 * full page content is never stored. Invalid URLs/indices leave the store
 * pruned but unchanged.
 */
export function setSavedPosition(store, url, position, updatedAt = Date.now()) {
  const key = normalizePageUrl(url);
  const base = store && typeof store === 'object' && !Array.isArray(store) ? { ...store } : {};
  if (!key) return prunePositionStore(base);
  const index = Number(position?.index);
  if (!Number.isInteger(index) || index < 0) return prunePositionStore(base);
  const offsetValue = Number(position?.offset ?? 0);
  const offset = Number.isInteger(offsetValue) && offsetValue >= 0 ? offsetValue : 0;
  const stamp = Number(updatedAt);
  base[key] = {
    index,
    offset,
    anchor: anchorForText(position?.anchor),
    updatedAt: Number.isFinite(stamp) ? stamp : Date.now(),
  };
  return prunePositionStore(base);
}

/** Return a new store without the entry for `url`. */
export function clearSavedPosition(store, url) {
  const key = normalizePageUrl(url);
  const base = store && typeof store === 'object' && !Array.isArray(store) ? { ...store } : {};
  if (key && key in base) delete base[key];
  return prunePositionStore(base);
}

// ---------------------------------------------------------------------------
// DOM extraction heuristics (pure descriptor helpers; content.js repeats them)
// ---------------------------------------------------------------------------

export function isNoiseTag(tag) {
  return PAGE_NOISE_TAGS.includes(String(tag ?? '').toLowerCase());
}

export function isNoiseRole(role) {
  return PAGE_NOISE_ROLES.includes(String(role ?? '').toLowerCase());
}

export function isAdLikeText(value) {
  const text = String(value ?? '');
  if (!text) return false;
  return PAGE_NOISE_TOKEN_PATTERN.test(text);
}

/**
 * Pure noise decision for one element descriptor. content.js gathers the
 * same fields from a real DOM node and applies the identical rule.
 */
export function isNoiseElementDescriptor(descriptor) {
  const source = descriptor && typeof descriptor === 'object' ? descriptor : {};
  if (isNoiseTag(source.tag)) return true;
  if (isNoiseRole(source.role)) return true;
  if (source.hidden === true) return true;
  if (String(source.ariaHidden ?? '').toLowerCase() === 'true') return true;
  if (PAGE_HIDDEN_STYLE_PATTERN.test(String(source.style ?? ''))) return true;
  if (isAdLikeText(source.id) || isAdLikeText(source.className)) return true;
  return false;
}

/**
 * Score one candidate main-content root: readable text minus link-heavy
 * navigation, plus paragraph count and semantic tag bonuses. Links count
 * double so a menu wrapper loses to a prose <article>.
 */
export function scoreCandidate(candidate) {
  const source = candidate && typeof candidate === 'object' ? candidate : {};
  const tag = String(source.tag ?? '').toLowerCase();
  const role = String(source.role ?? '').toLowerCase();
  const textLength = Math.max(0, Number(source.textLength) || 0);
  const linkTextLength = Math.max(0, Number(source.linkTextLength) || 0);
  const paragraphCount = Math.max(0, Number(source.paragraphCount) || 0);
  let score = textLength - linkTextLength * 2 + paragraphCount * 20;
  if (tag === 'article') score += 300;
  else if (tag === 'main' || role === 'main') score += 250;
  if (source.hasArticleBody === true) score += 200;
  return Math.max(0, Math.round(score));
}

/**
 * Pick the best candidate index, ignoring candidates shorter than
 * `minCandidateChars` (so a short "related article" card cannot win over the
 * body). Returns -1 when nothing usable was found.
 */
export function pickMainCandidate(candidates) {
  if (!Array.isArray(candidates)) return -1;
  let bestIndex = -1;
  let bestScore = 0;
  candidates.forEach((candidate, index) => {
    if (!candidate || typeof candidate !== 'object') return;
    const textLength = Number(candidate.textLength) || 0;
    if (textLength < ARTICLE_LIMITS.minCandidateChars) return;
    const score = typeof candidate.score === 'number' ? candidate.score : scoreCandidate(candidate);
    if (score > bestScore) {
      bestIndex = index;
      bestScore = score;
    }
  });
  return bestIndex;
}

// ---------------------------------------------------------------------------
// Highlight / auto-scroll decisions
// ---------------------------------------------------------------------------

/** True when the CSS Custom Highlight API is available in `env`. */
export function supportsCssHighlights(env = globalThis) {
  try {
    return Boolean(
      env &&
        env.CSS &&
        env.CSS.highlights &&
        typeof env.Highlight === 'function' &&
        typeof env.CSS.highlights.set === 'function',
    );
  } catch {
    return false;
  }
}

/** Normalise a DOMRect-like object; null when it has no visible area. */
export function usableRect(rect) {
  if (!rect || typeof rect !== 'object') return null;
  const left = Number(rect.left);
  const top = Number(rect.top);
  const rightValue = Number(rect.right);
  const bottomValue = Number(rect.bottom);
  const width = Number.isFinite(Number(rect.width)) ? Number(rect.width) : rightValue - left;
  const height = Number.isFinite(Number(rect.height)) ? Number(rect.height) : bottomValue - top;
  if (![left, top, width, height].every(Number.isFinite)) return null;
  if (width <= 0 || height <= 0) return null;
  return { left, top, width, height, right: left + width, bottom: top + height };
}

/**
 * Auto-scroll only when the current segment is not comfortably inside the
 * viewport (a small margin keeps the active paragraph away from the edges).
 */
export function shouldScrollIntoView(rect, viewport, marginRatio = 0.08) {
  const usable = usableRect(rect);
  if (!usable) return false;
  const viewTop = Number(viewport?.top ?? 0);
  const viewBottom = Number(viewport?.bottom);
  if (!Number.isFinite(viewTop) || !Number.isFinite(viewBottom) || viewBottom <= viewTop) return false;
  const height = viewBottom - viewTop;
  const ratio = Number.isFinite(Number(marginRatio)) ? Math.min(0.4, Math.max(0, Number(marginRatio))) : 0.08;
  const margin = ratio * height;
  const safeTop = viewTop + margin;
  const safeBottom = viewBottom - margin;
  return usable.top < safeTop || usable.bottom > safeBottom;
}
