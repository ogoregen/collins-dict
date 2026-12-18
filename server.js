'use strict';

/*
 * Dictionary server
 *
 * One small file, no dependencies (Node 18 or newer).
 * It does two jobs:
 *   1. serves the app in ./public
 *   2. answers /api/* by asking the Collins Dictionary API.
 *
 * The Collins access key normally comes from the app itself: each device
 * keeps its own key and sends it with every lookup (X-Collins-Key). The
 * server passes it on to Collins and never stores or logs it. A key can
 * also be set here as COLLINS_API_KEY; devices without their own key then
 * use that one.
 *
 * Optional settings come from environment variables (or a .env file next
 * to this file). See .env.example.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

loadEnvFile(path.join(__dirname, '.env'));

const config = {
  port: Number(process.env.PORT) || 3000,
  host: process.env.HOST || '0.0.0.0',
  apiKey: (process.env.COLLINS_API_KEY || '').trim(),
  apiBase: (process.env.COLLINS_API_BASE || 'https://api.collinsdictionary.com/api/v1').trim().replace(/\/+$/, ''),
  dictionary: (process.env.COLLINS_DICT || 'english').trim(),
  passcode: (process.env.APP_PASSCODE || '').trim(),
  ratePerMinute: positiveInt(process.env.RATE_LIMIT_PER_MINUTE, 60),
  timeoutMs: positiveInt(process.env.COLLINS_TIMEOUT_MS, 10000),
};

const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_QUERY_LENGTH = 100;
const MAX_ID_LENGTH = 200;
// What an access key may look like: visible ASCII, no spaces.
const KEY_SHAPE = /^[\x21-\x7E]{1,256}$/;
const DICT_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,59}$/;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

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
async function collins(key, pathname, params, dict) {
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
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);

  try {
    let response;
    // Follow redirects by hand, and only on the same host, so the access
    // key is never forwarded anywhere else.
    for (let hop = 0; hop < 4; hop += 1) {
      response = await fetch(url, {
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
    if (error && error.name === 'AbortError') {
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
function dictFor(query) {
  const asked = query.get('dict');
  if (asked === null || asked === '') return config.dictionary;
  if (!DICT_SHAPE.test(asked)) throw new ApiError(400, 'bad_request', 'That dictionary code is not valid.');
  return asked;
}

function isEntry(result) {
  return result.status === 200 && result.data && typeof result.data.entryContent === 'string' && result.data.entryContent.trim() !== '';
}

async function suggestionsFor(key, query, dict) {
  try {
    const result = await collins(key, '/search/didyoumean', { q: query, entrynumber: 8 }, dict);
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
  async lookup(query, key) {
    const q = cleanQuery(query.get('q'));
    const dict = dictFor(query);
    const result = await collins(key, '/search/first', { q, format: 'html' }, dict);
    if (isEntry(result)) return { found: true, entry: toEntry(result.data, dict) };
    assertUsable(result);
    return { found: false, query: q, suggestions: await suggestionsFor(key, q, dict) };
  },

  /** One entry by its Collins id (used by history and cross-references). */
  async entry(query, key) {
    const id = cleanId(query.get('id'));
    const dict = dictFor(query);
    const result = await collins(key, `/entries/${encodeURIComponent(id)}`, { format: 'html' }, dict);
    if (isEntry(result)) return { found: true, entry: toEntry(result.data, dict) };
    assertUsable(result);
    return { found: false, query: id, suggestions: [] };
  },

  /** Every entry that matches a word (for words with several entries). */
  async search(query, key) {
    const q = cleanQuery(query.get('q'));
    const result = await collins(key, '/search', { q, pagesize: 12, pageindex: 1 }, dictFor(query));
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
  async pronunciations(query, key) {
    const id = cleanId(query.get('id'));
    const result = await collins(key, `/entries/${encodeURIComponent(id)}/pronunciations`, { format: 'mp3' }, dictFor(query));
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
  async dictionaries(query, key) {
    const result = await collins(key, '', null, null);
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
  async check(query, key) {
    const result = await collins(key, '/search/first', { q: 'dictionary', format: 'html' });
    if (!isEntry(result)) assertUsable(result);
    return { ok: true };
  },
};

/** The key for this call: the device's own if it sent one, else the server's. */
function keyFor(req) {
  const sent = req.headers['x-collins-key'];
  if (sent === undefined) return config.apiKey;
  const key = String(sent).trim();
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

const buckets = new Map();

function clientAddress(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.socket.remoteAddress || 'unknown';
}

function underRateLimit(req) {
  const now = Date.now();
  const key = clientAddress(req);
  const bucket = buckets.get(key);
  if (!bucket || now - bucket.start >= 60000) {
    buckets.set(key, { start: now, count: 1 });
    return true;
  }
  bucket.count += 1;
  return bucket.count <= config.ratePerMinute;
}

setInterval(() => {
  const cutoff = Date.now() - 60000;
  for (const [key, bucket] of buckets) {
    if (bucket.start < cutoff) buckets.delete(key);
  }
}, 60000).unref();

/** Refuses calls that another website's page makes in a visitor's browser. */
function fromAnotherSite(req) {
  const site = String(req.headers['sec-fetch-site'] || '');
  if (site === 'cross-site' || site === 'same-site') return true;

  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    const originHost = new URL(origin).host;
    const hosts = [req.headers.host, req.headers['x-forwarded-host']].filter(Boolean).map(String);
    return !hosts.includes(originHost);
  } catch {
    return true;
  }
}

function passcodeMatches(req) {
  if (!config.passcode) return true;
  let given = String(req.headers['x-app-passcode'] || '');
  try {
    given = decodeURIComponent(given);
  } catch {
    /* compare it as sent */
  }
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(config.passcode).digest();
  return crypto.timingSafeEqual(a, b);
}

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function sendError(res, status, code, message) {
  sendJson(res, status, { error: { code, message } });
}

async function handleApi(req, res, url) {
  if (req.method !== 'GET') {
    return sendError(res, 405, 'method_not_allowed', 'Only GET is supported.');
  }
  if (fromAnotherSite(req)) {
    return sendError(res, 403, 'forbidden', 'This API only answers the app itself.');
  }

  const name = url.pathname.slice('/api/'.length);

  if (name === 'status') {
    return sendJson(res, 200, {
      ok: true,
      serverKey: Boolean(config.apiKey),
      passcodeRequired: Boolean(config.passcode),
      dictionary: config.dictionary,
    });
  }

  const route = Object.prototype.hasOwnProperty.call(routes, name) ? routes[name] : null;
  if (!route) return sendError(res, 404, 'not_found', 'No such API route.');

  if (!passcodeMatches(req)) {
    return sendError(res, 401, 'passcode_required', 'This app needs its access code.');
  }
  if (!underRateLimit(req)) {
    return sendError(res, 429, 'rate_limited', 'Too many lookups in a short time. Wait a minute and try again.');
  }

  try {
    sendJson(res, 200, await route(url.searchParams, keyFor(req)));
  } catch (error) {
    if (error instanceof ApiError) return sendError(res, error.status, error.code, error.message);
    console.error('Unexpected error:', error);
    sendError(res, 500, 'server_error', 'Something went wrong on the server.');
  }
}

function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { ...SECURITY_HEADERS, Allow: 'GET, HEAD' });
    return res.end();
  }

  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400, SECURITY_HEADERS);
    return res.end();
  }
  if (pathname.endsWith('/')) pathname += 'index.html';

  const filePath = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, SECURITY_HEADERS);
    return res.end();
  }

  fs.stat(filePath, (statError, stats) => {
    if (statError || !stats.isFile()) {
      res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }

    const etag = `"${stats.size.toString(16)}-${Math.round(stats.mtimeMs).toString(16)}"`;
    const headers = {
      ...SECURITY_HEADERS,
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      // Always revalidate, so a new version of the app shows up straight away.
      'Cache-Control': 'no-cache',
      ETag: etag,
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      return res.end();
    }

    headers['Content-Length'] = stats.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath).on('error', () => res.destroy()).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    res.writeHead(400, SECURITY_HEADERS);
    return res.end();
  }

  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, url).catch((error) => {
      console.error('Unexpected error:', error);
      if (!res.headersSent) sendError(res, 500, 'server_error', 'Something went wrong on the server.');
    });
    return;
  }
  serveStatic(req, res, url);
});

if (require.main === module) {
  server.listen(config.port, config.host, () => {
    const shownHost = config.host === '0.0.0.0' ? 'localhost' : config.host;
    console.log(`Dictionary is running at http://${shownHost}:${config.port}`);
    console.log(`Dictionary: ${config.dictionary}`);
    console.log(config.apiKey
      ? 'Collins key: set on the server (a device can still use its own)'
      : 'Collins key: each device adds its own in the app');
    if (config.passcode) console.log('Access code: on');
  });
}

module.exports = { server, config };

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function positiveInt(value, fallback) {
  const number = Number.parseInt(value, 10);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

/** Reads KEY=value lines from a .env file. Real environment variables win. */
function loadEnvFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const equals = line.indexOf('=');
    if (equals < 1) continue;
    const name = line.slice(0, equals).trim();
    let value = line.slice(equals + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(name in process.env)) process.env[name] = value;
  }
}
