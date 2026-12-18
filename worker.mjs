/*
 * Dictionary on Cloudflare Workers
 *
 * The same small server part as server.js, written for Cloudflare Workers:
 *   1. Cloudflare serves the app in ./public by itself (see wrangler.jsonc)
 *   2. this file answers /api/* by asking the Collins Dictionary API.
 *
 * The Collins access key normally comes from the app itself: each device
 * keeps its own key and sends it with every lookup (X-Collins-Key). This
 * file passes it on to Collins and never stores or logs it. A key can also
 * be set on the Worker as the secret COLLINS_API_KEY; devices without their
 * own key then use that one.
 *
 * The routes below mirror the ones in server.js. Change them together;
 * "npm test" compares the two.
 *
 * Optional settings are variables or secrets on the Worker. See the README.
 */

const DEFAULT_BASE = 'https://api.collinsdictionary.com/api/v1';
const DEFAULT_DICTIONARY = 'english';
const DEFAULT_TIMEOUT_MS = 10000;
const MAX_QUERY_LENGTH = 100;
const MAX_ID_LENGTH = 200;
// What an access key may look like: visible ASCII, no spaces.
const KEY_SHAPE = /^[\x21-\x7E]{1,256}$/;
const DICT_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,59}$/;

// The same headers server.js sends. public/_headers repeats them for the
// app's files, which Cloudflare serves without running this file.
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "media-src https:",
    "connect-src 'self'",
    "manifest-src 'self'",
    "worker-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; '),
};

