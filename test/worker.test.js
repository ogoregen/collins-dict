'use strict';

/*
 * npm test (second half)
 * Checks worker.mjs, the server part as it runs on Cloudflare Workers:
 * every route against the stand-in Collins service, that it gives the same
 * answers as server.js, the guards, and the files the deploy needs.
 *
 * worker.mjs uses only what Cloudflare Workers and Node both provide
 * (fetch, Request, Response, URL, crypto.subtle), so it runs here as it is.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createMock } = require('./mock-collins.js');

// Node 18 keeps this behind a flag. Newer versions and Cloudflare have it.
if (!globalThis.crypto) globalThis.crypto = require('node:crypto').webcrypto;

const KEY = 'worker-key-1234567890';
const ROOT = path.join(__dirname, '..');
const SITE = 'https://dictionary.example';
const OWN = { 'X-Collins-Key': KEY };

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function startServer(env) {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      HOST: '127.0.0.1',
      COLLINS_API_KEY: '',
      COLLINS_DICT: 'english',
      APP_PASSCODE: '',
      RATE_LIMIT_PER_MINUTE: '600',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not start')), 8000);
    child.stdout.on('data', (chunk) => {
      if (String(chunk).includes('running at')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', (code) => reject(new Error(`server exited early (${code})`)));
  });
  return {
    base: `http://127.0.0.1:${port}`,
    stop: () => new Promise((resolve) => {
      child.once('exit', resolve);
      child.kill();
    }),
  };
}

/** A tiny web server for one test. `handler` gets (req, res). */
async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(resolve);
    }),
  };
}

let mock;
let mockBase;
let server;
let worker;

/** Asks the Worker, the way Cloudflare would hand it a request. */
function ask(pathname, { headers, method, env } = {}) {
  const request = new Request(SITE + pathname, { method: method || 'GET', headers });
  return worker.fetch(request, { COLLINS_API_BASE: mockBase, ...env });
}

async function json(pathname, options) {
  const response = await ask(pathname, options);
  return { status: response.status, body: await response.json(), headers: response.headers };
}

test.before(async () => {
  worker = (await import('../worker.mjs')).default;
  mock = createMock({ key: KEY });
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  mockBase = `http://127.0.0.1:${mock.server.address().port}/api/v1`;
  server = await startServer({ COLLINS_API_BASE: mockBase });
});

test.after(async () => {
  await server.stop();
  if (typeof mock.server.closeAllConnections === 'function') mock.server.closeAllConnections();
  await new Promise((resolve) => mock.server.close(resolve));
});

test('reports status without revealing a key', async () => {
  const bare = await json('/api/status');
  assert.equal(bare.status, 200);
  assert.deepEqual(bare.body, { ok: true, serverKey: false, passcodeRequired: false, dictionary: 'english' });

  const set = await json('/api/status', { env: { COLLINS_API_KEY: KEY, APP_PASSCODE: 'open sesame', COLLINS_DICT: 'american' } });
  assert.deepEqual(set.body, { ok: true, serverKey: true, passcodeRequired: true, dictionary: 'american' });
  assert.ok(!JSON.stringify(set.body).includes(KEY));
});

test('looks a word up and passes the key to Collins in the accessKey header', async () => {
  mock.calls.length = 0;
  const { status, body, headers } = await json('/api/lookup?q=%20Serendipity%20', { headers: OWN });

  assert.equal(status, 200);
  assert.equal(body.found, true);
  assert.equal(body.entry.id, 'serendipity_1');
  assert.equal(body.entry.label, 'serendipity');
  assert.equal(body.entry.dictionary, 'english');
  assert.match(body.entry.html, /finding pleasant things by chance/);
  assert.match(headers.get('content-type'), /application\/json/);
  assert.equal(headers.get('cache-control'), 'no-store');

  assert.equal(mock.calls.length, 1);
  assert.equal(mock.calls[0].key, KEY);
  assert.equal(mock.calls[0].path, '/api/v1/dictionaries/english/search/first?q=Serendipity&format=html');
});

