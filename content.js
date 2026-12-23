(() => {
  // Read Aloud Lite - in-page UI only.
  //
  // All speech happens in the extension (native host -> offscreen document), so
  // this script never blocks the host page: no synthesis, no model loading, no
  // full-page MutationObserver. It only shows two small buttons and forwards
  // messages.

  const READ_BTN_ID = 'fb-reader-btn';
  const CONTROLS_ID = 'fb-reader-controls';
  const PAUSE_BTN_ID = 'fb-reader-pause';
  const STOP_BTN_ID = 'fb-reader-stop';
  const TOAST_ID = 'fb-reader-toast';
  // Keep in sync with MAX_TEXT_LENGTH in lib/constants.js (the exported source of
  // truth): content scripts are not ES modules, so the literal is repeated here.
  // It must match the native host's MAX_TEXT (host/tts_engine.py, 20 000): a
  // longer request is answered `TOO_LONG` (fatal), so the extra text is cut here
  // and the user is told, instead of the read failing.
  const MAX_TEXT_LENGTH = 20_000;
  // Mirrors EXPORT_LIMITS.maxChars in lib/constants.js (content scripts cannot
  // import constants): WAV export sends at most this many characters; the
  // background enforces the same cap again after speech preprocessing.
  const EXPORT_MAX_CHARS = 3000;
  const CONTENT_VERSION = '3.1.0';

  // [article-helpers:start]
  // Self-contained page-reading helpers (TEXT2SPEAK-15): main-content
  // extraction, CSS Custom Highlight + overlay fallback, auto-scroll and the
  // URL/saved-position pure helpers. content.js cannot import lib/article.js
  // (classic content script), so tests extract this block and pin it against
  // lib/article.js.
  const ARTICLE_LIMITS = { maxChars: 20000, maxBlocks: 500, minCandidateChars: 80, anchorLength: 60 };
  const MAX_SAVED_POSITIONS = 100;
  const READING_POSITIONS_KEY = 'readingPositions';
  const HIGHLIGHT_NAME = 'read-aloud-current';
  const HIGHLIGHT_STYLE_ID = 'fb-reader-highlight-style';
  const HIGHLIGHT_OVERLAY_ID = 'fb-reader-highlight-overlay';
  const MAX_HIGHLIGHT_RECTS = 40;
  const PAGE_NOISE_TAGS = [
    'script', 'style', 'noscript', 'template', 'iframe', 'svg', 'canvas', 'form',
    'button', 'select', 'textarea', 'input', 'nav', 'aside', 'footer', 'dialog', 'menu',
  ];
  const PAGE_NOISE_ROLES = [
    'navigation', 'complementary', 'contentinfo', 'banner', 'search', 'dialog', 'menu', 'menubar',
  ];
  const PAGE_NOISE_TOKEN_PATTERN =
    /(?:^|[\s_-])(?:ad|ads|advert|advertisement|advertising|adsbygoogle|sponsor|sponsored|promo|promotion|banner|newsletter|social|share|sharing|related|recommended|comments?|sidebar|cookie|popup|modal|subscribe|breadcrumb|breadcrumbs|pagination|pager|toolbar|widget)(?:[\s_-]|$)/i;
  const PAGE_BLOCK_TAGS = [
    'p', 'div', 'section', 'article', 'main', 'header', 'footer', 'aside', 'nav', 'form',
    'figure', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'ul', 'ol', 'blockquote', 'pre',
    'td', 'th', 'table', 'tbody', 'thead', 'tr', 'dd', 'dt', 'figcaption', 'body',
  ];
  const PAGE_CANDIDATE_SELECTOR =
    'article, main, [role="main"], [itemprop="articleBody"], [class*="article"], [class*="content"], [class*="post"], [class*="entry"], [class*="markdown"], [class*="prose"], [id*="article"], [id*="content"], [id*="main"]';
  const PAGE_HIDDEN_STYLE_PATTERN = /display\s*:\s*none|visibility\s*:\s*hidden/i;

  function normalizeBlockText(value) {
    return String(value ?? '')
      .replace(/\u00a0/g, ' ')
      .replace(/\r\n?/g, '\n')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function truncateBlockText(text, maxChars) {
    const normalized = normalizeBlockText(text);
    const rawLimit = maxChars === undefined ? ARTICLE_LIMITS.maxChars : Number(maxChars);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 0;
    if (normalized.length <= limit) return { text: normalized, truncated: false };
    if (limit <= 0) return { text: '', truncated: true };
    const cut = normalized.slice(0, limit);
    const lastSpace = cut.lastIndexOf(' ');
    return { text: (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trim(), truncated: true };
  }

  function computeSegmentOffsets(texts) {
    let offset = 0;
    return (Array.isArray(texts) ? texts : []).map((text) => {
      const current = offset;
      const length = String(text ?? '').length;
      offset = current + length + 1;
      return current;
    });
  }

  function normalizeAnchorText(text) {
    return String(text ?? '')
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function anchorForText(text, maxLength) {
    const raw = Number(maxLength);
    const limit = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : ARTICLE_LIMITS.anchorLength;
    return normalizeAnchorText(text).slice(0, limit).trimEnd();
  }

  function anchorsMatch(a, b) {
    const left = normalizeAnchorText(a);
    const right = normalizeAnchorText(b);
    if (!left || !right) return false;
    if (left === right) return true;
    const shorter = left.length <= right.length ? left : right;
    const longer = left.length <= right.length ? right : left;
    return shorter.length >= 12 && longer.startsWith(shorter);
  }

  function resolveResumeIndex(saved, anchors) {
    if (!saved || !Array.isArray(anchors) || anchors.length === 0) return 0;
    const anchor = typeof saved.anchor === 'string' ? saved.anchor : '';
    const index = Number(saved.index);
    if (Number.isInteger(index) && index >= 0 && index < anchors.length && anchorsMatch(anchors[index], anchor)) {
      return index;
    }
    if (anchor) {
      for (let position = 0; position < anchors.length; position += 1) {
        if (anchorsMatch(anchors[position], anchor)) return position;
      }
    }
    return 0;
  }

  function normalizePageUrl(rawUrl) {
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

  function prunePositionStore(store, maxEntries) {
    const entries = Object.entries(store && typeof store === 'object' && !Array.isArray(store) ? store : {})
      .filter(([key, value]) => typeof key === 'string' && key.length > 0 && value && typeof value === 'object');
    entries.sort((a, b) => (Number(b[1].updatedAt) || 0) - (Number(a[1].updatedAt) || 0));
    const wanted = Number(maxEntries);
    const limit = Number.isInteger(wanted) && wanted > 0 ? wanted : MAX_SAVED_POSITIONS;
    const result = {};
    for (const [key, value] of entries.slice(0, limit)) result[key] = value;
    return result;
  }

  function isNoiseTag(tag) {
    return PAGE_NOISE_TAGS.includes(String(tag ?? '').toLowerCase());
  }

  function isNoiseRole(role) {
    return PAGE_NOISE_ROLES.includes(String(role ?? '').toLowerCase());
  }

  function isAdLikeText(value) {
    const text = String(value ?? '');
    if (!text) return false;
    return PAGE_NOISE_TOKEN_PATTERN.test(text);
  }

  function isNoiseElementDescriptor(descriptor) {
    const source = descriptor && typeof descriptor === 'object' ? descriptor : {};
    if (isNoiseTag(source.tag)) return true;
    if (isNoiseRole(source.role)) return true;
    if (source.hidden === true) return true;
    if (String(source.ariaHidden ?? '').toLowerCase() === 'true') return true;
    if (PAGE_HIDDEN_STYLE_PATTERN.test(String(source.style ?? ''))) return true;
    if (isAdLikeText(source.id) || isAdLikeText(source.className)) return true;
    return false;
  }

  function scoreCandidate(candidate) {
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

  function pickMainCandidate(candidates) {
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

  function supportsCssHighlights(env) {
    const source = env || {};
    try {
      return Boolean(
        source.CSS &&
          source.CSS.highlights &&
          typeof source.Highlight === 'function' &&
          typeof source.CSS.highlights.set === 'function',
      );
    } catch {
      return false;
    }
  }

  function usableRect(rect) {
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

  function shouldScrollIntoView(rect, viewport, marginRatio) {
    const usable = usableRect(rect);
    if (!usable) return false;
    const viewTop = Number(viewport && viewport.top !== undefined ? viewport.top : 0);
    const viewBottom = Number(viewport && viewport.bottom);
    if (!Number.isFinite(viewTop) || !Number.isFinite(viewBottom) || viewBottom <= viewTop) return false;
    const height = viewBottom - viewTop;
    const rawRatio = Number(marginRatio);
    const ratio = Number.isFinite(rawRatio) ? Math.min(0.4, Math.max(0, rawRatio)) : 0.08;
    const margin = ratio * height;
    const safeTop = viewTop + margin;
    const safeBottom = viewBottom - margin;
    return usable.top < safeTop || usable.bottom > safeBottom;
  }

  function domTagName(el) {
    return String((el && (el.tagName || el.nodeName)) || '').toLowerCase();
  }

  function elementAttr(el, name) {
    try {
      if (!el || typeof el.getAttribute !== 'function') return '';
      const value = el.getAttribute(name);
      return value == null ? '' : String(value);
    } catch {
      return '';
    }
  }

  function elementClassName(el) {
    if (!el) return '';
    if (typeof el.className === 'string') return el.className;
    return elementAttr(el, 'class');
  }

  function isNoiseElement(el) {
    if (!el || el.nodeType !== 1) return false;
    return isNoiseElementDescriptor({
      tag: domTagName(el),
      role: elementAttr(el, 'role'),
      id: String(el.id || elementAttr(el, 'id') || ''),
      className: elementClassName(el),
      hidden: typeof el.hasAttribute === 'function' ? el.hasAttribute('hidden') : false,
      ariaHidden: elementAttr(el, 'aria-hidden'),
      style: elementAttr(el, 'style'),
    });
  }

  function chooseArticleRoot(doc) {
    const body = doc.body || doc.documentElement;
    if (!body) return null;
    let nodes = [];
    try {
      nodes = typeof doc.querySelectorAll === 'function'
        ? Array.from(doc.querySelectorAll(PAGE_CANDIDATE_SELECTOR)).slice(0, 40)
        : [];
    } catch {
      nodes = [];
    }
    const candidates = [];
    for (const el of nodes) {
      if (!el || el.nodeType !== 1 || isNoiseElement(el)) continue;
      const textLength = normalizeBlockText(el.textContent || '').length;
      if (!textLength) continue;
      let linkTextLength = 0;
      try {
        const links = typeof el.querySelectorAll === 'function' ? Array.from(el.querySelectorAll('a')) : [];
        for (const link of links) linkTextLength += normalizeBlockText(link.textContent || '').length;
      } catch {
        linkTextLength = 0;
      }
      let paragraphCount = 0;
      try {
        paragraphCount = typeof el.querySelectorAll === 'function' ? el.querySelectorAll('p').length : 0;
      } catch {
        paragraphCount = 0;
      }
      const candidate = {
        tag: domTagName(el),
        role: elementAttr(el, 'role'),
        textLength,
        linkTextLength,
        paragraphCount,
        hasArticleBody: elementAttr(el, 'itemprop').toLowerCase() === 'articlebody',
      };
      candidate.score = scoreCandidate(candidate);
      candidate.el = el;
      candidates.push(candidate);
    }
    const best = pickMainCandidate(candidates);
    if (best >= 0) return candidates[best].el;
    return body;
  }

  function collectLeafTextParts(el, parts) {
    const nodes = el && el.childNodes ? Array.from(el.childNodes) : [];
    for (const node of nodes) {
      if (!node) continue;
      if (node.nodeType === 3) {
        const value = String(node.nodeValue ?? node.data ?? '');
        if (value) parts.push({ node, text: value });
        continue;
      }
      if (node.nodeType !== 1) continue;
      if (isNoiseElement(node)) continue;
      if (domTagName(node) === 'br') {
        parts.push({ node: null, text: ' ' });
        continue;
      }
      collectLeafTextParts(node, parts);
    }
  }

  function extractMainContent(doc) {
    if (!doc || typeof doc !== 'object') return { segments: [], text: '', truncated: false };
    const root = chooseArticleRoot(doc);
    if (!root) return { segments: [], text: '', truncated: false };
    const segments = [];
    let offsetCursor = 0;
    let truncated = false;

    function addLeafBlock(el) {
      if (!el || truncated) return;
      if (segments.length >= ARTICLE_LIMITS.maxBlocks) {
        truncated = true;
        return;
      }
      const remaining = ARTICLE_LIMITS.maxChars - offsetCursor;
      if (remaining <= 0) {
        truncated = true;
        return;
      }
      const parts = [];
      collectLeafTextParts(el, parts);
      const raw = parts.map((part) => part.text).join('');
      const normalized = normalizeBlockText(raw);
      if (!normalized) return;
      const cut = truncateBlockText(normalized, remaining);
      if (!cut.text) {
        truncated = true;
        return;
      }
      if (cut.truncated) truncated = true;
      const realParts = parts.filter((part) => part.node && part.text.length > 0);
      if (!realParts.length) return;
      const first = realParts[0];
      const last = realParts[realParts.length - 1];
      const offset = offsetCursor;
      segments.push({
        text: cut.text,
        offset,
        anchor: anchorForText(cut.text),
        element: el,
        startNode: first.node,
        startOffset: 0,
        endNode: last.node,
        endOffset: last.text.length,
      });
      offsetCursor = offset + cut.text.length + 1;
    }

    function hasBlockChild(el) {
      const children = el.childNodes || [];
      for (const child of Array.from(children)) {
        if (!child || child.nodeType !== 1) continue;
        if (PAGE_BLOCK_TAGS.includes(domTagName(child))) return true;
      }
      return false;
    }

    function visit(el) {
      if (!el || truncated) return;
      if (el.nodeType !== 1) return;
      if (isNoiseElement(el)) return;
      const tag = domTagName(el);
      if (tag === 'br') return;
      if (!PAGE_BLOCK_TAGS.includes(tag)) {
        for (const child of Array.from(el.childNodes || [])) visit(child);
        return;
      }
      if (hasBlockChild(el)) {
        for (const child of Array.from(el.childNodes || [])) visit(child);
        return;
      }
      addLeafBlock(el);
    }

    visit(root);
    if (!segments.length) addLeafBlock(root);
    const text = segments.map((segment) => segment.text).join('\n');
    return { segments, text, truncated };
  }

  function createSegmentRange(doc, segment) {
    if (!doc || !segment || typeof doc.createRange !== 'function') return null;
    if (!segment.startNode || !segment.endNode) return null;
    try {
      const range = doc.createRange();
      range.setStart(segment.startNode, Number(segment.startOffset) || 0);
      range.setEnd(segment.endNode, Number(segment.endOffset) || 0);
      return range;
    } catch {
      return null;
    }
  }

  let highlightOverlay = null;
  let highlightOverlaySegment = null;
  let highlightOverlayRange = null;

  function injectHighlightStyle(doc) {
    if (!doc || typeof doc.createElement !== 'function' || typeof doc.getElementById !== 'function') return;
    if (doc.getElementById(HIGHLIGHT_STYLE_ID)) return;
    const style = doc.createElement('style');
    style.id = HIGHLIGHT_STYLE_ID;
    style.textContent = `::highlight(${HIGHLIGHT_NAME}) { background-color: rgba(26, 115, 232, 0.28); }`;
    const parent = doc.head || doc.documentElement;
    if (parent && typeof parent.appendChild === 'function') parent.appendChild(style);
  }

  function clearHighlight(options = {}) {
    const doc = options.doc || document;
    const env = options.env || globalThis;
    try {
      if (env && env.CSS && env.CSS.highlights && typeof env.CSS.highlights.delete === 'function') {
        env.CSS.highlights.delete(HIGHLIGHT_NAME);
      }
    } catch {
      // ignore a registry that refuses deletion
    }
    try {
      if (highlightOverlay && typeof highlightOverlay.remove === 'function') highlightOverlay.remove();
      else if (highlightOverlay && highlightOverlay.parentNode) highlightOverlay.parentNode.removeChild(highlightOverlay);
    } catch {
      // ignore an overlay already removed by the page
    }
    highlightOverlay = null;
    highlightOverlaySegment = null;
    highlightOverlayRange = null;
  }

  function segmentClientRects(segment, range) {
    const rects = [];
    try {
      const raw = range && typeof range.getClientRects === 'function' ? Array.from(range.getClientRects()) : [];
      for (const rect of raw) {
        const usable = usableRect(rect);
        if (usable) rects.push(usable);
        if (rects.length >= MAX_HIGHLIGHT_RECTS) break;
      }
    } catch {
      // fall through to the element rect
    }
    if (!rects.length && segment && segment.element && typeof segment.element.getBoundingClientRect === 'function') {
      const fromElement = usableRect(segment.element.getBoundingClientRect());
      if (fromElement) rects.push(fromElement);
    }
    if (!rects.length && range && typeof range.getBoundingClientRect === 'function') {
      try {
        const bounding = usableRect(range.getBoundingClientRect());
        if (bounding) rects.push(bounding);
      } catch {
        // ignore
      }
    }
    return rects;
  }

  function paintHighlightOverlay(rects, doc) {
    const host = doc.documentElement || doc.body;
    if (!host) return;
    if (!highlightOverlay || !highlightOverlay.parentNode) {
      highlightOverlay = doc.createElement('div');
      highlightOverlay.id = HIGHLIGHT_OVERLAY_ID;
      highlightOverlay.style.cssText =
        'position: fixed !important; left: 0 !important; top: 0 !important; width: 0 !important; height: 0 !important; pointer-events: none !important; z-index: 2147483646 !important;';
      host.appendChild(highlightOverlay);
    }
    while (highlightOverlay.firstChild) highlightOverlay.removeChild(highlightOverlay.firstChild);
    for (const rect of rects) {
      const bar = doc.createElement('div');
      bar.style.cssText = `position: fixed !important; left: ${Math.round(rect.left)}px !important; top: ${Math.round(rect.top)}px !important; width: ${Math.round(rect.width)}px !important; height: ${Math.round(rect.height)}px !important; background: rgba(26, 115, 232, 0.28) !important; border-radius: 2px !important; pointer-events: none !important; z-index: 2147483646 !important;`;
      highlightOverlay.appendChild(bar);
    }
  }

  function showHighlightOverlay(segment, range, doc) {
    if (!doc) return 'none';
    const rects = segmentClientRects(segment, range);
    if (!rects.length) return 'none';
    paintHighlightOverlay(rects, doc);
    highlightOverlaySegment = segment;
    highlightOverlayRange = range;
    return 'overlay';
  }

  function positionHighlightOverlay(options = {}) {
    if (!highlightOverlaySegment) return 'none';
    const doc = options.doc || document;
    return showHighlightOverlay(highlightOverlaySegment, highlightOverlayRange, doc);
  }

  function highlightSegment(segment, options = {}) {
    const doc = options.doc || document;
    const env = options.env || globalThis;
    clearHighlight({ doc, env });
    if (!segment) return 'none';
    const range = createSegmentRange(doc, segment);
    if (supportsCssHighlights(env) && range) {
      try {
        injectHighlightStyle(doc);
        const highlight = new env.Highlight(range);
        env.CSS.highlights.set(HIGHLIGHT_NAME, highlight);
        return 'css';
      } catch {
        // fall back to the positioned overlay below
      }
    }
    return showHighlightOverlay(segment, range, doc);
  }

  function scrollSegmentIntoView(segment, options = {}) {
    const doc = options.doc || document;
    const win = options.win || globalThis;
    try {
      if (!segment) return false;
      const elementRect = usableRect(
        segment.element && typeof segment.element.getBoundingClientRect === 'function'
          ? segment.element.getBoundingClientRect()
          : null,
      );
      const range = createSegmentRange(doc, segment);
      const rect = elementRect || segmentClientRects(segment, range)[0] || null;
      if (!rect) return false;
      const viewport = { top: 0, bottom: Number(win && win.innerHeight) || 0 };
      if (!shouldScrollIntoView(rect, viewport)) return false;
      const target = segment.element && typeof segment.element.scrollIntoView === 'function' ? segment.element : null;
      if (target) {
        target.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' });
        return true;
      }
      if (typeof win.scrollTo === 'function') {
        const scrollY = Number(win.scrollY) || 0;
        const targetTop = scrollY + rect.top - Math.max(0, (viewport.bottom - rect.height) / 2);
        win.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  // Click-to-read / read-from-cursor helpers (TEXT2SPEAK-21). Mirrors
  // lib/article.js; content scripts cannot import ES modules, tests pin parity.
  function findSegmentIndexForNode(segments, node) {
    if (!Array.isArray(segments) || !node) return -1;
    let current = node.nodeType === 1 ? node : node.parentNode || null;
    while (current) {
      for (let index = 0; index < segments.length; index += 1) {
        const element = segments[index] && segments[index].element;
        if (!element) continue;
        if (element === current) return index;
        if (typeof element.contains === 'function') {
          try {
            if (element.contains(current)) return index;
          } catch {
            // ignore a foreign node
          }
        }
      }
      current = current.parentNode || null;
    }
    return -1;
  }

  function caretPositionAtPoint(doc, x, y) {
    if (!doc) return null;
    const px = Number(x);
    const py = Number(y);
    if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
    try {
      if (typeof doc.caretRangeFromPoint === 'function') {
        const range = doc.caretRangeFromPoint(px, py);
        if (range && range.startContainer) {
          return { node: range.startContainer, offset: Number(range.startOffset) || 0 };
        }
      }
      if (typeof doc.caretPositionFromPoint === 'function') {
        const position = doc.caretPositionFromPoint(px, py);
        if (position && position.offsetNode) {
          return { node: position.offsetNode, offset: Number(position.offset) || 0 };
        }
      }
    } catch {
      // ignore unsupported/out-of-viewport coordinates
    }
    return null;
  }

  function findSegmentIndexForPosition(segments, position, doc) {
    if (!Array.isArray(segments) || !position || !position.node) return -1;
    const byNode = findSegmentIndexForNode(segments, position.node);
    if (byNode >= 0) return byNode;
    if (!doc || typeof doc.createRange !== 'function') return -1;
    try {
      const point = doc.createRange();
      point.setStart(position.node, Number(position.offset) || 0);
      point.collapse(true);
      for (let index = 0; index < segments.length; index += 1) {
        const range = createSegmentRange(doc, segments[index]);
        if (!range) continue;
        if (typeof range.isPointInRange === 'function') {
          if (range.isPointInRange(position.node, Number(position.offset) || 0)) return index;
          continue;
        }
        if (typeof point.compareBoundaryPoints === 'function' && typeof range.compareBoundaryPoints === 'function') {
          if (point.compareBoundaryPoints(0, range) >= 0 && point.compareBoundaryPoints(3, range) <= 0) {
            return index;
          }
        }
      }
    } catch {
      // ignore malformed ranges
    }
    return -1;
  }

  function selectionStartPosition(win) {
    try {
      const selection = win && typeof win.getSelection === 'function' ? win.getSelection() : null;
      if (!selection || !selection.rangeCount) return null;
      const range = typeof selection.getRangeAt === 'function' ? selection.getRangeAt(0) : null;
      const node = range ? range.startContainer : selection.anchorNode;
      const offset = range ? range.startOffset : selection.anchorOffset;
      if (!node) return null;
      return { node, offset: Number(offset) || 0 };
    } catch {
      return null;
    }
  }

  function resolveCursorSegmentIndex(segments, options = {}) {
    if (!Array.isArray(segments) || segments.length === 0) return -1;
    const doc = options.doc || (typeof document !== 'undefined' ? document : null);
    const win = options.win || (typeof window !== 'undefined' ? window : null);
    if (options.target) {
      const fromTarget = findSegmentIndexForNode(segments, options.target);
      if (fromTarget >= 0) return fromTarget;
    }
    const pointer = options.pointer;
    if (pointer && Number.isFinite(Number(pointer.x)) && Number.isFinite(Number(pointer.y))) {
      const atPoint = caretPositionAtPoint(doc, pointer.x, pointer.y);
      if (atPoint) {
        const fromPoint = findSegmentIndexForPosition(segments, atPoint, doc);
        if (fromPoint >= 0) return fromPoint;
      }
    }
    const selection = selectionStartPosition(win);
    if (selection) {
      const fromSelection = findSegmentIndexForPosition(segments, selection, doc);
      if (fromSelection >= 0) return fromSelection;
    }
    return -1;
  }

  // Double-click sentence/paragraph selection helpers (TEXT2SPEAK-22).
  // Mirrors lib/article.js; content scripts cannot import ES modules.
  const SENTENCE_TERMINATORS = ['.', '!', '?', '\u2026', '\u3002', '\uff01', '\uff1f'];
  const SENTENCE_CLOSERS = ['"', "'", '\u201d', '\u2019', '\u00bb', ')', ']', '}'];
  function isSentenceTerminator(character) {
    return SENTENCE_TERMINATORS.includes(character);
  }
  function isSentenceCloser(character) {
    return SENTENCE_CLOSERS.includes(character);
  }
  function sentenceBoundsAt(text, offset) {
    const source = String(text ?? '');
    const length = source.length;
    if (!length) return { start: 0, end: 0 };
    const rawOffset = Number(offset);
    let index = Number.isFinite(rawOffset) ? Math.floor(rawOffset) : 0;
    index = Math.max(0, Math.min(length, index));
    if (index === length && length > 0) index = length - 1;

    let firstText = 0;
    while (firstText < length && /\s/u.test(source[firstText])) firstText += 1;
    let lastText = length;
    while (lastText > firstText && /\s/u.test(source[lastText - 1])) lastText -= 1;
    if (firstText >= lastText) return { start: 0, end: 0 };
    index = Math.max(firstText, Math.min(lastText - 1, index));

    let end = length;
    let i = index;
    while (i < length) {
      if (isSentenceTerminator(source[i])) {
        let j = i + 1;
        while (j < length && isSentenceTerminator(source[j])) j += 1;
        while (j < length && isSentenceCloser(source[j])) j += 1;
        if (j >= length || /\s/u.test(source[j])) {
          end = j;
          break;
        }
        i = j;
        continue;
      }
      i += 1;
    }

    let start = 0;
    let k = Math.min(index, end) - 1;
    while (k >= 0) {
      if (isSentenceTerminator(source[k])) {
        let runStart = k;
        while (runStart > 0 && isSentenceTerminator(source[runStart - 1])) runStart -= 1;
        let runEnd = k + 1;
        while (runEnd < length && isSentenceTerminator(source[runEnd])) runEnd += 1;
        while (runEnd < length && isSentenceCloser(source[runEnd])) runEnd += 1;
        if (runEnd >= length || /\s/u.test(source[runEnd])) {
          start = runEnd;
          break;
        }
        k = runStart - 1;
        continue;
      }
      k -= 1;
    }

    while (start < end && /\s/u.test(source[start])) start += 1;
    while (end > start && /\s/u.test(source[end - 1])) end -= 1;
    return { start, end };
  }
  function textOffsetForPosition(parts, position) {
    if (!Array.isArray(parts) || !parts.length || !position || !position.node) return -1;
    let cursor = 0;
    for (const part of parts) {
      const partText = String(part?.text ?? '');
      if (part?.node === position.node) {
        const raw = Number(position.offset);
        const local = Number.isFinite(raw) ? Math.max(0, Math.min(partText.length, Math.floor(raw))) : 0;
        return cursor + local;
      }
      cursor += partText.length;
    }
    return -1;
  }
  function textPositionAtOffset(parts, offset) {
    if (!Array.isArray(parts) || !parts.length) return null;
    let total = 0;
    for (const part of parts) total += String(part?.text ?? '').length;
    if (!total) return null;
    const raw = Number(offset);
    const target = Number.isFinite(raw) ? Math.max(0, Math.min(total, Math.floor(raw))) : 0;
    let cursor = 0;
    let lastReal = null;
    let snapToNext = false;
    for (const part of parts) {
      const partText = String(part?.text ?? '');
      const node = part?.node || null;
      if (!node) {
        if (partText.length > 0 && target >= cursor && target < cursor + partText.length) snapToNext = true;
        cursor += partText.length;
        continue;
      }
      if (snapToNext) return { node, offset: 0 };
      if (target >= cursor && target < cursor + partText.length) {
        return { node, offset: target - cursor };
      }
      lastReal = { node, offset: partText.length };
      cursor += partText.length;
    }
    return lastReal;
  }
  function textRangePositionsAtSpan(parts, span) {
    if (!span) return null;
    const start = textPositionAtOffset(parts, span.start);
    const end = textPositionAtOffset(parts, span.end);
    if (!start || !end) return null;
    return {
      startNode: start.node,
      startOffset: start.offset,
      endNode: end.node,
      endOffset: end.offset,
    };
  }
  // [article-helpers:end]

  // On an extension reload Chrome does not re-run content scripts in existing
  // tabs, but a repeated manual injection can happen. Removing the previous
  // instance first keeps exactly one button and one set of listeners per frame.
  try {
    globalThis.__readAloudLite?.teardown?.();
  } catch {
    // ignore a foreign/old instance
  }

  let readButton = null;
  let controlsBar = null;
  let pauseButton = null;
  let stopButton = null;
  let toastElement = null;
  let toastTimer = 0;
  let repinTimer = 0;
  let speaking = false;
  // Last click/cursor coordinates inside the page (TEXT2SPEAK-21), used by
  // "Đọc từ con trỏ" to resolve the caret via caretRangeFromPoint.
  let lastPointer = { x: NaN, y: NaN };
  // 'idle' | 'playing' | 'paused' - mirrors the offscreen playback state.
  let playbackState = 'idle';
  // Settings are cached at load and kept in sync, so the `mouseup` hot path needs
  // no storage round trip.
  let enabled = true;
  let engine = 'auto';

  const WARM_THROTTLE_MS = 3000;
  let lastWarmAt = 0;

  // Context-menu enablement: report selection presence to the background.
  // Literal message type 'tts/selection' matches CONTEXT_MSG.SELECTION in
  // lib/constants.js (content scripts cannot import ES modules).
  let lastReportedSelection = null;
  let selectionReportTimer = 0;
  const SELECTION_REPORT_MS = 150;

  const listeners = [];
  function listen(target, type, handler, options) {
    target.addEventListener(type, handler, options);
    listeners.push([target, type, handler, options]);
  }

  chrome.storage.sync
    .get({ isEnabled: true, engine: 'auto' })
    .then((value) => {
      enabled = value.isEnabled !== false;
      engine = value.engine || 'auto';
    })
    .catch(() => {});
  const onStorageChanged = (changes, area) => {
    if (area !== 'sync') return;
    if (changes.isEnabled) enabled = changes.isEnabled.newValue !== false;
    if (changes.engine) engine = changes.engine.newValue || 'auto';
  };
  chrome.storage.onChanged.addListener(onStorageChanged);
  listeners.push([chrome.storage.onChanged, 'onChanged', onStorageChanged]);

  // The audio document can be closed by Chrome; the host and its ~600–900 MB
  // stay warm while preload is on because the service worker holds the native
  // port. Warming while the user is still selecting text means the Read click
  // usually finds the host (and its loaded model) already warm, instead of
  // paying the cold start.
  //
  // Literal type instead of MSG.WARM: content scripts are not ES modules and
  // cannot import lib/constants.js ('tts/warm' is the value defined there).
  function warmNeural() {
    if (!enabled || engine === 'system') return;
    const now = Date.now();
    if (now - lastWarmAt < WARM_THROTTLE_MS) return;
    lastWarmAt = now;
    chrome.runtime.sendMessage({ target: 'background', type: 'tts/warm' }).catch(() => {});
  }

  const isOwnElement = (element) =>
    element instanceof Element &&
    [READ_BTN_ID, CONTROLS_ID, PAUSE_BTN_ID, STOP_BTN_ID, TOAST_ID].includes(element.id);

  // Cut on a word boundary so the last spoken word is still a word. Only the
  // truncation *fact* is recorded here: a `keyup` selection check must not toast,
  // so startReading() shows the message once a read actually starts.
  //
  // Punctuation AND line breaks survive normalization: the host turns a comma
  // into a ~150 ms pause, `.?!…` into ~420 ms and a newline into ~600 ms, so
  // collapsing newlines here would flatten real paragraph pauses.
  let lastSelectionTruncated = false;
  const selectedText = () => {
    const selection = window.getSelection?.();
    const raw = String(selection ?? '')
      .replace(/\u00a0/g, ' ')
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+/g, ' ')
      .replace(/ ?\n[ \t]*(?:\n[ \t]*)+/g, '\n')
      .replace(/^[\s]+|[\s]+$/g, '');
    lastSelectionTruncated = raw.length > MAX_TEXT_LENGTH;
    if (!lastSelectionTruncated) return raw;

    const cut = raw.slice(0, MAX_TEXT_LENGTH);
    const lastSpace = cut.lastIndexOf(' ');
    return (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trim();
  };

  // Normalise text that did not come from window.getSelection(): clipboard
  // text, or a context-menu selection snapshot sent by the background. Same
  // punctuation/newline rules and the same 20 000-character cut as selectedText.
  const normaliseRawText = (text) => {
    const raw = String(text ?? '')
      .replace(/\u00a0/g, ' ')
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+/g, ' ')
      .replace(/ ?\n[ \t]*(?:\n[ \t]*)+/g, '\n')
      .replace(/^[\s]+|[\s]+$/g, '');
    lastSelectionTruncated = raw.length > MAX_TEXT_LENGTH;
    if (!lastSelectionTruncated) return raw;

    const cut = raw.slice(0, MAX_TEXT_LENGTH);
    const lastSpace = cut.lastIndexOf(' ');
    return (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trim();
  };

  // Normalise + trim text for WAV export and cut it at a word boundary to
  // EXPORT_MAX_CHARS. Only the truncation fact is returned; no text is logged.
  function limitExportText(text) {
    const raw = String(text ?? '')
      .replace(/\u00a0/g, ' ')
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+/g, ' ')
      .replace(/ ?\n[ \t]*(?:\n[ \t]*)+/g, '\n')
      .replace(/^[\s]+|[\s]+$/g, '');
    if (raw.length <= EXPORT_MAX_CHARS) return { text: raw, truncated: false };
    const cut = raw.slice(0, EXPORT_MAX_CHARS);
    const lastSpace = cut.lastIndexOf(' ');
    return { text: (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trim(), truncated: true };
  }

  // Ask the background to synthesize `text` through the native host and save
  // one WAV file. `tts/export` is EXPORT_MSG.START in lib/constants.js.
  async function exportWav(text) {
    const payload = String(text ?? '').trim();
    if (!payload) return;
    try {
      const response = await chrome.runtime.sendMessage({
        target: 'background',
        type: 'tts/export',
        text: payload,
      });
      if (response?.ok === false) {
        showToast(response.error || 'Không xuất được tệp WAV.', 6000);
      } else if (response?.ok) {
        showToast('Đang tạo tệp WAV…', 2500);
      }
    } catch (error) {
      showToast(`Không kết nối được extension: ${error?.message || error}`, 5000);
    }
  }

  function selectionPresence() {
    const selection = window.getSelection?.();
    if (!selection || selection.isCollapsed) return false;
    return String(selection).trim().length > 0;
  }

  function reportSelectionState() {
    const hasSelection = selectionPresence();
    if (hasSelection === lastReportedSelection) return;
    lastReportedSelection = hasSelection;
    chrome.runtime
      .sendMessage({ target: 'background', type: 'tts/selection', hasSelection })
      .catch(() => {});
  }

  function scheduleSelectionReport() {
    if (selectionReportTimer) return;
    selectionReportTimer = setTimeout(() => {
      selectionReportTimer = 0;
      reportSelectionState();
    }, SELECTION_REPORT_MS);
  }

  // ---------------------------------------------------------------------------
  // Floating buttons
  // ---------------------------------------------------------------------------

  function removeButton(button) {
    if (button?.parentNode) button.remove();
    return null;
  }

  function dismissReadButton() {
    readButton = removeButton(readButton);
  }

  function dismissToast() {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = 0;
    }
    if (toastElement?.parentNode) toastElement.remove();
    toastElement = null;
  }

  function showToast(text, duration = 4000) {
    if (!text) return;
    // Reuse the node: status events can arrive a few times per second and
    // replacing the element each time re-parses the inline style every time.
    if (!toastElement?.parentNode) {
      toastElement = document.createElement('div');
      toastElement.id = TOAST_ID;
      toastElement.style.cssText = `
      position: fixed !important; left: 50% !important; top: 16px !important;
      transform: translateX(-50%) !important; z-index: 2147483647 !important;
      padding: 8px 14px !important; background: #202124 !important; color: #fff !important;
      border-radius: 6px !important; font: 13px/1.4 system-ui, sans-serif !important;
      box-shadow: 0 4px 14px rgba(0,0,0,0.35) !important; max-width: 70vw !important;
      pointer-events: none !important;
    `;
      document.documentElement.appendChild(toastElement);
    }
    if (toastElement.textContent !== text) toastElement.textContent = text;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(dismissToast, duration);
  }

  function showReadButton(x, y, text) {
    dismissReadButton();

    const button = document.createElement('button');
    button.id = READ_BTN_ID;
    button.textContent = '🔊 Đọc';
    button.style.cssText = `
      position: fixed !important; z-index: 2147483647 !important; display: block !important;
      padding: 4px 12px !important; background: #1a73e8 !important; color: #fff !important;
      border: none !important; border-radius: 4px !important; cursor: pointer !important;
      font: bold 13px/1.3 system-ui, sans-serif !important;
      box-shadow: 0 2px 6px rgba(0,0,0,0.3) !important;
    `;

    const left = Math.max(4, Math.min(window.innerWidth - 90, x));
    const top = Math.min(window.innerHeight - 40, Math.max(4, y + 14));
    button.style.left = `${left}px`;
    button.style.top = `${top}px`;

    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      dismissReadButton();
      startReading(text);
    });

    document.documentElement.appendChild(button);
    readButton = button;
  }

  function makeControlButton(id, label, background, onClick) {
    const button = document.createElement('button');
    button.id = id;
    button.textContent = label;
    button.style.cssText = `
      position: static !important; display: block !important;
      padding: 8px 14px !important; background: ${background} !important; color: #fff !important;
      border: none !important; border-radius: 6px !important; cursor: pointer !important;
      font: bold 14px/1.3 system-ui, sans-serif !important;
      box-shadow: 0 4px 12px rgba(0,0,0,0.3) !important;
    `;
    // Keep the page selection alive when the user clicks the floating bar.
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      event.preventDefault();
      onClick();
    });
    return button;
  }

  function showControls() {
    if (!controlsBar) {
      controlsBar = document.createElement('div');
      controlsBar.id = CONTROLS_ID;
      controlsBar.style.cssText = `
        position: fixed !important; bottom: 20px !important; right: 20px !important;
        z-index: 2147483647 !important; display: flex !important; gap: 8px !important;
        align-items: center !important;
      `;
      controlsBar.addEventListener('mousedown', (event) => event.preventDefault());
      controlsBar.addEventListener('click', (event) => event.stopPropagation());
      pauseButton = makeControlButton(PAUSE_BTN_ID, '⏸ Tạm dừng', '#1a73e8', togglePause);
      stopButton = makeControlButton(STOP_BTN_ID, '⏹ Dừng', '#d93025', stopReading);
      controlsBar.appendChild(pauseButton);
      controlsBar.appendChild(stopButton);
    }
    if (pauseButton) pauseButton.textContent = playbackState === 'paused' ? '▶ Tiếp tục' : '⏸ Tạm dừng';
    if (!controlsBar.parentNode) document.documentElement.appendChild(controlsBar);
  }

  function hideControls() {
    if (controlsBar?.parentNode) controlsBar.remove();
    controlsBar = null;
    pauseButton = null;
    stopButton = null;
  }

  // SPA pages may wipe injected nodes. A light interval - only while speaking -
  // re-attaches the floating controls instead of observing the whole document.
  function startRepinLoop() {
    stopRepinLoop();
    repinTimer = setInterval(() => {
      if (!speaking) return;
      if (!document.getElementById(CONTROLS_ID) || !document.getElementById(STOP_BTN_ID)) {
        hideControls();
        showControls();
      }
    }, 1500);
  }

  function stopRepinLoop() {
    if (repinTimer) {
      clearInterval(repinTimer);
      repinTimer = 0;
    }
  }

  // ---------------------------------------------------------------------------
  // Speech control
  // ---------------------------------------------------------------------------

  // Keep in sync with SPEAK_WATCHDOG_MS in lib/constants.js: content scripts are
  // not modules, so the value is repeated here (a test asserts the equality).
  // It is deliberately below the native host's 120 s first-frame deadline
  // (SENTENCE_TIMEOUT_S / LOAD_GUARD_S): the first click may wait for the 581 MB
  // model load, and the offscreen document sends an `alive` pulse every 5 s so a
  // healthy load keeps re-arming this.
  const SPEAK_WATCHDOG_MS = 35000;
  let watchdogTimer = 0;

  // A dead engine (host crash, stalled model load) would otherwise leave the
  // stop button up forever with no audio. Paused reads are not watched: the
  // user deliberately stopped the clock.
  function armWatchdog() {
    clearWatchdog();
    if (!speaking || playbackState === 'paused') return;
    watchdogTimer = setTimeout(() => {
      watchdogTimer = 0;
      if (!speaking) return;
      // Hiding the UI is not enough: a Speak still parked on the engine is not
      // stale yet and would start audio after the watchdog window with no stop
      // button and no Esc. stopReading() sends tts/stop, which bumps the offscreen
      // request generation, so that parked Speak becomes stale and cannot play.
      stopReading();
      showToast('Không nhận được phản hồi từ bộ đọc; đã dừng. Thử lại.', 6000);
    }, SPEAK_WATCHDOG_MS);
  }

  function clearWatchdog() {
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = 0;
    }
  }

  function applyPlaybackState(next) {
    playbackState = next === 'paused' ? 'paused' : next === 'playing' ? 'playing' : 'idle';
    if (pauseButton) pauseButton.textContent = playbackState === 'paused' ? '▶ Tiếp tục' : '⏸ Tạm dừng';
    if (!speaking) return;
    if (playbackState === 'paused') clearWatchdog();
    else if (playbackState === 'playing') armWatchdog();
  }

  function togglePause() {
    if (!speaking) return;
    // Literal message types: content scripts are not ES modules and cannot
    // import lib/constants.js ('tts/pause' / 'tts/resume' there).
    const type = playbackState === 'paused' ? 'tts/resume' : 'tts/pause';
    chrome.runtime
      .sendMessage({ target: 'background', type })
      .then((response) => {
        if (!speaking) return;
        if (response?.ok === false) {
          showToast(response.error || 'Không đổi được trạng thái phát.', 4000);
          return;
        }
        if (response?.state === 'paused' || response?.state === 'playing') {
          applyPlaybackState(response.state);
        }
      })
      .catch((error) => {
        showToast(`Không đổi được trạng thái phát: ${error?.message || error}`, 4000);
      });
  }

  // ---------------------------------------------------------------------------
  // Page reading (extract main content -> speak segment by segment)
  // ---------------------------------------------------------------------------
  // Each extracted block (paragraph/heading/list item) is spoken with the same
  // `tts/speak` pipeline, one request at a time, so the active paragraph is
  // known exactly for highlighting, auto-scroll and saved position. Pause,
  // resume and stop stay the shared playback controls.
  let pageSession = null;
  let pageSessionSeq = 0;

  function readingPositionStoreFrom(value) {
    const store = value && typeof value === 'object' ? value[READING_POSITIONS_KEY] : null;
    return store && typeof store === 'object' && !Array.isArray(store) ? store : {};
  }

  function readReadingPositions() {
    try {
      return chrome.storage.local
        .get(READING_POSITIONS_KEY)
        .then((value) => readingPositionStoreFrom(value))
        .catch(() => ({}));
    } catch {
      return Promise.resolve({});
    }
  }

  async function persistPagePosition(session, segment) {
    if (!session || !session.url || !segment) return;
    if (normalizePageUrl(location.href) !== session.url) return;
    try {
      const store = await readReadingPositions();
      const next = {
        ...store,
        [session.url]: {
          index: session.index,
          offset: segment.offset,
          anchor: segment.anchor,
          updatedAt: Date.now(),
        },
      };
      await chrome.storage.local.set({
        [READING_POSITIONS_KEY]: prunePositionStore(next, MAX_SAVED_POSITIONS),
      });
    } catch {
      // Saving the position is best effort.
    }
  }

  async function clearSavedPagePosition(url) {
    if (!url) return;
    try {
      const store = await readReadingPositions();
      if (!(url in store)) return;
      const next = { ...store };
      delete next[url];
      await chrome.storage.local.set({
        [READING_POSITIONS_KEY]: prunePositionStore(next, MAX_SAVED_POSITIONS),
      });
    } catch {
      // ignore
    }
  }

  function readSavedPagePosition(url) {
    if (!url) return Promise.resolve(null);
    return readReadingPositions().then((store) => {
      const entry = store[url];
      return entry && typeof entry === 'object' ? entry : null;
    });
  }

  function endPageSession() {
    pageSession = null;
    pageSessionSeq += 1;
    try {
      clearHighlight();
    } catch {
      // ignore
    }
  }

  function speakPageSegment() {
    const session = pageSession;
    if (!session || !speaking) return;
    const segment = session.segments[session.index];
    if (!segment) {
      finishSpeaking();
      return;
    }
    highlightSegment(segment);
    scrollSegmentIntoView(segment);
    persistPagePosition(session, segment);
    applyPlaybackState('playing');
    armWatchdog();

    chrome.runtime
      .sendMessage({ target: 'background', type: 'tts/speak', text: segment.text })
      .then((response) => {
        if (!response || !speaking || pageSession !== session) return;
        if (response.ok === false) {
          finishSpeaking();
          showToast(response.error || 'Không đọc được văn bản này.', 5000);
        }
      })
      .catch((error) => {
        if (!speaking || pageSession !== session) return;
        finishSpeaking();
        showToast(`Không kết nối được extension: ${error?.message || error}`, 5000);
      });
  }

  function advancePageSession() {
    const session = pageSession;
    if (!session || !speaking) return;
    if (session.index + 1 >= session.segments.length) {
      const url = session.url;
      finishSpeaking();
      clearSavedPagePosition(url);
      return;
    }
    session.index += 1;
    speakPageSegment();
  }

  function startPageReading(mode = 'start', startIndex = null) {
    endPageSession();
    const seq = pageSessionSeq;
    let extracted;
    try {
      extracted = extractMainContent(document);
    } catch (error) {
      showToast(`Không đọc được nội dung trang: ${error?.message || error}`, 5000);
      return;
    }
    if (!extracted || !extracted.segments || !extracted.segments.length) {
      showToast('Không tìm thấy nội dung chính để đọc - hãy bôi đen đoạn văn bản rồi bấm Đọc.', 5000);
      return;
    }
    const url = normalizePageUrl(location.href);
    const begin = (startIndex) => {
      if (seq !== pageSessionSeq) return;
      const total = extracted.segments.length;
      const wanted = Number(startIndex);
      const safeIndex = Number.isInteger(wanted) && wanted >= 0 && wanted < total ? wanted : 0;
      pageSession = {
        segments: extracted.segments,
        index: safeIndex,
        url,
      };
      speaking = true;
      playbackState = 'playing';
      showControls();
      startRepinLoop();
      if (extracted.truncated) {
        showToast(
          `Nội dung trang dài hơn ${ARTICLE_LIMITS.maxChars.toLocaleString('vi-VN')} ký tự - chỉ đọc phần đầu.`,
          5000,
        );
      }
      speakPageSegment();
    };
    if (mode === 'resume' && url) {
      readSavedPagePosition(url)
        .then((saved) => begin(resolveResumeIndex(saved, extracted.segments.map((segment) => segment.anchor))))
        .catch(() => begin(0));
      return;
    }
    if (mode === 'start' && Number.isInteger(Number(startIndex)) && startIndex !== null) {
      begin(Number(startIndex));
      return;
    }
    begin(0);
  }

  // Jump the active page read to another extracted segment. Offscreen's
  // handleSpeak silently cancels the previous utterance and bumping the
  // session makes stale callbacks no-ops; speakPageSegment() clears/replaces
  // the highlight and persists the new saved position.
  function jumpToPageSegment(index) {
    const session = pageSession;
    if (!session || !speaking) return false;
    const total = session.segments.length;
    const target = Number(index);
    if (!Number.isInteger(target) || target < 0 || target >= total) return false;
    session.index = target;
    dismissReadButton();
    dismissToast();
    speakPageSegment();
    return true;
  }

  // "Đọc từ con trỏ": read from the caret/selection position in the page.
  // Falls back to the currently selected text when the cursor is outside the
  // extracted article content.
  function readFromCursor() {
    let extracted;
    try {
      extracted = extractMainContent(document);
    } catch (error) {
      showToast(`Không đọc được nội dung trang: ${error?.message || error}`, 5000);
      return false;
    }
    const segments = extracted && Array.isArray(extracted.segments) ? extracted.segments : [];
    if (segments.length) {
      const index = resolveCursorSegmentIndex(segments, {
        doc: document,
        win: window,
        pointer: lastPointer,
      });
      if (index >= 0) {
        startPageReading('start', index);
        return true;
      }
    }
    const fallback = selectedText();
    if (fallback) {
      startReading(fallback);
      return true;
    }
    showToast('Không tìm thấy vị trí con trỏ trong nội dung trang - hãy click vào đoạn văn hoặc bôi đen văn bản.', 5000);
    return false;
  }

  function startReading(text) {
    // Selection/clipboard reads never keep the page highlight or page session.
    endPageSession();
    // selectedText() already cut the text; tell the user now that a read starts.
    if (lastSelectionTruncated) {
      showToast(`Đoạn chọn dài hơn ${MAX_TEXT_LENGTH.toLocaleString('vi-VN')} ký tự - chỉ đọc phần đầu.`, 5000);
    }
    speaking = true;
    applyPlaybackState('playing');
    showControls();
    startRepinLoop();
    armWatchdog();

    chrome.runtime
      .sendMessage({ target: 'background', type: 'tts/speak', text })
      .then((response) => {
        if (!response) return;
        if (response.ok === false) {
          finishSpeaking();
          showToast(response.error || 'Không đọc được văn bản này.', 5000);
        }
      })
      .catch((error) => {
        finishSpeaking();
        showToast(`Không kết nối được extension: ${error?.message || error}`, 5000);
      });
  }

  function stopReading() {
    speaking = false;
    playbackState = 'idle';
    clearWatchdog();
    hideControls();
    stopRepinLoop();
    endPageSession();
    chrome.runtime.sendMessage({ target: 'background', type: 'tts/stop' }).catch(() => {});
  }

  function finishSpeaking() {
    speaking = false;
    playbackState = 'idle';
    clearWatchdog();
    hideControls();
    stopRepinLoop();
    dismissToast();
    endPageSession();
  }

  // ---------------------------------------------------------------------------
  // Event wiring
  // ---------------------------------------------------------------------------

  function rememberPointer(event) {
    const x = Number(event?.clientX);
    const y = Number(event?.clientY);
    if (Number.isFinite(x) && Number.isFinite(y)) lastPointer = { x, y };
  }

  const INTERACTIVE_CLICK_TAGS = [
    'a', 'button', 'input', 'select', 'textarea', 'label', 'summary', 'details', 'video', 'audio',
  ];

  // In reading mode a click on a paragraph jumps the read there, but links and
  // form controls keep their normal behaviour so navigation still works.
  function isInteractiveClickTarget(target) {
    let node = target && target.nodeType === 1 ? target : target && target.parentNode;
    while (node && node.nodeType === 1) {
      if (INTERACTIVE_CLICK_TAGS.includes(domTagName(node))) return true;
      if (node.isContentEditable === true || elementAttr(node, 'contenteditable') === 'true') return true;
      node = node.parentNode || null;
    }
    return false;
  }

  // "Đọc từ đây": only while a page read is active. Outside reading mode this
  // listener does nothing, so ordinary page clicks are untouched.
  function onPageClick(event) {
    const session = pageSession;
    if (!session || !speaking) return;
    if (isOwnElement(event.target)) return;
    if (isInteractiveClickTarget(event.target)) return;
    const index = resolveCursorSegmentIndex(session.segments, {
      doc: document,
      win: window,
      target: event.target,
      pointer: { x: event.clientX, y: event.clientY },
    });
    if (index < 0) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    if (typeof event.stopPropagation === 'function') event.stopPropagation();
    if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
    jumpToPageSegment(index);
  }

  // Double-click a sentence/paragraph: select the whole sentence (or the whole
  // paragraph when it has no sentence punctuation) and show the existing read
  // button. The read pipeline itself is untouched (no auto-start on dblclick).
  function findTextBlock(node) {
    let current = node && node.nodeType === 3 ? node.parentNode : node;
    while (current && current.nodeType === 1) {
      if (PAGE_BLOCK_TAGS.includes(domTagName(current))) return current;
      current = current.parentNode || null;
    }
    return null;
  }

  function doubleClickTextPosition(event) {
    const atPoint = caretPositionAtPoint(document, event.clientX, event.clientY);
    if (atPoint && atPoint.node && atPoint.node.nodeType === 3) return atPoint;
    const selection = window.getSelection?.();
    if (selection && selection.isCollapsed === false) {
      const start = selectionStartPosition(window);
      if (start && start.node && start.node.nodeType === 3) return start;
    }
    if (event.target && event.target.nodeType === 3) {
      return { node: event.target, offset: Number(event.targetOffset) || 0 };
    }
    return atPoint && atPoint.node ? atPoint : null;
  }

  function applyRangeSelection(range) {
    try {
      const selection = window.getSelection?.();
      if (!selection) return false;
      selection.removeAllRanges();
      selection.addRange(range);
      return true;
    } catch {
      return false;
    }
  }

  function selectSentenceOrParagraph(event) {
    const position = doubleClickTextPosition(event);
    if (!position) return false;
    const block = findTextBlock(position.node) || (event.target ? findTextBlock(event.target) : null);
    if (!block) return false;
    const parts = [];
    collectLeafTextParts(block, parts);
    const fullText = parts.map((part) => part.text).join('');
    if (!fullText.trim()) return false;
    const offset = textOffsetForPosition(parts, position);
    const span = offset >= 0 ? sentenceBoundsAt(fullText, offset) : { start: 0, end: fullText.length };
    const endpoints = textRangePositionsAtSpan(parts, span);
    if (!endpoints) return false;
    let range;
    try {
      range = document.createRange();
      range.setStart(endpoints.startNode, endpoints.startOffset);
      range.setEnd(endpoints.endNode, endpoints.endOffset);
    } catch {
      return false;
    }
    return applyRangeSelection(range);
  }

  function onDoubleClick(event) {
    if (!enabled) return;
    if (isOwnElement(event.target)) return;
    if (isInteractiveClickTarget(event.target)) return;
    if (!selectSentenceOrParagraph(event)) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    reportSelectionState();
    const text = selectedText();
    if (!text) {
      dismissReadButton();
      return;
    }
    warmNeural();
    showReadButton(event.clientX, event.clientY, text);
  }

  function onMouseUp(event) {
    rememberPointer(event);
    if (isOwnElement(event.target)) return;

    const text = selectedText();
    reportSelectionState();
    if (!text) {
      dismissReadButton();
      return;
    }

    if (!enabled) return;

    warmNeural();
    showReadButton(event.clientX, event.clientY, text);
  }

  // Keyboard selections (Shift+arrows, Ctrl+A) never fire `mouseup`.
  function onKeyUp(event) {
    if (isOwnElement(event.target)) return;
    reportSelectionState();
    // Cheap O(1) guard against running the whitespace normaliser on every key.
    if (window.getSelection?.()?.isCollapsed !== false) return;
    if (!selectedText()) return;
    warmNeural();
  }

  function onMouseDown(event) {
    rememberPointer(event);
    if (!isOwnElement(event.target)) dismissReadButton();
  }

  function onKeyDown(event) {
    if (event.key !== 'Escape') return;
    dismissReadButton();
    if (speaking) stopReading();
  }

  const onScroll = () => {
    dismissReadButton();
    positionHighlightOverlay();
  };
  const onResize = () => positionHighlightOverlay();
  const onSelectionChange = () => scheduleSelectionReport();

  listen(document, 'mouseup', onMouseUp, true);
  listen(document, 'keyup', onKeyUp, true);
  listen(document, 'mousedown', onMouseDown, true);
  listen(document, 'click', onPageClick, true);
  listen(document, 'dblclick', onDoubleClick, true);
  listen(document, 'keydown', onKeyDown, true);
  listen(document, 'selectionchange', onSelectionChange);
  listen(window, 'scroll', onScroll, { passive: true });
  listen(window, 'resize', onResize, { passive: true });

  // Commands from the background (context menu / global shortcuts). Read
  // actions call startReading(), the same MSG.SPEAK pipeline as the floating
  // button; pause/resume/stop are kept as local actions for completeness.
  function handleCommand(message) {
    const action = message.action;
    if (action === 'read-selection') {
      const text = selectedText() || normaliseRawText(message.text);
      if (!text) {
        showToast('Chưa có đoạn văn bản nào được chọn.', 4000);
        return;
      }
      startReading(text);
      return;
    }
    if (action === 'read-text' || action === 'read-clipboard') {
      const text = normaliseRawText(message.text);
      if (!text) {
        showToast('Clipboard trống - hãy sao chép văn bản trước khi đọc.', 4000);
        return;
      }
      startReading(text);
      return;
    }
    if (action === 'toggle-pause') {
      togglePause();
      return;
    }
    if (action === 'stop') {
      stopReading();
      return;
    }
    if (action === 'read-page') {
      // Only the top frame extracts and reads the page; iframes stay quiet.
      if (typeof window !== 'undefined' && window.top && window.top !== window) return;
      startPageReading(message.mode === 'resume' ? 'resume' : 'start');
      return;
    }
    if (action === 'read-from-cursor') {
      // Only the top frame resolves the caret/selection; iframes stay quiet.
      if (typeof window !== 'undefined' && window.top && window.top !== window) return;
      readFromCursor();
      return;
    }
    if (action === 'export-selection') {
      const text = selectedText() || normaliseRawText(message.text);
      if (!text) {
        showToast('Chưa có đoạn văn bản nào được chọn.', 4000);
        return;
      }
      const limited = limitExportText(text);
      if (limited.truncated) {
        showToast(
          `Văn bản dài hơn ${EXPORT_MAX_CHARS.toLocaleString('vi-VN')} ký tự - chỉ xuất WAV phần đầu.`,
          4000,
        );
      }
      exportWav(limited.text);
      return;
    }
    if (action === 'export-page') {
      // Only the top frame extracts and exports the page; iframes stay quiet.
      if (typeof window !== 'undefined' && window.top && window.top !== window) return;
      let extracted;
      try {
        extracted = extractMainContent(document);
      } catch (error) {
        showToast(`Không đọc được nội dung trang: ${error?.message || error}`, 5000);
        return;
      }
      if (!extracted || !extracted.segments?.length || !extracted.text) {
        showToast('Không tìm thấy nội dung chính để xuất WAV.', 5000);
        return;
      }
      const limited = limitExportText(extracted.text);
      if (!limited.text) {
        showToast('Không tìm thấy nội dung chính để xuất WAV.', 5000);
        return;
      }
      if (extracted.truncated || limited.truncated) {
        showToast('Nội dung trang dài hơn 3.000 ký tự - chỉ xuất WAV phần đầu.', 4000);
      }
      exportWav(limited.text);
    }
  }

  const onRuntimeMessage = (message) => {
    if (!message || message.target !== 'ui') return;

    if (message.type === 'toast') {
      showToast(message.message || '', Number(message.duration) || 4000);
      return;
    }
    if (message.type === 'command') {
      handleCommand(message);
      return;
    }
    // WAV export progress/result from the background (TEXT2SPEAK-19). Not a
    // playback event: it does not touch the watchdog or the read UI.
    if (message.type === 'export') {
      if (message.state === 'done') {
        showToast(`Đã tải tệp WAV: ${message.filename}`, 6000);
      } else if (message.state === 'error') {
        showToast(message.error || 'Không xuất được tệp WAV.', 7000);
      }
      return;
    }

    // A paused read is not waiting on the engine: no watchdog while paused.
    if (message.type === 'playback') {
      if (message.state === 'paused' || message.state === 'playing') {
        applyPlaybackState(message.state);
      }
      return;
    }

    // Any engine event proves the pipeline is alive: restart the watchdog.
    if (
      message.type === 'alive' ||
      message.type === 'engine' ||
      message.type === 'host' ||
      message.type === 'status' ||
      message.type === 'ready' ||
      message.type === 'ended' ||
      message.type === 'error' ||
      message.type === 'warning' ||
      message.type === 'stopped'
    ) {
      if (speaking && playbackState !== 'paused') armWatchdog();
    }

    switch (message.type) {
      case 'ended':
        if (pageSession && speaking) {
          advancePageSession();
          break;
        }
        finishSpeaking();
        break;
      case 'stopped':
        finishSpeaking();
        break;
      case 'error':
        finishSpeaking();
        showToast(message.message || 'Lỗi khi đọc.', 6000);
        break;
      case 'warning':
        // A single chunk failed; reading continues.
        showToast(message.message || 'Một đoạn không đọc được, đã bỏ qua.', 5000);
        break;
      case 'engine':
        if (message.engine === 'native') break;
        if (message.engine === 'system' && message.reason === 'native-unavailable') {
          showToast(
            'Chưa cài hoặc không kết nối được native host VieNeu. Đang đọc bằng giọng hệ điều hành.',
            7000,
          );
        } else if (message.engine === 'system' && message.reason === 'host-crash') {
          showToast('Bộ đọc VieNeu vừa ngắt kết nối; đang đọc bằng giọng hệ điều hành.', 6000);
        } else if (message.engine === 'system' && message.reason === 'audio-blocked') {
          showToast('Trình duyệt chưa cho phát âm thanh neural; lần này đọc bằng giọng hệ điều hành.', 6000);
        } else if (message.engine === 'system' && message.message) {
          showToast(`Bộ đọc VieNeu lỗi (${message.reason}); dùng giọng hệ điều hành.`, 6000);
        }
        break;
      case 'host':
        // Host lifecycle from the offscreen document. Only a model load that the
        // current read is waiting on deserves a toast; `ready` is silent.
        if (!speaking) break;
        if (message.state === 'warming') showToast('Đang nạp model VieNeu…', 2000);
        break;
      default:
        break;
    }
  };

  chrome.runtime.onMessage.addListener(onRuntimeMessage);
  listeners.push([chrome.runtime.onMessage, 'onMessage', onRuntimeMessage]);

  function teardown() {
    for (const [target, type, handler, options] of listeners.splice(0)) {
      try {
        if (type === 'onChanged') target.removeListener(handler);
        else if (type === 'onMessage') target.removeListener(handler);
        else target.removeEventListener(type, handler, options);
      } catch {
        // ignore
      }
    }
    clearWatchdog();
    stopRepinLoop();
    if (selectionReportTimer) {
      clearTimeout(selectionReportTimer);
      selectionReportTimer = 0;
    }
    lastReportedSelection = null;
    dismissToast();
    dismissReadButton();
    hideControls();
    endPageSession();
    speaking = false;
    playbackState = 'idle';
    if (globalThis.__readAloudLite?.teardown === teardown) globalThis.__readAloudLite = null;
  }

  globalThis.__readAloudLite = { version: CONTENT_VERSION, teardown };
})();