/** The settings for one request, read from the Worker's variables and secrets. */
function settingsFrom(env) {
  const text = (value) => (typeof value === 'string' ? value.trim() : '');
  return {
    apiKey: text(env.COLLINS_API_KEY),
    apiBase: (text(env.COLLINS_API_BASE) || DEFAULT_BASE).replace(/\/+$/, ''),
    dictionary: text(env.COLLINS_DICT) || DEFAULT_DICTIONARY,
    passcode: text(env.APP_PASSCODE),
    timeoutMs: positiveInt(env.COLLINS_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
  };
}

function positiveInt(value, fallback) {
  const number = Number.parseInt(value, 10);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

/* ------------------------------------------------------------------ */
/* Collins API                                                         */
/* ------------------------------------------------------------------ */

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * Calls one Collins endpoint. `dict` is the dictionary to look in; pass
 * null to ask for the list of dictionaries the key covers.
 */
async function collins(config, key, pathname, params, dict) {
  if (!key) {
    throw new ApiError(503, 'key_missing', 'A Collins API key is needed.');
  }

  let url = dict === null
    ? new URL(`${config.apiBase}/dictionaries`)
    : new URL(`${config.apiBase}/dictionaries/${encodeURIComponent(dict || config.dictionary)}${pathname}`);
  for (const [name, value] of Object.entries(params || {})) {
    url.searchParams.set(name, String(value));
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, config.timeoutMs);

  try {
    let response;
    // Follow redirects by hand, and only on the same host, so the access
    // key is never forwarded anywhere else.
    for (let hop = 0; hop < 4; hop += 1) {
      response = await fetch(url.href, {
        headers: { accessKey: key, Accept: 'application/json' },
        redirect: 'manual',
        signal: controller.signal,
      });
      if (response.status < 300 || response.status >= 400) break;
      const next = response.headers.get('location');
      if (!next) break;
      const target = new URL(next, url);
      if (target.host !== url.host) {
        throw new ApiError(502, 'upstream_error', 'The dictionary service sent an unexpected redirect.');
      }
      url = target;
    }

    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { status: response.status, data };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (timedOut || (error && error.name === 'AbortError')) {
      throw new ApiError(504, 'upstream_timeout', 'The dictionary service took too long to answer.');
    }
    throw new ApiError(502, 'upstream_unreachable', 'The dictionary service could not be reached.');
  } finally {
    clearTimeout(timer);
  }
}

/** Turns upstream failures that are not "no such word" into clear errors. */
function assertUsable(result) {
  const { status, data } = result;
  const errorCode = data && typeof data.errorCode === 'string' ? data.errorCode : '';

  if (status === 401 || status === 403) {
    throw new ApiError(403, 'key_rejected', 'Collins did not accept that API key.');
  }
  if (status === 429) {
    throw new ApiError(429, 'rate_limited', 'The Collins API limit for this key has been reached. Try again later.');
  }
  if (errorCode === 'InvalidDictionary') {
    throw new ApiError(502, 'dictionary_unavailable', 'That dictionary is not available for this API key.');
  }
  if (status >= 500) {
    throw new ApiError(502, 'upstream_error', 'The dictionary service had a problem. Try again in a moment.');
  }
  if (status >= 300 && status < 400) {
    throw new ApiError(502, 'upstream_error', 'The dictionary service sent an unexpected redirect.');
  }
}

function toEntry(data, dict) {
  return {
    id: String(data.entryId || ''),
    label: String(data.entryLabel || data.entryId || ''),
    html: String(data.entryContent || ''),
    dictionary: String(data.dictionaryCode || dict),
  };
}

/** The dictionary for this call: the one the app asked for, else the default. */
function dictFor(config, query) {
  const asked = query.get('dict');
  if (asked === null || asked === '') return config.dictionary;
  if (!DICT_SHAPE.test(asked)) throw new ApiError(400, 'bad_request', 'That dictionary code is not valid.');
  return asked;
}

function isEntry(result) {
  return result.status === 200 && result.data && typeof result.data.entryContent === 'string' && result.data.entryContent.trim() !== '';
}

async function suggestionsFor(config, key, query, dict) {
  try {
    const result = await collins(config, key, '/search/didyoumean', { q: query, entrynumber: 8 }, dict);
    if (result.status === 200 && result.data && Array.isArray(result.data.suggestions)) {
      return result.data.suggestions.filter((item) => typeof item === 'string' && item.trim()).slice(0, 8);
    }
  } catch {
    /* Suggestions are a nicety. A failure here should not hide "not found". */
  }
  return [];
}

const routes = {
  /** Best match for a word, or spelling suggestions when there is none. */
  async lookup(config, query, key) {
    const q = cleanQuery(query.get('q'));
    const dict = dictFor(config, query);
    const result = await collins(config, key, '/search/first', { q, format: 'html' }, dict);
    if (isEntry(result)) return { found: true, entry: toEntry(result.data, dict) };
    assertUsable(result);
    return { found: false, query: q, suggestions: await suggestionsFor(config, key, q, dict) };
  },

  /** One entry by its Collins id (used by history and cross-references). */
  async entry(config, query, key) {
    const id = cleanId(query.get('id'));
    const dict = dictFor(config, query);
    const result = await collins(config, key, `/entries/${encodeURIComponent(id)}`, { format: 'html' }, dict);
    if (isEntry(result)) return { found: true, entry: toEntry(result.data, dict) };
    assertUsable(result);
    return { found: false, query: id, suggestions: [] };
  },

  /** Every entry that matches a word (for words with several entries). */
  async search(config, query, key) {
    const q = cleanQuery(query.get('q'));
    const result = await collins(config, key, '/search', { q, pagesize: 12, pageindex: 1 }, dictFor(config, query));
    if (result.status === 200 && result.data && Array.isArray(result.data.results)) {
      return {
        results: result.data.results
          .filter((item) => item && item.entryId)
          .map((item) => ({ id: String(item.entryId), label: String(item.entryLabel || item.entryId) })),
      };
    }
    assertUsable(result);
    return { results: [] };
  },

  /** Audio for an entry, fetched only when the play button is pressed. */
  async pronunciations(config, query, key) {
    const id = cleanId(query.get('id'));
    const result = await collins(config, key, `/entries/${encodeURIComponent(id)}/pronunciations`, { format: 'mp3' }, dictFor(config, query));
    if (result.status === 200 && Array.isArray(result.data)) {
      return {
        pronunciations: result.data
          .map((item) => ({ lang: String((item && item.lang) || ''), url: String((item && (item.pronunciationUrl || item.url)) || '') }))
          .filter((item) => /^https:\/\//i.test(item.url)),
      };
    }
    assertUsable(result);
    return { pronunciations: [] };
  },

  /** The dictionaries this key covers, so the app can offer a choice. */
  async dictionaries(config, query, key) {
    const result = await collins(config, key, '', null, null);
    if (result.status === 200 && Array.isArray(result.data)) {
      return {
        default: config.dictionary,
        dictionaries: result.data
          .filter((item) => item && typeof item.dictionaryCode === 'string' && DICT_SHAPE.test(item.dictionaryCode))
          .slice(0, 60)
          .map((item) => ({
            code: item.dictionaryCode,
            name: String(item.dictionaryName || item.dictionaryCode).replace(/\s+/g, ' ').trim().slice(0, 120),
          })),
      };
    }
    assertUsable(result);
    return { default: config.dictionary, dictionaries: [] };
  },

  /** Tries a key with one real lookup, so the app can tell a typo at once. */
  async check(config, query, key) {
    const result = await collins(config, key, '/search/first', { q: 'dictionary', format: 'html' });
    if (!isEntry(result)) assertUsable(result);
    return { ok: true };
  },
};

/** The key for this call: the device's own if it sent one, else the Worker's. */
function keyFor(request, config) {
  const sent = request.headers.get('x-collins-key');
  if (sent === null) return config.apiKey;
  const key = sent.trim();
  if (!KEY_SHAPE.test(key)) {
    throw new ApiError(403, 'key_rejected', 'That does not look like a Collins API key.');
  }
  return key;
}

function cleanQuery(value) {
  const q = String(value || '').replace(/\s+/g, ' ').trim();
  if (!q) throw new ApiError(400, 'bad_request', 'Type a word to look up.');
  if (q.length > MAX_QUERY_LENGTH) throw new ApiError(400, 'bad_request', 'That is too long to look up.');
  return q;
}

function cleanId(value) {
  const id = String(value || '').trim();
  if (!id || id.length > MAX_ID_LENGTH || /[\/\\?#\s]/.test(id) || id === '.' || id === '..') {
    throw new ApiError(400, 'bad_request', 'That entry reference is not valid.');
  }
  return id;
}

/* ------------------------------------------------------------------ */
/* Guards: who may call /api                                           */
/* ------------------------------------------------------------------ */

/** Refuses calls that another website's page makes in a visitor's browser. */
function fromAnotherSite(request, url) {
  const site = request.headers.get('sec-fetch-site') || '';
  if (site === 'cross-site' || site === 'same-site') return true;

  const origin = request.headers.get('origin');
  if (!origin) return false;
  try {
    return new URL(origin).host !== url.host;
  } catch {
    return true;
  }
}

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

async function passcodeMatches(request, config) {
  if (!config.passcode) return true;
  let given = request.headers.get('x-app-passcode') || '';
  try {
    given = decodeURIComponent(given);
  } catch {
    /* compare it as sent */
  }
  // Compare two digests of the same length, without stopping at the first
  // difference, so the time taken says nothing about the phrase.
  const [a, b] = await Promise.all([sha256(given), sha256(config.passcode)]);
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) difference |= a[index] ^ b[index];
  return difference === 0;
}

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

function sendJson(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function sendError(status, code, message) {
  return sendJson(status, { error: { code, message } });
}

async function handleApi(request, env, url) {
  if (request.method !== 'GET') {
    return sendError(405, 'method_not_allowed', 'Only GET is supported.');
  }
  if (fromAnotherSite(request, url)) {
    return sendError(403, 'forbidden', 'This API only answers the app itself.');
  }

  const config = settingsFrom(env);
  const name = url.pathname.slice('/api/'.length);

  if (name === 'status') {
    return sendJson(200, {
      ok: true,
      serverKey: Boolean(config.apiKey),
      passcodeRequired: Boolean(config.passcode),
      dictionary: config.dictionary,
    });
  }

  const route = Object.prototype.hasOwnProperty.call(routes, name) ? routes[name] : null;
  if (!route) return sendError(404, 'not_found', 'No such API route.');

  if (!(await passcodeMatches(request, config))) {
    return sendError(401, 'passcode_required', 'This app needs its access code.');
  }

  try {
    return sendJson(200, await route(config, url.searchParams, keyFor(request, config)));
  } catch (error) {
    if (error instanceof ApiError) return sendError(error.status, error.code, error.message);
    console.error('Unexpected error:', error && error.name, error && error.message);
    return sendError(500, 'server_error', 'Something went wrong on the server.');
  }
}

export default {
  async fetch(request, env) {
    const bindings = env || {};
    const url = new URL(request.url);

    if (url.pathname.startsWith('/api/')) return handleApi(request, bindings, url);

    // Anything else is one of the app's files. Cloudflare answers those
    // before this file runs, so this is only reached for an address that
    // matches no file: let Cloudflare give its usual "not found".
    if (bindings.ASSETS) return bindings.ASSETS.fetch(request);
    return new Response('Not found', {
      status: 404,
      headers: { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' },
    });
  },
};