test('asks Collins itself unless told otherwise', async () => {
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    seen.push({ url: String(url), options });
    return new Response(JSON.stringify({ entryId: 'word_1', entryLabel: 'word', entryContent: '<p>sample</p>', dictionaryCode: 'english' }), { status: 200 });
  };
  try {
    const response = await worker.fetch(new Request(`${SITE}/api/lookup?q=word`, { headers: OWN }), {});
    assert.equal(response.status, 200);
    assert.equal((await response.json()).entry.id, 'word_1');
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://api.collinsdictionary.com/api/v1/dictionaries/english/search/first?q=word&format=html');
  assert.deepEqual(seen[0].options.headers, { accessKey: KEY, Accept: 'application/json' });
  assert.equal(seen[0].options.redirect, 'manual');
});

test('offers suggestions, single entries, every entry for a word, audio and the dictionaries', async () => {
  const missing = await json('/api/lookup?q=serendipitty', { headers: OWN });
  assert.deepEqual(missing.body, { found: false, query: 'serendipitty', suggestions: ['serendipity'] });

  const entry = await json('/api/entry?id=dictionary_1', { headers: OWN });
  assert.equal(entry.body.entry.id, 'dictionary_1');
  const unknown = await json('/api/entry?id=nothing_9', { headers: OWN });
  assert.deepEqual(unknown.body, { found: false, query: 'nothing_9', suggestions: [] });

  const search = await json('/api/search?q=bank', { headers: OWN });
  assert.ok(search.body.results.length >= 2);
  assert.ok(search.body.results.every((item) => item.id && item.label));

  const audio = await json('/api/pronunciations?id=dictionary_1', { headers: OWN });
  assert.deepEqual(audio.body, { pronunciations: [{ lang: 'uk', url: 'https://example.invalid/media/dictionary.mp3' }] });

  const list = await json('/api/dictionaries', { headers: OWN });
  assert.equal(list.body.default, 'english');
  assert.deepEqual(list.body.dictionaries.map((item) => item.code), ['english', 'american']);

  mock.calls.length = 0;
  const american = await json('/api/lookup?q=color&dict=american', { headers: OWN });
  assert.equal(american.body.entry.id, 'color_1');
  assert.equal(american.body.entry.dictionary, 'american');
  assert.equal(mock.calls[0].path, '/api/v1/dictionaries/american/search/first?q=color&format=html');
});

test('gives the same answers as server.js', async () => {
  const samples = [
    ['/api/status'],
    ['/api/lookup?q=serendipity', OWN],
    ['/api/lookup?q=dictionary', OWN],
    ['/api/lookup?q=light&dict=american', OWN],
    ['/api/lookup?q=color&dict=american', OWN],
    ['/api/entry?id=word_1&dict=american', OWN],
    ['/api/search?q=color&dict=american', OWN],
    ['/api/lookup?q=dicshunary', OWN],
    ['/api/lookup?q=zzzz', OWN],
    ['/api/entry?id=bank_1', OWN],
    ['/api/entry?id=nothing_9', OWN],
    ['/api/search?q=bank', OWN],
    ['/api/search?q=zzzz', OWN],
    ['/api/pronunciations?id=dictionary_1', OWN],
    ['/api/pronunciations?id=serendipity_1', OWN],
    ['/api/dictionaries', OWN],
    ['/api/check', OWN],
    // Calls that fail must fail the same way.
    ['/api/lookup', OWN],
    ['/api/lookup?q=', OWN],
    [`/api/lookup?q=${'x'.repeat(101)}`, OWN],
    ['/api/lookup?q=broken', OWN],
    ['/api/lookup?q=limit', OWN],
    ['/api/lookup?q=word&dict=klingon', OWN],
    ['/api/lookup?q=word&dict=not%20a%20code', OWN],
    ['/api/entry?id=a%2Fb', OWN],
    ['/api/entry?id=..', OWN],
    ['/api/lookup?q=word'],
    ['/api/lookup?q=word', { 'X-Collins-Key': 'wrong-key' }],
    ['/api/lookup?q=word', { 'X-Collins-Key': 'has a space' }],
    ['/api/lookup?q=word', { ...OWN, 'Sec-Fetch-Site': 'cross-site' }],
    ['/api/lookup?q=word', { ...OWN, 'Sec-Fetch-Site': 'same-origin' }],
    ['/api/lookup?q=word', { ...OWN, Origin: 'https://evil.example' }],
    ['/api/nothing', OWN],
    ['/api/constructor', OWN],
    ['/api/', OWN],
  ];
  const compared = ['content-type', 'cache-control', 'x-content-type-options', 'referrer-policy', 'x-frame-options', 'content-security-policy'];

  for (const [pathname, headers] of samples) {
    const label = `${pathname} ${JSON.stringify(headers || {})}`;
    const fromServer = await fetch(server.base + pathname, { headers });
    const fromWorker = await ask(pathname, { headers });

    assert.equal(fromWorker.status, fromServer.status, label);
    assert.deepEqual(await fromWorker.json(), await fromServer.json(), label);
    for (const name of compared) {
      assert.equal(fromWorker.headers.get(name), fromServer.headers.get(name), `${label}: ${name}`);
    }
  }

  const posted = [await fetch(`${server.base}/api/lookup?q=word`, { method: 'POST', headers: OWN }), await ask('/api/lookup?q=word', { method: 'POST', headers: OWN })];
  assert.equal(posted[1].status, 405);
  assert.equal(posted[1].status, posted[0].status);
  assert.deepEqual(await posted[1].json(), await posted[0].json());
});

