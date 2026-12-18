/* Dictionary: look words up, keep a history. No framework, no build step. */
(() => {
  'use strict';

  const APP_NAME = 'Dictionary';
  const HISTORY_KEY = 'dictionary.history.v1';
  const PASSCODE_KEY = 'dictionary.passcode.v1';
  const API_KEY_KEY = 'dictionary.key.v1';
  const DICT_KEY = 'dictionary.dict.v1'; // the dictionary chosen on this device
  const DICTS_KEY = 'dictionary.dicts.v1'; // the dictionaries the key covers
  const KEY_SHAPE = /^[\x21-\x7E]{1,256}$/; // visible ASCII, no spaces
  const DICT_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,59}$/;
  const DICTS_MAX_AGE = 7 * 24 * 60 * 60 * 1000; // ask Collins again after a week
  const DICTS_SHOWN = 12;
  const HISTORY_LIMIT = 2000;
  const RECENT_CHIPS = 12;
  const FILTER_FROM = 8;
  const MAX_QUERY = 100;

  const $ = (id) => document.getElementById(id);
  const els = {
    body: document.body,
    form: $('search'),
    input: $('q'),
    clear: $('search-clear'),
    view: $('view'),
    status: $('status'),
    dicts: $('dicts'),
    credit: $('credit'),
    brand: $('brand'),
    skip: $('skip'),
    offline: $('offline-pill'),
    install: $('install'),
    keyOpen: $('key-open'),
    historyOpen: $('history-open'),
    historyClose: $('history-close'),
    backdrop: $('backdrop'),
    history: $('history'),
    main: document.querySelector('.main'),
    list: $('history-list'),
    count: $('history-count'),
    filter: $('history-filter'),
    exportButton: $('history-export'),
    importButton: $('history-import'),
    clearButton: $('history-clear'),
    file: $('history-file'),
  };

  /* ---------------------------------------------------------------- */
  /* Small helpers                                                     */
  /* ---------------------------------------------------------------- */

  /** Creates an element. Text children are always inserted as text. */
  function h(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(props || {})) {
      if (value === false || value == null) continue;
      if (name === 'class') node.className = value;
      else if (name === 'dataset') Object.assign(node.dataset, value);
      else node.setAttribute(name, value === true ? '' : value);
    }
    node.append(...children.filter((child) => child != null && child !== false));
    return node;
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function icon(paths) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of paths) {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', d);
      svg.append(path);
    }
    return svg;
  }

  const ICONS = {
    close: ['M7 7l10 10M17 7L7 17'],
    speaker: ['M4 9.5v5h3.2L12 18.5v-13L7.2 9.5H4z', 'M15.5 9a4.2 4.2 0 0 1 0 6', 'M18 6.5a7.8 7.8 0 0 1 0 11'],
  };

  function normalise(text) {
    return String(text == null ? '' : text).replace(/\s+/g, ' ').trim().slice(0, MAX_QUERY);
  }

  function safeDecode(text) {
    try {
      return decodeURIComponent(text);
    } catch {
      return text;
    }
  }

  function announce(message) {
    if (els.status) els.status.textContent = message;
  }

  const SPACE_RUN = /[\s\u00a0\u2000-\u200a\u202f\u3000]+/g;

  /** The text with every kind of space taken out. */
  function squash(text) {
    return String(text == null ? '' : text).replace(SPACE_RUN, '');
  }

  /**
   * Collins numbers words that are spelled alike: its label for the first
   * "red" is "red 1". Returns the word and that number apart.
   */
  function splitLabel(label, id) {
    const text = normalise(label);
    const match = text.match(/^(.*[^\d\s])\s+(\d{1,2})$/);
    if (!match) return { word: text, number: '' };
    // A name that ends in a number ("Channel 4") keeps the digit in its id.
    const stem = String(id || '').replace(/(?:_\d+)+$/, '');
    if (/\d$/.test(stem)) return { word: text, number: '' };
    return { word: match[1], number: match[2] };
  }

  /** A word with its homograph number raised, for a chip or a button. */
  function numbered(label, id) {
    const { word, number } = splitLabel(label, id);
    return number ? [word, h('sup', { class: 'homnum' }, number)] : [word];
  }

  const storage = {
    read(key, fallback) {
      try {
        const raw = window.localStorage.getItem(key);
        return raw == null ? fallback : JSON.parse(raw);
      } catch {
        return fallback;
      }
    },
    write(key, value) {
      try {
        window.localStorage.setItem(key, JSON.stringify(value));
        return true;
      } catch {
        return false;
      }
    },
    remove(key) {
      try {
        window.localStorage.removeItem(key);
      } catch {
        /* nothing to do */
      }
    },
  };

  /* ---------------------------------------------------------------- */
  /* History (kept in this browser only)                               */
  /* ---------------------------------------------------------------- */

  /** Cleans a list of history items and merges repeats of the same word. */
  function tidyHistory(list) {
    const byWord = new Map();
    for (const item of Array.isArray(list) ? list : []) {
      if (!item || typeof item.word !== 'string') continue;
      const id = typeof item.id === 'string' ? item.id.slice(0, 200) : '';
      // Older versions saved Collins's own label ("red 1"): keep the word.
      const word = id ? splitLabel(item.word, id).word : normalise(item.word);
      if (!word) continue;
      const at = Number(item.at) || Date.parse(item.lastLookedUp) || Date.now();
      const count = Math.max(1, Math.floor(Number(item.count) || 1));
      const dict = typeof item.dict === 'string' && DICT_SHAPE.test(item.dict) ? item.dict : '';
      const key = word.toLowerCase();
      const known = byWord.get(key);
      if (!known) {
        byWord.set(key, { word, id, dict, at, count });
      } else {
        if (at > known.at) {
          known.at = at;
          known.word = word;
          if (id) {
            known.id = id;
            known.dict = dict;
          }
        }
        known.count = Math.max(known.count, count);
      }
    }
    return [...byWord.values()].sort((a, b) => b.at - a.at).slice(0, HISTORY_LIMIT);
  }

  let words = tidyHistory(storage.read(HISTORY_KEY, []));

  function saveHistory() {
    storage.write(HISTORY_KEY, words);
    renderHistory();
  }

  function findWord(word) {
    const key = word.toLowerCase();
    return words.find((item) => item.word.toLowerCase() === key);
  }

  /** Puts a word at the top of the history. `countIt` adds one to its tally. */
  function remember(word, id, countIt) {
    const clean = normalise(word);
    if (!clean) return;
    const known = findWord(clean);
    const dict = id ? activeDict() : '';
    if (known) {
      if (!countIt) return;
      known.count += 1;
      known.at = Date.now();
      if (id) {
        known.id = id;
        known.dict = dict;
      }
      known.word = clean;
      words = [known, ...words.filter((item) => item !== known)];
    } else {
      words = [{ word: clean, id: id || '', dict, at: Date.now(), count: 1 }, ...words].slice(0, HISTORY_LIMIT);
    }
    saveHistory();
  }

  function forget(word) {
    const key = word.toLowerCase();
    words = words.filter((item) => item.word.toLowerCase() !== key);
    saveHistory();
    refreshHome();
  }

  const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
  const dayFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  const dayWithYearFormat = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

  function startOfDay(date) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  }

  function dayLabel(timestamp) {
    const date = new Date(timestamp);
    const today = new Date();
    const daysAgo = Math.round((startOfDay(today) - startOfDay(date)) / 86400000);
    if (daysAgo <= 0) return 'Today';
    if (daysAgo === 1) return 'Yesterday';
    return date.getFullYear() === today.getFullYear() ? dayFormat.format(date) : dayWithYearFormat.format(date);
  }

  function renderHistory() {
    const total = words.length;
    els.count.textContent = total ? String(total) : '';
    els.filter.hidden = total < FILTER_FROM;
    if (els.filter.hidden) els.filter.value = '';
    els.exportButton.disabled = total === 0;
    els.clearButton.disabled = total === 0;

    const needle = els.filter.value.trim().toLowerCase();
    const shown = needle ? words.filter((item) => item.word.toLowerCase().includes(needle)) : words;
    const currentKey = current ? current.label.toLowerCase() : '';

    const fragment = document.createDocumentFragment();
    let lastDay = '';
    let rows = null;
    for (const item of shown) {
      const day = dayLabel(item.at);
      if (day !== lastDay) {
        lastDay = day;
        rows = h('ul', { class: 'rows' });
        fragment.append(h('h3', { class: 'day' }, day), rows);
      }
      const isCurrent = item.word.toLowerCase() === currentKey;
      const details = item.count > 1 ? `${item.count}× · ${timeFormat.format(item.at)}` : timeFormat.format(item.at);
      const remove = h('button', { type: 'button', class: 'icon-button remove', 'aria-label': `Remove ${item.word} from history`, dataset: { remove: item.word } });
      remove.append(icon(ICONS.close));
      rows.append(
        h('li', { class: isCurrent ? 'row is-current' : 'row' },
          // Not a <button>: browsers do not let the text of a button be selected,
          // and a word in the history should be as easy to copy as any other text.
          h('span', { class: 'word', role: 'button', tabindex: '0', title: item.word, 'aria-current': isCurrent ? 'true' : null, dataset: { word: item.word, entryId: entryIdOf(item) } }, item.word),
          h('span', { class: 'meta' }, details),
          remove),
      );
    }
    if (needle && shown.length === 0) {
      fragment.append(h('p', { class: 'history-empty' }, 'No matches'));
    }
    const held = heldSelection();
    els.list.replaceChildren(fragment);
    if (held) restoreSelection(held);
  }

  /** The text selection, if it sits in a history word (someone is about to copy it). */
  function heldSelection() {
    const selection = window.getSelection ? window.getSelection() : null;
    if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
    const range = selection.getRangeAt(0);
    const start = range.startContainer;
    const from = start.nodeType === 1 ? start : start.parentElement;
    const word = from && from.closest ? from.closest('.word') : null;
    if (!word || !els.list.contains(word)) return null;
    const part = start === range.endContainer && start.nodeType === 3;
    return { word: word.dataset.word, start: part ? range.startOffset : 0, end: part ? range.endOffset : -1 };
  }

  /** Selects the same text again after the list was redrawn. */
  function restoreSelection(held) {
    const word = [...els.list.querySelectorAll('.word')].find((node) => node.dataset.word === held.word);
    const text = word ? word.firstChild : null;
    if (!text || text.nodeType !== 3) return;
    const length = text.nodeValue.length;
    const range = document.createRange();
    range.setStart(text, Math.min(held.start, length));
    range.setEnd(text, held.end < 0 ? length : Math.min(held.end, length));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }

  /** True while some of this element's text is selected. */
  function hasSelection(node) {
    const selection = window.getSelection ? window.getSelection() : null;
    if (!selection || selection.isCollapsed || !selection.rangeCount) return false;
    return Boolean(selection.toString().trim()) && selection.getRangeAt(0).intersectsNode(node);
  }

  /** Redraws the home screen (its recent words) if that is what is showing. */
  function refreshHome() {
    if (els.body.classList.contains('is-home') && !request) showHome();
  }

  function exportHistory() {
    const payload = {
      app: 'dictionary',
      version: 1,
      exportedAt: new Date().toISOString(),
      words: words.map((item) => ({
        word: item.word,
        id: item.id,
        dict: item.dict || undefined,
        count: item.count,
        lastLookedUp: new Date(item.at).toISOString(),
      })),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = h('a', { href: url, download: `dictionary-history-${new Date().toISOString().slice(0, 10)}.json` });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  async function importHistory(file) {
    try {
      const data = JSON.parse(await file.text());
      const incoming = tidyHistory(Array.isArray(data) ? data : data && data.words);
      if (!incoming.length) throw new Error('empty');
      const before = words.length;
      words = tidyHistory([...words, ...incoming]);
      saveHistory();
      refreshHome();
      const added = words.length - before;
      flash(els.importButton, added > 0 ? `Added ${added}` : 'Up to date');
    } catch {
      flash(els.importButton, 'Not a history file');
    }
  }

  /** Shows a short message on a button, then puts its label back. */
  function flash(button, message) {
    const label = button.dataset.label || button.textContent;
    button.dataset.label = label;
    button.textContent = message;
    announce(message);
    clearTimeout(button.flashTimer);
    button.flashTimer = setTimeout(() => {
      button.textContent = label;
    }, 2200);
  }

  let clearArmedTimer = null;

  function disarmClear() {
    clearTimeout(clearArmedTimer);
    clearArmedTimer = null;
    els.clearButton.classList.remove('is-armed');
    els.clearButton.textContent = 'Clear';
  }

  function onClearClick() {
    if (!clearArmedTimer) {
      els.clearButton.classList.add('is-armed');
      els.clearButton.textContent = 'Clear all?';
      clearArmedTimer = setTimeout(disarmClear, 4000);
      return;
    }
    disarmClear();
    words = [];
    saveHistory();
    refreshHome();
  }

  /* ---------------------------------------------------------------- */
  /* History drawer (phone and tablet)                                 */
  /* ---------------------------------------------------------------- */

  function historyIsOpen() {
    return els.body.classList.contains('history-is-open');
  }

  /* On phones the history is a drawer over the page. While it is open it acts
     as a dialog: the page behind it cannot be reached by keyboard or screen reader. */
  function openHistory() {
    els.body.classList.add('history-is-open');
    els.historyOpen.setAttribute('aria-expanded', 'true');
    els.history.setAttribute('role', 'dialog');
    els.history.setAttribute('aria-modal', 'true');
    els.main.setAttribute('inert', '');
    els.historyClose.focus();
  }

  function closeHistory(returnFocus) {
    if (!historyIsOpen()) return;
    els.body.classList.remove('history-is-open');
    els.historyOpen.setAttribute('aria-expanded', 'false');
    els.history.removeAttribute('role');
    els.history.removeAttribute('aria-modal');
    els.main.removeAttribute('inert');
    disarmClear();
    if (returnFocus) els.historyOpen.focus();
  }

  /* ---------------------------------------------------------------- */
  /* Talking to the server                                             */
  /* ---------------------------------------------------------------- */

  class AppError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  }

  /** The Collins key kept on this device, or '' when there is none. */
  function deviceKey() {
    const key = storage.read(API_KEY_KEY, '');
    return typeof key === 'string' && KEY_SHAPE.test(key) ? key : '';
  }

  /** `tryKey` sends a key that is not saved yet (used to check a new one). */
  async function api(name, params, signal, tryKey) {
    const url = new URL(`api/${name}`, document.baseURI);
    for (const [key, value] of Object.entries(params || {})) url.searchParams.set(key, value);

    const headers = { Accept: 'application/json' };
    const passcode = storage.read(PASSCODE_KEY, '');
    if (passcode) headers['X-App-Passcode'] = encodeURIComponent(passcode);
    const collinsKey = tryKey || deviceKey();
    if (collinsKey) headers['X-Collins-Key'] = collinsKey;

    let response;
    try {
      response = await fetch(url, { headers, signal, cache: 'no-store' });
    } catch (error) {
      if (error && error.name === 'AbortError') throw error;
      if (navigator.onLine === false) {
        throw new AppError('offline', '');
      }
      throw new AppError('network', '');
    }

    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    if (!response.ok || !body) {
      const info = (body && body.error) || {};
      throw new AppError(info.code || 'server_error', info.message || 'Something went wrong. Try again in a moment.');
    }
    return body;
  }

  /* ---------------------------------------------------------------- */
  /* Showing an entry                                                  */
  /* ---------------------------------------------------------------- */

  const KEEP_TAGS = new Set([
    'div', 'span', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'a', 'em', 'i', 'b', 'strong', 'u', 'sup', 'sub',
    'br', 'hr', 'ol', 'ul', 'li', 'dl', 'dt', 'dd', 'small', 'abbr', 'cite', 'q', 'blockquote', 'table',
    'thead', 'tbody', 'tr', 'td', 'th', 'section', 'article', 'header', 'footer', 'mark', 's', 'del', 'ins',
  ]);

  // Removed together with everything inside them.
  const DROP_TAGS = new Set([
    'script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'link', 'meta', 'base',
    'head', 'title', 'form', 'input', 'button', 'textarea', 'select', 'option', 'img', 'picture', 'source',
    'track', 'video', 'canvas', 'svg', 'math', 'noscript', 'template', 'slot', 'dialog',
  ]);

  const HTML_NS = 'http://www.w3.org/1999/xhtml';
  const MAX_DEPTH = 80;

  function playButton(src, entryId) {
    const button = h('button', { type: 'button', class: 'play', 'aria-label': 'Play pronunciation', title: 'Play pronunciation' });
    if (src) button.dataset.src = src;
    if (entryId) button.dataset.entry = entryId;
    button.append(icon(ICONS.speaker));
    return button;
  }

  function audioSource(node) {
    const candidates = [node.getAttribute('src'), ...[...node.querySelectorAll('source')].map((source) => source.getAttribute('src'))];
    return candidates.find((src) => typeof src === 'string' && /^https:\/\//i.test(src.trim())) || '';
  }

  /**
   * Rebuilds the entry HTML from Collins out of a short list of harmless
   * tags. Nothing is copied as markup: scripts, styles, images, forms and
   * every attribute except a renamed class and a checked link are left out.
   */
  function cleanEntryHtml(html) {
    const parsed = new DOMParser().parseFromString(`<!doctype html><body>${html}`, 'text/html');
    const output = document.createDocumentFragment();
    copyChildren(parsed.body, output, 0);
    return output;
  }

  function copyChildren(from, to, depth) {
    if (depth > MAX_DEPTH) return;
    for (const node of from.childNodes) {
      if (node.nodeType === 3) {
        to.append(document.createTextNode(node.nodeValue));
        continue;
      }
      if (node.nodeType !== 1 || node.namespaceURI !== HTML_NS) continue;

      const tag = node.localName;
      if (tag === 'audio') {
        const src = audioSource(node);
        if (src) to.append(playButton(src.trim(), ''));
        continue;
      }
      if (DROP_TAGS.has(tag)) continue;
      if (!KEEP_TAGS.has(tag)) {
        copyChildren(node, to, depth + 1);
        continue;
      }

      let clean = document.createElement(tag);
      if (tag === 'a') clean = cleanLink(node);

      const classes = (node.getAttribute('class') || '')
        .split(/\s+/)
        .map((name) => name.replace(/[^\w-]/g, ''))
        .filter(Boolean)
        .slice(0, 12)
        .map((name) => `c-${name}`);
      if (classes.length) clean.className = classes.join(' ');

      const lang = node.getAttribute('lang');
      if (lang && /^[A-Za-z0-9-]{1,20}$/.test(lang)) clean.setAttribute('lang', lang);

      copyChildren(node, clean, depth + 1);

      // A link with nothing left in it (Collins wraps its speaker image in one).
      if (tag === 'a' && !clean.textContent.trim() && !clean.querySelector('.play')) continue;
      to.append(clean);
    }
  }

  /** Links to other entries open inside the app, other links in a new tab. */
  function cleanLink(node) {
    const href = (node.getAttribute('href') || '').trim();
    const label = normalise(node.textContent);
    let match;

    if ((match = href.match(/\/entries\/([^/?#]+)/))) {
      const link = document.createElement('a');
      link.dataset.entryId = safeDecode(match[1]).slice(0, 200);
      link.dataset.word = label;
      link.setAttribute('href', `?q=${encodeURIComponent(label)}`);
      return link;
    }
    if ((match = href.match(/(?:^|\/)dictionary\/[^/?#]+\/([^/?#]+)/))) {
      const word = normalise(safeDecode(match[1]).replace(/[-_]+/g, ' '));
      const link = document.createElement('a');
      link.dataset.word = label || word;
      link.setAttribute('href', `?q=${encodeURIComponent(label || word)}`);
      return link;
    }
    if (/^https?:\/\//i.test(href)) {
      const link = document.createElement('a');
      link.setAttribute('href', href);
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
      return link;
    }
    // Cross-references that Collins links some other way ("#", a bare path)
    // open by their word. The address itself is never used.
    const word = normalise(label.replace(/\s*\([^)]*\)\s*$/, ''));
    const isAddress = /^[a-z][a-z0-9+.-]*:/i.test(href);
    if (href && !isAddress && word && word.length <= 60 && !/^senses?\s*\d/i.test(word)) {
      const link = document.createElement('a');
      link.dataset.word = word;
      link.setAttribute('href', `?q=${encodeURIComponent(word)}`);
      return link;
    }
    // javascript: and the like become plain text.
    return document.createElement('span');
  }

  /* ---------------------------------------------------------------- */
  /* Tidying an entry                                                  */
  /* ---------------------------------------------------------------- */

  // Collins lays its entries out for print: padding made of spaces, marks
  // such as "▷" and ">" in front of parts, and a number run onto words that
  // are spelled alike. This turns those into structure the styles can use.

  const POS_MARKS = /^[▷▹⊳]$/;
  const LINE_MARKS = /[▶►▸]/;
  const SHOW_TEXT = 4; // NodeFilter.SHOW_TEXT

  function textNodes(root) {
    const walker = document.createTreeWalker(root, SHOW_TEXT);
    const list = [];
    while (walker.nextNode()) list.push(walker.currentNode);
    return list;
  }

  const isBlank = (node) => !squash(node.textContent);

  /** A span that Collins uses only to hold padding or a mark. */
  const isPlainWrap = (node) => Boolean(node) && node.nodeType === 1 && node.localName === 'span' && !node.className;

  function lineBreak() {
    return h('span', { class: 'brk' });
  }

  /** Letters and digits only, for comparing a heading with its label. */
  function bare(text) {
    return squash(text).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  }

  /** Raises the number that Collins runs onto the word: "red1" becomes red¹. */
  function tidyHeadword(heading, word, number) {
    if (!number) return;
    const raise = () => h('sup', { class: 'homnum' }, number);

    const marked = [...heading.querySelectorAll('*')].find((node) => !node.firstElementChild && squash(node.textContent) === number);
    if (marked) return void marked.replaceWith(raise());

    if (bare(heading.textContent) !== bare(word + number)) return;
    const last = textNodes(heading).filter((node) => !isBlank(node)).pop();
    if (!last) return;
    const text = last.nodeValue.replace(SPACE_RUN, ' ').trimEnd();
    if (!text.endsWith(number)) return;
    last.nodeValue = text.slice(0, -number.length).trimEnd();
    last.after(raise());
  }

  /** The line with the word and how it is said: drops the brackets round the sound. */
  function tidyHeadline(heading) {
    const line = heading.parentElement;
    if (!line || !line.classList.contains('c-inline')) return;
    line.classList.add('headline');
    if (!line.querySelector('.c-pron, .play')) return;
    for (const node of [...line.childNodes]) {
      const text = squash(node.textContent);
      if ((text === '(' || text === ')') && (node.nodeType === 3 || isPlainWrap(node))) {
        node.replaceWith(document.createTextNode(' '));
      }
    }
  }

  /** "     1. " becomes a number that hangs in the margin of its meaning. */
  function tidySenseNumbers(content) {
    for (const node of content.querySelectorAll('.c-sensenum, .c-sense > .c-bold:first-child')) {
      const text = squash(node.textContent).replace(/\.$/, '');
      if (!/^(\d{1,3}|[a-z])$/i.test(text)) continue;
      node.textContent = text;
      node.classList.add('num');
      // A real space after it, so the number and the meaning read as two words.
      const next = node.nextSibling;
      if (!next || next.nodeType !== 3 || !/^\s/.test(next.nodeValue)) node.after(document.createTextNode(' '));
      const sense = node.parentElement;
      if (sense && sense !== content && !sense.classList.contains('c-hom')) sense.classList.add('numbered');
    }
  }

  /** The mark itself, or the padding span that holds nothing else. */
  function markHolder(node) {
    const wrap = node.parentElement;
    return isPlainWrap(wrap) && squash(wrap.textContent) === squash(node.nodeValue) ? wrap : node;
  }

  function tidyMarks(content) {
    for (const node of textNodes(content)) {
      if (!content.contains(node)) continue;
      const text = node.nodeValue.trim();

      // "▷" opens a later part of speech, which already starts a new block.
      if (POS_MARKS.test(text)) {
        const holder = markHolder(node);
        let before = holder.previousSibling;
        while (before && before.nodeType === 3 && isBlank(before)) before = before.previousSibling;
        if (before && before.nodeType === 1 && before.localName === 'br') before.remove();
        holder.remove();
        continue;
      }

      // "▶" opens a line of related words. Collins also repeats its label.
      if (LINE_MARKS.test(text)) {
        const at = node.nodeValue.search(LINE_MARKS);
        const rest = document.createTextNode(node.nodeValue.slice(at + 1).trimStart());
        node.nodeValue = node.nodeValue.slice(0, at).trimEnd();
        const mark = lineBreak();
        node.after(mark, rest);
        dropRepeatedLabel(mark);
        continue;
      }

      // ">" opens a derived form ("> redly"), one to a line.
      if (text === '>' && !node.parentElement.closest('.c-etym')) {
        const mark = lineBreak();
        markHolder(node).replaceWith(mark);
        const box = mark.parentElement;
        if (box && box !== content && !box.querySelector('h1, .c-sense')) {
          box.classList.add('derived');
          const first = [...box.childNodes].find((child) => !isBlank(child) || child === mark);
          if (first === mark) mark.remove();
        }
      }
    }
  }

  /** Removes a label that says the same as the words right after the mark. */
  function dropRepeatedLabel(mark) {
    // The label sits just before the mark, or just before the span that holds the mark.
    let from = mark;
    let before = null;
    for (let level = 0; level < 3 && !before; level += 1) {
      before = from.previousSibling;
      while (before && isBlank(before)) before = before.previousSibling;
      if (!before) from = from.parentElement;
      if (!from || from.classList.contains('c-sense') || from.classList.contains('c-hom')) break;
    }
    if (!before || before.nodeType !== 1 || !before.classList.contains('c-lbl')) return;
    const label = normalise(before.textContent).toLowerCase().replace(/:$/, '');
    let after = '';
    for (let node = mark.nextSibling; node && after.length < 120; node = node.nextSibling) after += node.textContent;
    if (label && normalise(after).toLowerCase().startsWith(label)) before.remove();
  }

  /** A part of speech with no meanings under it belongs to a derived form. */
  function tidyDerived(content) {
    for (const hom of content.querySelectorAll('.c-hom')) {
      if (hom.querySelector('.c-sense, .c-def, .c-xr, h1') || squash(hom.textContent).length > 60) continue;
      hom.classList.add('hom-bare');
      const box = hom.parentElement;
      if (box && box !== content && !box.querySelector('h1, .c-sense')) box.classList.add('derived');
    }
    const first = content.querySelector('.derived');
    if (first && !first.parentElement.closest('.derived')) {
      first.before(h('h2', { class: 'label derived-label' }, 'Derived forms'));
    }
  }

  const UNITS = ['c-lbl', 'c-def', 'c-xr', 'c-gramGrp', 'c-pos', 'c-cit', 'c-re', 'c-inline', 'c-orth', 'num'];
  const isUnit = (node) => UNITS.some((name) => node.classList.contains(name));

  /** Puts a space between two parts that Collins set side by side without one. */
  function tidySpacing(content) {
    for (const node of content.querySelectorAll('*')) {
      const before = node.previousSibling;
      if (!before || before.nodeType !== 1) continue;
      if (!isUnit(node) && !isUnit(before)) continue;
      if (node.closest('h1') || node.matches('sup, sub, .play, .brk') || before.matches('.brk, .num')) continue;
      const left = before.textContent;
      const right = node.textContent;
      if (/[\p{L}\p{N}.,;:)\]]$/u.test(left) && /^[\p{L}\p{N}(\[]/u.test(right)) {
        node.before(document.createTextNode(' '));
      }
    }
  }

  function tidyEntry(content, word, number) {
    for (const node of textNodes(content)) {
      const text = node.nodeValue.replace(SPACE_RUN, ' ');
      if (text !== node.nodeValue) node.nodeValue = text;
    }
    const heading = content.querySelector('h1');
    if (heading) {
      tidyHeadword(heading, word, number);
      tidyHeadline(heading);
    }
    tidySenseNumbers(content);
    tidyMarks(content);
    tidyDerived(content);
    tidySpacing(content);
  }

  let current = null; // the entry on screen: { id, label, dict, shown: ids on the page }
  let lastQuery = ''; // the word last asked for
  let request = null; // the lookup in flight
  let serverStatus = null;
  const cache = new Map(); // answers already fetched in this session
  let player = null;

  function setView(isHome, ...children) {
    els.body.classList.toggle('is-home', isHome);
    els.view.replaceChildren(...children);
  }

  function chipList(items) {
    return h('ul', { class: 'chips' }, ...items.map((item) => h('li', null, item)));
  }

  function showHome() {
    current = null;
    document.title = APP_NAME;
    if (needsKey()) return showKeyForm();
    showDicts(false);
    const parts = [h('h1', { class: 'sr-only' }, APP_NAME)];
    if (words.length) {
      parts.push(
        h('div', { class: 'recents' },
          h('h2', { class: 'label' }, 'Recent'),
          chipList(words.slice(0, RECENT_CHIPS).map((item) =>
            h('button', { type: 'button', class: 'chip', dataset: { word: item.word, entryId: entryIdOf(item) } }, item.word)))),
      );
    }
    setView(true, ...parts);
  }

  function showLoading(query) {
    announce(`Looking up ${query}`);
    setView(false,
      h('div', { class: 'skeleton', 'aria-hidden': 'true' },
        h('span', { class: 's-title' }), h('span', { class: 's-90' }), h('span', { class: 's-75' }),
        h('span', { class: 's-90' }), h('span', { class: 's-60' })));
  }

  function entryArticle(entry) {
    const { word, number } = splitLabel(entry.label, entry.id);
    const content = h('div', { class: 'entry-content' });
    content.append(cleanEntryHtml(entry.html));

    let heading = content.querySelector('h1');
    if (!heading) {
      heading = h('h1', { class: 'c-hwd' }, ...numbered(entry.label, entry.id));
      content.prepend(h('div', { class: 'c-inline' }, heading));
    }
    tidyEntry(content, word, number);
    if (!content.querySelector('.play') && entry.id) {
      heading.after(playButton('', entry.id));
    }
    return h('article', { class: 'entry' }, content);
  }

  function showEntry(entry) {
    const { word } = splitLabel(entry.label, entry.id);
    current = { id: entry.id, label: word, dict: entry.dictionary || '', shown: new Set([entry.id]) };
    document.title = `${word} · ${APP_NAME}`;

    const more = h('div', { class: 'more' },
      h('button', { type: 'button', class: 'text-button', dataset: { more: word } }, `Other entries for “${word}”`));

    setView(false, entryArticle(entry), more);
    showDicts(true);
    announce(`Showing ${word}`);
    window.scrollTo(0, 0);
    renderHistory();
    addHomographs(current, more);
  }

  const stemOf = (id) => String(id || '').replace(/(?:_\d+)+$/, '');

  /** Every entry Collins has for a word, fetched once per session. */
  async function searchResults(word, dict) {
    const key = `${dict}|search:${word.toLowerCase()}`;
    if (!cache.has(key)) {
      const data = await api('search', dict ? { q: word, dict } : { q: word });
      cache.set(key, data.results || []);
    }
    return cache.get(key);
  }

  async function entryById(id, dict) {
    const key = `${dict}|id:${id}`;
    if (!cache.has(key)) {
      const data = await api('entry', dict ? { id, dict } : { id });
      if (!data.found || !data.entry) return null;
      cache.set(key, data.entry);
    }
    return cache.get(key);
  }

  // Collins keeps each word spelled alike as its own entry (light_1, light_2),
  // so the ones that share this entry's id go on the same page, after it.
  async function addHomographs(shown, more) {
    const dict = shown.dict || activeDict();
    const stem = stemOf(shown.id);
    try {
      const results = await searchResults(shown.label, dict);
      const ids = results.map((item) => item.id).filter((id) => id !== shown.id && stemOf(id) === stem);
      const entries = await Promise.all(ids.map((id) => entryById(id, dict).catch(() => null)));
      if (current !== shown) return;
      for (const entry of entries) {
        if (!entry) continue;
        shown.shown.add(entry.id);
        more.before(entryArticle(entry));
      }
    } catch {
      /* The first entry is on screen; "Other entries" still lists the rest. */
    }
  }

  function showNotFound(query, suggestions) {
    current = null;
    document.title = `${query} · ${APP_NAME}`;
    const parts = [h('h1', null, `No entry for “${query}”`)];
    if (suggestions && suggestions.length) {
      parts.push(
        h('p', { class: 'label' }, 'Did you mean'),
        chipList(suggestions.map((word) => h('button', { type: 'button', class: 'chip', dataset: { word } }, word))));
    }
    setView(false, h('div', { class: 'notice' }, ...parts));
    showDicts(true);
    announce(`No entry for ${query}`);
    renderHistory();
  }

  /* ---------------------------------------------------------------- */
  /* Dictionaries (British, American and so on)                        */
  /* ---------------------------------------------------------------- */

  // Which dictionaries there are depends on the key: Collins lists the ones
  // it covers. With one there is only its name to show, with more a switch.

  const OTHER_LANGUAGES = /french|german|spanish|italian|portuguese|chinese|mandarin|hindi|japanese|korean|russian|arabic|dutch|polish|turkish|greek|thai|vietnamese|swedish|norwegian|danish|finnish|czech|romanian|croatian|irish|welsh|malay|indonesian|ukrainian|hebrew/;

  let dicts = readDicts(); // null until the key's dictionaries are known
  let dictsAsked = false; // Collins has been asked in this session
  let dictsWanted = false; // the screen showing has room for the switch

  function cleanDicts(list, fallback) {
    const clean = (Array.isArray(list) ? list : [])
      .filter((item) => item && typeof item.code === 'string' && DICT_SHAPE.test(item.code))
      .map((item) => ({ code: item.code, name: normalise(item.name).slice(0, 80) || item.code }));
    // The usual dictionary first, then other English ones, then the rest:
    // a key with a long list never loses its English dictionaries.
    const rank = (item) => {
      if (item.code === fallback) return 0;
      const text = `${item.code} ${item.name}`.toLowerCase();
      if (OTHER_LANGUAGES.test(text)) return 3;
      return /thesaur|synonym/.test(text) ? 2 : 1;
    };
    return clean
      .map((item, index) => ({ item, index, rank: rank(item) }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .slice(0, DICTS_SHOWN)
      .map((entry) => entry.item);
  }

  function readDicts() {
    const saved = storage.read(DICTS_KEY, null);
    const fallback = saved && typeof saved.fallback === 'string' && DICT_SHAPE.test(saved.fallback) ? saved.fallback : '';
    const list = cleanDicts(saved && saved.list, fallback);
    if (!list.length) return null;
    return { at: Number(saved.at) || 0, fallback, list };
  }

  /** The dictionary to ask, or '' to leave the choice to the server. */
  function activeDict() {
    const saved = storage.read(DICT_KEY, '');
    const chosen = typeof saved === 'string' && DICT_SHAPE.test(saved) ? saved : '';
    if (!dicts) return chosen;
    const has = (code) => dicts.list.some((item) => item.code === code);
    if (chosen && has(chosen)) return chosen;
    return has(dicts.fallback) ? dicts.fallback : dicts.list[0].code;
  }

  function withDict(params) {
    const dict = activeDict();
    return dict ? { ...params, dict } : params;
  }

  /** A saved entry id only fits the dictionary it came from. */
  function entryIdOf(item) {
    if (!item.id) return '';
    const fallback = dicts ? dicts.fallback : '';
    return (item.dict || fallback) === (activeDict() || fallback) ? item.id : '';
  }

  function dictLabel(item) {
    const text = `${item.code} ${item.name}`.toLowerCase();
    if (OTHER_LANGUAGES.test(text)) return item.name;
    const american = /americ|webster|\bus\b/.test(text);
    if (/thesaur|synonym/.test(text)) return american ? 'American thesaurus' : 'Thesaurus';
    if (/learner|cobuild|school|student/.test(text)) return american ? 'American learner’s' : 'Learner’s English';
    if (american) return 'American English';
    if (/english|british/.test(text)) return 'British English';
    return item.name;
  }

  /** Short names for the switch. Two that would read the same keep Collins's own. */
  function dictLabels(list) {
    const labels = list.map(dictLabel);
    return labels.map((label, index) => (labels.indexOf(label) !== labels.lastIndexOf(label) ? list[index].name : label));
  }

  function showDicts(wanted) {
    dictsWanted = wanted;
    renderDicts();
  }

  function renderDicts() {
    const list = dicts ? dicts.list : [];
    const active = activeDict();
    const chosen = list.find((item) => item.code === active);
    if (els.credit) {
      const name = chosen ? chosen.name : 'Collins English Dictionary';
      els.credit.textContent = `Definitions from ${/collins/i.test(name) ? name : `Collins ${name}`}`;
    }
    if (!els.dicts) return;
    // One dictionary needs no label: the switch only shows when there is a choice.
    if (!dictsWanted || list.length < 2) {
      els.dicts.hidden = true;
      return;
    }

    const labels = dictLabels(list);
    const made = JSON.stringify([list.map((item) => item.code), labels]);
    if (els.dicts.dataset.made !== made) {
      els.dicts.dataset.made = made;
      els.dicts.replaceChildren(...list.map((item, index) => h('button', { type: 'button', class: 'dict', dataset: { dict: item.code } }, labels[index])));
    }
    for (const button of els.dicts.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', button.dataset.dict === active ? 'true' : 'false');
    }
    els.dicts.hidden = false;
  }

  /** Asks Collins which dictionaries the key covers (kept for a week). */
  async function loadDicts(force) {
    if (!force && (dictsAsked || (dicts && Date.now() - dicts.at < DICTS_MAX_AGE))) return;
    dictsAsked = true;
    let data;
    try {
      data = await api('dictionaries');
    } catch {
      return;
    }
    const fallback = data && typeof data.default === 'string' && DICT_SHAPE.test(data.default) ? data.default : '';
    const list = cleanDicts(data && data.dictionaries, fallback);
    if (!list.length) return;
    dicts = { at: Date.now(), fallback, list };
    storage.write(DICTS_KEY, dicts);
    renderDicts();
    renderHistory();
  }

  function forgetDicts() {
    dicts = null;
    dictsAsked = false;
    storage.remove(DICTS_KEY);
    if (els.dicts) delete els.dicts.dataset.made;
    renderDicts();
  }

  function chooseDict(code) {
    if (code === activeDict()) return;
    storage.write(DICT_KEY, code);
    renderDicts();
    renderHistory();
    const chosen = els.dicts.querySelector('button[aria-pressed="true"]');
    if (chosen) announce(`${chosen.textContent} selected`);
    const query = current ? current.label : lastQuery;
    if (query) lookup({ q: query }, { push: false, count: false });
  }

  /* ---------------------------------------------------------------- */
  /* The Collins key (kept on this device)                             */
  /* ---------------------------------------------------------------- */

  /** True once it is known that nothing can answer a lookup yet. */
  function needsKey() {
    return !deviceKey() && Boolean(serverStatus) && !serverStatus.serverKey;
  }

  /** The key button shows unless the server brings its own key (or has not said yet). */
  function showKeyButton() {
    els.keyOpen.hidden = !deviceKey() && (!serverStatus || Boolean(serverStatus.serverKey));
  }

  let afterKey = null; // what to do once a key has been saved

  function showKeyForm(options) {
    const { problem = '', then = null } = options || {};
    current = null;
    afterKey = then;
    showDicts(false);
    document.title = APP_NAME;
    setView(false,
      h('div', { class: 'notice' },
        h('h1', null, h('label', { for: 'api-key' }, 'Collins API key')),
        h('p', { class: 'problem', id: 'key-problem', role: 'alert', hidden: !problem }, problem),
        h('form', { class: 'passcode', id: 'key-form' },
          h('input', {
            type: 'password', id: 'api-key', name: 'api-key', maxlength: '256', required: true,
            autocomplete: 'off', autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false',
            'aria-describedby': 'key-problem',
          }),
          h('button', { type: 'submit', class: 'button primary' }, 'Save')),
        deviceKey() ? h('button', { type: 'button', class: 'text-button danger', dataset: { removeKey: 'true' } }, 'Remove saved key') : null));
    if (!problem) announce('Collins API key');
    renderHistory();
  }

  /** Shows what is wrong with a key without wiping what was typed. */
  function keyProblem(message) {
    const form = document.getElementById('key-form');
    if (!form) return showKeyForm({ problem: message, then: afterKey });
    const note = document.getElementById('key-problem');
    note.textContent = message;
    note.hidden = false;
    form.querySelector('button').disabled = false;
    const input = form.querySelector('input');
    input.setAttribute('aria-invalid', 'true');
    input.focus();
    input.select();
  }

  async function saveKey(key) {
    if (!KEY_SHAPE.test(key)) return keyProblem('That key is not valid.');
    const button = document.querySelector('#key-form button');
    if (button) button.disabled = true;
    try {
      await api('check', null, null, key);
    } catch (error) {
      if (error.code === 'key_rejected') return keyProblem('Collins did not accept that key.');
      if (error.code === 'passcode_required') return showError(error, () => saveKey(key));
      // It could not be checked just now (offline, or Collins is busy).
      // Keep it: the next lookup will say if it is wrong.
    }
    if (!storage.write(API_KEY_KEY, key)) return keyProblem('This browser would not save the key.');
    cache.clear();
    forgetDicts();
    loadDicts(true);
    showKeyButton();
    const next = afterKey;
    afterKey = null;
    if (next) return next();
    route();
    if (els.body.classList.contains('is-home')) els.input.focus();
  }

  function removeKey() {
    storage.remove(API_KEY_KEY);
    afterKey = null;
    cache.clear();
    forgetDicts();
    showKeyButton();
    if (needsKey()) showKeyForm();
    else route();
    announce('Key removed');
  }

  let retryAction = null;

  function showError(error, retry) {
    current = null;
    retryAction = retry;

    if (error.code === 'key_missing' || error.code === 'key_rejected') {
      return showKeyForm({ problem: error.code === 'key_rejected' ? 'Collins did not accept the key.' : '', then: retry });
    }

    showDicts(error.code === 'dictionary_unavailable');

    if (error.code === 'passcode_required') {
      const hadCode = Boolean(storage.read(PASSCODE_KEY, ''));
      setView(false,
        h('div', { class: 'notice' },
          h('h1', null, h('label', { for: 'passcode' }, 'Access code')),
          hadCode ? h('p', { class: 'problem', id: 'passcode-problem', role: 'alert' }, 'That code did not work.') : null,
          h('form', { class: 'passcode', id: 'passcode-form' },
            h('input', { type: 'password', id: 'passcode', autocomplete: 'current-password', required: true, 'aria-describedby': hadCode ? 'passcode-problem' : null }),
            h('button', { type: 'submit', class: 'button primary' }, 'Unlock'))));
      announce('Access code needed');
      return;
    }

    const titles = {
      offline: 'You are offline',
      network: 'No connection to the server',
      rate_limited: 'Slow down for a moment',
      dictionary_unavailable: 'Dictionary not available',
    };
    setView(false,
      h('div', { class: 'notice' },
        h('h1', null, titles[error.code] || 'Something went wrong'),
        error.message ? h('p', null, error.message) : null,
        h('button', { type: 'button', class: 'button', dataset: { retry: 'true' } }, 'Try again')));
    announce(titles[error.code] || 'Something went wrong');
    renderHistory();
  }

  /* ---------------------------------------------------------------- */
  /* Looking a word up                                                 */
  /* ---------------------------------------------------------------- */

  function setUrl(query) {
    const url = new URL(window.location.href);
    if (query) url.searchParams.set('q', query);
    else url.searchParams.delete('q');
    if (url.href !== window.location.href) window.history.pushState(null, '', url);
  }

  function setInput(value) {
    els.input.value = value;
    els.clear.hidden = !value;
  }

  /**
   * target: { q } for a typed word, or { id, word } for a known entry.
   * options.push:   add the lookup to the browser's back/forward history.
   * options.count:  add one to the word's tally (false when only restoring a page).
   */
  async function lookup(target, options) {
    const { push = true, count = true, again = false } = options || {};
    const id = target.id || '';
    const query = normalise(target.q || target.word || '');
    if (!query && !id) return goHome(push);
    lastQuery = query;

    closeHistory(false);
    setInput(query);
    if (push) setUrl(query);
    if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) els.input.blur();
    else if (document.activeElement === els.input) els.input.select();

    if (request) request.abort();
    const controller = new AbortController();
    request = controller;

    const dict = activeDict();
    const cacheKey = id ? `${dict}|id:${id}` : `${dict}|q:${query.toLowerCase()}`;
    const done = (entry) => {
      request = null;
      cache.set(cacheKey, entry);
      cache.set(`${dict}|id:${entry.id}`, entry);
      remember(splitLabel(entry.label, entry.id).word, entry.id, count);
      showEntry(entry);
      loadDicts();
    };

    if (cache.has(cacheKey)) return done(cache.get(cacheKey));

    showLoading(query || id);
    try {
      const data = id
        ? await api('entry', withDict({ id }), controller.signal)
        : await api('lookup', withDict({ q: query }), controller.signal);
      if (controller.signal.aborted) return;

      if (data.found && data.entry) return done(data.entry);
      request = null;
      // A saved entry id that no longer exists: fall back to the word itself.
      if (id && query) return lookup({ q: query }, { push: false, count });
      showNotFound(query || id, data.suggestions);
    } catch (error) {
      if (error && error.name === 'AbortError') return;
      request = null;
      // The key does not cover the dictionary that was asked: find one it does.
      if (error.code === 'dictionary_unavailable' && !again) {
        await loadDicts(true);
        if (activeDict() !== dict) return lookup({ q: query || id }, { push: false, count, again: true });
      }
      showError(error, () => lookup(target, { push: false, count }));
    }
  }

  function goHome(push) {
    if (request) request.abort();
    request = null;
    lastQuery = '';
    setInput('');
    if (push !== false) setUrl('');
    showHome();
    renderHistory();
  }

  function route() {
    const query = normalise(new URLSearchParams(window.location.search).get('q') || '');
    if (query) lookup({ q: query }, { push: false, count: false });
    else goHome(false);
  }

  async function showOtherEntries(button) {
    const word = button.dataset.more;
    const holder = button.parentElement;
    button.disabled = true;
    try {
      const results = await searchResults(word, (current && current.dict) || activeDict());
      const others = results.filter((item) => !current || !current.shown.has(item.id));
      if (!others.length) {
        holder.replaceChildren(h('p', { class: 'quiet' }, 'No other entries'));
        return;
      }
      holder.replaceChildren(
        h('h2', { class: 'label' }, 'Other entries'),
        chipList(others.map((item) =>
          h('button', { type: 'button', class: 'chip', dataset: { word: splitLabel(item.label, item.id).word, entryId: item.id } }, ...numbered(item.label, item.id)))));
    } catch (error) {
      button.disabled = false;
      if (['passcode_required', 'key_missing', 'key_rejected'].includes(error.code)) return showError(error, route);
      flash(button, error.code === 'offline' ? 'You are offline' : 'Could not load');
    }
  }

  async function play(button) {
    let src = button.dataset.src;
    if (!src) {
      button.disabled = true;
      try {
        const dict = (current && current.dict) || activeDict();
        const data = await api('pronunciations', dict ? { id: button.dataset.entry, dict } : { id: button.dataset.entry });
        src = data.pronunciations && data.pronunciations[0] && data.pronunciations[0].url;
      } catch {
        src = '';
      }
      if (!src) {
        button.title = 'No audio for this entry';
        button.setAttribute('aria-label', 'No audio for this entry');
        return;
      }
      button.disabled = false;
      button.dataset.src = src;
    }
    try {
      if (player) player.pause();
      player = new Audio(src);
      await player.play();
    } catch {
      button.title = 'Audio could not be played';
    }
  }

  /* ---------------------------------------------------------------- */
  /* Events                                                            */
  /* ---------------------------------------------------------------- */

  els.form.addEventListener('submit', (event) => {
    event.preventDefault();
    const query = normalise(els.input.value);
    if (query) lookup({ q: query });
  });

  els.input.addEventListener('input', () => {
    els.clear.hidden = !els.input.value;
  });

  els.clear.addEventListener('click', () => {
    setInput('');
    els.input.focus();
  });

  els.skip.addEventListener('click', (event) => {
    event.preventDefault();
    els.input.focus();
  });

  els.brand.addEventListener('click', (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    goHome(true);
    els.input.focus();
  });

  els.view.addEventListener('click', (event) => {
    const target = event.target.closest('button, a');
    if (!target || !els.view.contains(target)) return;

    if (target.matches('.play')) return void play(target);
    if (target.dataset.more) return void showOtherEntries(target);
    if (target.dataset.retry) return void (retryAction && retryAction());
    if (target.dataset.removeKey) return void removeKey();

    if (target.dataset.word || target.dataset.entryId) {
      if (target.tagName === 'A' && (event.metaKey || event.ctrlKey || event.shiftKey)) return;
      event.preventDefault();
      lookup({ id: target.dataset.entryId || '', word: target.dataset.word || '' });
    }
  });

  els.view.addEventListener('submit', (event) => {
    if (event.target.id === 'key-form') {
      event.preventDefault();
      const key = event.target.querySelector('input').value.trim();
      if (key) saveKey(key);
      return;
    }
    if (event.target.id !== 'passcode-form') return;
    event.preventDefault();
    const code = event.target.querySelector('input').value.trim();
    if (!code) return;
    storage.write(PASSCODE_KEY, code);
    if (retryAction) retryAction();
  });

  if (els.dicts) {
    els.dicts.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-dict]');
      if (button) chooseDict(button.dataset.dict);
    });
  }

  els.keyOpen.addEventListener('click', () => {
    if (request) request.abort();
    request = null;
    showKeyForm();
    const input = document.getElementById('api-key');
    if (input) input.focus();
  });

  els.list.addEventListener('click', (event) => {
    const remove = event.target.closest('button[data-remove]');
    if (remove) return forget(remove.dataset.remove);
    const word = event.target.closest('.word');
    if (!word || !els.list.contains(word)) return;
    // A click that ends a selection (dragging over the word, or the second
    // click of a double click) is someone copying the word, not opening it.
    if (hasSelection(word)) return;
    lookup({ id: word.dataset.entryId || '', word: word.dataset.word });
  });

  // The words are text, not buttons, so Enter and Space are handled here.
  els.list.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const word = event.target;
    if (!word || !word.classList || !word.classList.contains('word')) return;
    event.preventDefault();
    lookup({ id: word.dataset.entryId || '', word: word.dataset.word });
  });

  els.filter.addEventListener('input', renderHistory);
  els.exportButton.addEventListener('click', exportHistory);
  els.importButton.addEventListener('click', () => els.file.click());
  els.file.addEventListener('change', () => {
    const file = els.file.files && els.file.files[0];
    if (file) importHistory(file);
    els.file.value = '';
  });
  els.clearButton.addEventListener('click', onClearClick);

  els.historyOpen.addEventListener('click', openHistory);
  els.historyClose.addEventListener('click', () => closeHistory(true));
  els.backdrop.addEventListener('click', () => closeHistory(true));

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (historyIsOpen()) return closeHistory(true);
      if (document.activeElement === els.input && els.input.value) {
        event.preventDefault();
        setInput('');
      }
      return;
    }
    if (event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const active = document.activeElement;
      const typing = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable);
      if (typing) return;
      event.preventDefault();
      els.input.focus();
      els.input.select();
    }
  });

  window.addEventListener('popstate', route);

  if (window.matchMedia) {
    const desktop = window.matchMedia('(min-width: 900px)');
    const onChange = () => closeHistory(false);
    if (desktop.addEventListener) desktop.addEventListener('change', onChange);
    else if (desktop.addListener) desktop.addListener(onChange);
  }

  function showConnection() {
    els.offline.hidden = navigator.onLine !== false;
  }
  window.addEventListener('online', showConnection);
  window.addEventListener('offline', showConnection);

  // Another tab or window of the app changed the history or the key.
  window.addEventListener('storage', (event) => {
    if (event.key === API_KEY_KEY) {
      showKeyButton();
      refreshHome();
      return;
    }
    if (event.key === DICT_KEY || event.key === DICTS_KEY) {
      dicts = readDicts();
      if (els.dicts) delete els.dicts.dataset.made;
      renderDicts();
      renderHistory();
      return;
    }
    if (event.key !== HISTORY_KEY) return;
    words = tidyHistory(storage.read(HISTORY_KEY, []));
    renderHistory();
    refreshHome();
  });

  /* ---------------------------------------------------------------- */
  /* Install                                                           */
  /* ---------------------------------------------------------------- */

  let installPrompt = null;

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    installPrompt = event;
    els.install.hidden = false;
  });

  els.install.addEventListener('click', async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    try {
      await installPrompt.userChoice;
    } catch {
      /* dismissed */
    }
    installPrompt = null;
    els.install.hidden = true;
  });

  window.addEventListener('appinstalled', () => {
    installPrompt = null;
    els.install.hidden = true;
  });

  if ('serviceWorker' in navigator) {
    // When a newer version of the app takes over an open page, load it once,
    // so that an update shows without a manual reload. Not on a first visit,
    // and not while something is being typed.
    const hadWorker = Boolean(navigator.serviceWorker.controller);
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadWorker || reloaded) return;
      const active = document.activeElement;
      if (active && /^(input|textarea)$/i.test(active.localName || '') && active.value) return;
      reloaded = true;
      window.location.reload();
    });
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    });
  }

  /* ---------------------------------------------------------------- */
  /* Start                                                             */
  /* ---------------------------------------------------------------- */

  showConnection();
  showKeyButton();
  renderDicts();
  renderHistory();
  route();

  api('status')
    .then((status) => {
      serverStatus = status;
      showKeyButton();
      refreshHome();
      if (deviceKey() || status.serverKey) loadDicts();
    })
    .catch(() => {
      // The server could not be asked whether it has a key: offer the button.
      els.keyOpen.hidden = false;
    });
})();