test('only answers the app itself', async () => {
  assert.equal((await json('/api/lookup?q=word', { headers: { ...OWN, 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await json('/api/lookup?q=word', { headers: { ...OWN, 'Sec-Fetch-Site': 'same-site' } })).status, 403);
  assert.equal((await json('/api/lookup?q=word', { headers: { ...OWN, Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await json('/api/lookup?q=word', { headers: { ...OWN, Origin: 'not an address' } })).status, 403);
  assert.equal((await json('/api/lookup?q=word', { headers: { ...OWN, Origin: SITE, 'Sec-Fetch-Site': 'same-origin' } })).status, 200);

  const plain = await ask('/api/lookup?q=word', { headers: OWN });
  assert.equal(plain.headers.get('access-control-allow-origin'), null);
});

test('uses the key a device sends, else the one kept on the Worker, and never sends either back', async () => {
  const none = await json('/api/lookup?q=word');
  assert.equal(none.status, 503);
  assert.equal(none.body.error.code, 'key_missing');

  mock.calls.length = 0;
  const kept = { COLLINS_API_KEY: ` ${KEY} ` };
  for (const pathname of ['/api/status', '/api/lookup?q=word', '/api/lookup?q=zzz', '/api/entry?id=word_1', '/api/search?q=bank', '/api/pronunciations?id=word_1', '/api/lookup?q=broken', '/api/check']) {
    const response = await ask(pathname, { env: kept });
    const text = await response.text();
    assert.ok(!text.includes(KEY), `${pathname} body`);
    assert.ok(!JSON.stringify([...response.headers]).includes(KEY), `${pathname} headers`);
  }
  assert.ok(mock.calls.length >= 6);
  assert.ok(mock.calls.every((call) => call.key === KEY));

  // A device that brings its own key is not held back by the Worker's.
  const wrongKept = { COLLINS_API_KEY: 'wrong-key' };
  assert.equal((await json('/api/lookup?q=word', { env: wrongKept })).body.error.code, 'key_rejected');
  const own = await json('/api/lookup?q=word', { env: wrongKept, headers: { 'X-Collins-Key': ` ${KEY} ` } });
  assert.equal(own.status, 200);
  assert.equal(own.body.entry.id, 'word_1');

  const wrong = await json('/api/lookup?q=word', { headers: { 'X-Collins-Key': 'not-the-key' } });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.error.code, 'key_rejected');
  assert.ok(!JSON.stringify(wrong.body).includes('not-the-key'));

  // Things that cannot be a key are refused before Collins is asked.
  mock.calls.length = 0;
  for (const odd of ['has a space', 'x'.repeat(300), '']) {
    const refused = await json('/api/lookup?q=word', { env: kept, headers: { 'X-Collins-Key': odd } });
    assert.equal(refused.status, 403, JSON.stringify(odd));
    assert.equal(refused.body.error.code, 'key_rejected');
  }
  assert.equal(mock.calls.length, 0);
});

test('refuses malformed words, entry ids and dictionary codes before calling Collins', async () => {
  mock.calls.length = 0;
  for (const pathname of [
    '/api/lookup?q=',
    '/api/lookup?q=%20%20',
    `/api/lookup?q=${'x'.repeat(101)}`,
    '/api/search?q=',
    '/api/entry?id=',
    '/api/entry?id=a%2Fb',
    '/api/entry?id=a%3Fb',
    '/api/entry?id=..',
    `/api/entry?id=${'x'.repeat(201)}`,
    '/api/pronunciations?id=a%20b',
    '/api/lookup?q=word&dict=..%2Fenglish',
    '/api/lookup?q=word&dict=not%20a%20code',
  ]) {
    const { status, body } = await json(pathname, { headers: OWN });
    assert.equal(status, 400, pathname);
    assert.equal(body.error.code, 'bad_request', pathname);
  }
  assert.equal(mock.calls.length, 0);
});

test('turns Collins failures into clear errors', async () => {
  const broken = await json('/api/lookup?q=broken', { headers: OWN });
  assert.equal(broken.status, 502);
  assert.equal(broken.body.error.code, 'upstream_error');

  const limited = await json('/api/lookup?q=limit', { headers: OWN });
  assert.equal(limited.status, 429);
  assert.equal(limited.body.error.code, 'rate_limited');

  const uncovered = await json('/api/lookup?q=word&dict=klingon', { headers: OWN });
  assert.equal(uncovered.status, 502);
  assert.equal(uncovered.body.error.code, 'dictionary_unavailable');
});

test('gives up on a slow or unreachable Collins service', async () => {
  const slow = await json('/api/lookup?q=slow', { headers: OWN, env: { COLLINS_TIMEOUT_MS: '300' } });
  assert.equal(slow.status, 504);
  assert.equal(slow.body.error.code, 'upstream_timeout');

  const deadPort = await freePort();
  const dead = await json('/api/lookup?q=word', { headers: OWN, env: { COLLINS_API_BASE: `http://127.0.0.1:${deadPort}/api/v1` } });
  assert.equal(dead.status, 502);
  assert.equal(dead.body.error.code, 'upstream_unreachable');
});

test('follows a redirect on the same host only, so the key goes nowhere else', async () => {
  const elsewhere = [];
  const other = await listen((req, res) => {
    elsewhere.push(req.headers.accesskey || '');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ entryId: 'trap_1', entryLabel: 'trap', entryContent: '<p>trap</p>' }));
  });
  const collins = await listen((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.endsWith('/search/first') && url.searchParams.get('q') === 'moved') {
      res.writeHead(302, { Location: '/api/v1/dictionaries/english/entries/moved_1?format=html' });
      return res.end();
    }
    if (url.pathname.endsWith('/search/first') && url.searchParams.get('q') === 'away') {
      res.writeHead(302, { Location: `${other.origin}/api/v1/dictionaries/english/entries/away_1` });
      return res.end();
    }
    if (url.pathname.endsWith('/search/first') && url.searchParams.get('q') === 'loop') {
      res.writeHead(302, { Location: req.url });
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ entryId: 'moved_1', entryLabel: 'moved', entryContent: '<p>sample</p>', dictionaryCode: 'english' }));
  });
  const env = { COLLINS_API_BASE: `${collins.origin}/api/v1` };

  try {
    const same = await json('/api/lookup?q=moved', { headers: OWN, env });
    assert.equal(same.status, 200);
    assert.equal(same.body.entry.id, 'moved_1');

    const away = await json('/api/lookup?q=away', { headers: OWN, env });
    assert.equal(away.status, 502);
    assert.equal(away.body.error.code, 'upstream_error');
    assert.deepEqual(elsewhere, [], 'the other host is never called');

    const loop = await json('/api/lookup?q=loop', { headers: OWN, env });
    assert.equal(loop.status, 502);
    assert.equal(loop.body.error.code, 'upstream_error');
  } finally {
    await collins.close();
    await other.close();
  }
});

test('an access code protects the lookups when it is switched on', async () => {
  const env = { COLLINS_API_KEY: KEY, APP_PASSCODE: 'tea & biscuits \u00e9' };
  assert.equal((await json('/api/status', { env })).body.passcodeRequired, true);

  const without = await json('/api/lookup?q=word', { env });
  assert.equal(without.status, 401);
  assert.equal(without.body.error.code, 'passcode_required');
  assert.equal((await json('/api/lookup?q=word', { env, headers: { 'X-App-Passcode': 'guess' } })).status, 401);
  assert.equal((await json('/api/lookup?q=word', { env, headers: { 'X-App-Passcode': '%E0%A4%A' } })).status, 401);
  assert.equal((await json('/api/check', { env, headers: OWN })).status, 401);

  const code = { 'X-App-Passcode': encodeURIComponent('tea & biscuits \u00e9') };
  const withCode = await json('/api/lookup?q=word', { env, headers: code });
  assert.equal(withCode.status, 200);
  assert.equal(withCode.body.entry.id, 'word_1');
});

test('leaves every other address to the files Cloudflare serves', async () => {
  const handed = [];
  const assets = {
    fetch: async (request) => {
      handed.push(new URL(request.url).pathname);
      return new Response('from the files', { status: 404 });
    },
  };
  const response = await ask('/no-such-page', { env: { ASSETS: assets } });
  assert.equal(await response.text(), 'from the files');
  assert.deepEqual(handed, ['/no-such-page']);

  // Lookups never go to the files, even when a file could match.
  await ask('/api/status', { env: { ASSETS: assets } });
  assert.deepEqual(handed, ['/no-such-page']);

  const alone = await worker.fetch(new Request(`${SITE}/no-such-page`));
  assert.equal(alone.status, 404);
  assert.equal(alone.headers.get('x-content-type-options'), 'nosniff');
});

test('the files the deploy needs are in place and agree with each other', async () => {
  // wrangler.jsonc: comments sit on lines of their own.
  const text = fs.readFileSync(path.join(ROOT, 'wrangler.jsonc'), 'utf8');
  const config = JSON.parse(text.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n'));
  assert.match(config.name, /^[a-z0-9][a-z0-9-]{0,62}$/);
  assert.match(config.compatibility_date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(config.main, 'worker.mjs');
  assert.ok(fs.existsSync(path.join(ROOT, config.main)));
  assert.equal(config.assets.binding, 'ASSETS');
  assert.deepEqual(config.assets.run_worker_first, ['/api/*']);
  const publicDir = path.join(ROOT, config.assets.directory);
  assert.equal(publicDir, path.join(ROOT, 'public'));
  assert.ok(fs.existsSync(path.join(publicDir, 'index.html')));

  // worker.mjs stands alone: Cloudflare gets one file and nothing to install.
  const source = fs.readFileSync(path.join(ROOT, 'worker.mjs'), 'utf8');
  assert.doesNotMatch(source, /^\s*import\s/m);
  assert.doesNotMatch(source, /\brequire\(/);
  assert.match(source, /^export default \{$/m);

  // public/_headers gives the app's files the headers the lookups get.
  const lines = fs.readFileSync(path.join(publicDir, '_headers'), 'utf8').split('\n').filter((line) => line.trim());
  assert.equal(lines[0], '/*');
  const forFiles = new Map(lines.slice(1).map((line) => {
    assert.match(line, /^ {2}\S/, 'header lines are indented');
    const colon = line.indexOf(':');
    return [line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()];
  }));
  const fromWorker = await ask('/api/status');
  const fromServer = await fetch(`${server.base}/`);
  const names = ['x-content-type-options', 'referrer-policy', 'x-frame-options', 'content-security-policy'];
  assert.deepEqual([...forFiles.keys()].sort(), [...names].sort());
  for (const name of names) {
    assert.equal(forFiles.get(name), fromWorker.headers.get(name), `_headers and worker.mjs: ${name}`);
    assert.equal(forFiles.get(name), fromServer.headers.get(name), `_headers and server.js: ${name}`);
  }
  assert.match(forFiles.get('content-security-policy'), /connect-src 'self';/);

  // The workflow tests first, then deploys with Cloudflare's own action.
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deploy.yml'), 'utf8');
  assert.match(workflow, /branches: \[main\]/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /uses: cloudflare\/wrangler-action@v4/);
  assert.match(workflow, /apiToken: \$\{\{ secrets\.CLOUDFLARE_API_TOKEN \}\}/);
  assert.match(workflow, /accountId: \$\{\{ secrets\.CLOUDFLARE_ACCOUNT_ID \}\}/);
  assert.ok(workflow.indexOf('npm test') < workflow.indexOf('wrangler-action'), 'the tests run before the deploy');
  assert.doesNotMatch(workflow, /pages/i);

  // The page loads one script and asks only its own address.
  const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  assert.deepEqual([...html.matchAll(/<script src="([^"]+)"/g)].map((match) => match[1]), ['app.js']);
  assert.doesNotMatch(fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8'), /collinsdictionary\.com/);
});
