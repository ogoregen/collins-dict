'use strict';

/*
 * npm test
 * Starts the real server against the stand-in Collins service and checks
 * every route, the guards, keys sent by a device, and that a key is never
 * sent back to a browser.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createMock } = require('./mock-collins.js');

const KEY = 'test-key-1234567890';
const ROOT = path.join(__dirname, '..');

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

async function startApp(env) {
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
      RATE_LIMIT_PER_MINUTE: '60',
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
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    get: (pathname, headers) => fetch(base + pathname, { headers }),
    json: async (pathname, headers) => {
      const response = await fetch(base + pathname, { headers });
      return { status: response.status, body: await response.json() };
    },
    stop: () => new Promise((resolve) => {
      child.once('exit', resolve);
      child.kill();
    }),
  };
}

let mock;
let mockBase;
let app;

test.before(async () => {
  mock = createMock({ key: KEY });
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  mockBase = `http://127.0.0.1:${mock.server.address().port}/api/v1`;
  app = await startApp({ COLLINS_API_KEY: KEY, COLLINS_API_BASE: mockBase });
});

test.after(async () => {
  await app.stop();
  await new Promise((resolve) => mock.server.close(resolve));
});

test('serves the app with safe headers', async () => {
  const response = await app.get('/');
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/html/);
  assert.match(response.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.match(html, /<title>Dictionary<\/title>/);

  for (const file of ['/styles.css', '/app.js', '/sw.js', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/icon-maskable-512.png', '/icons/apple-touch-icon.png', '/icons/favicon-48.png']) {
    const asset = await app.get(file);
    assert.equal(asset.status, 200, file);
  }
  assert.match((await app.get('/manifest.webmanifest')).headers.get('content-type'), /application\/manifest\+json/);
});

test('serves its own font files, so no other site is contacted for type', async () => {
  const css = await (await app.get('/styles.css')).text();
  const fonts = [...css.matchAll(/url\("(fonts\/[^"]+\.woff2)"\)/g)].map((m) => m[1]);
  assert.equal(fonts.length, 4);
  for (const font of fonts) {
    const response = await app.get(`/${font}`);
    assert.equal(response.status, 200, font);
    assert.equal(response.headers.get('content-type'), 'font/woff2');
  }
  assert.doesNotMatch(css, /https?:\/\//);
  assert.match((await app.get('/')).headers.get('content-security-policy'), /font-src 'self'/);
  assert.equal((await app.get('/fonts/LICENSE.txt')).status, 200);
});

test('every file the page, manifest and service worker point to exists', async () => {
  const html = await (await app.get('/')).text();
  const refs = [...html.matchAll(/(?:href|src)="([^"#]+)"/g)].map((m) => m[1]).filter((ref) => !/^https?:/.test(ref) && ref !== './');
  const manifest = await (await app.get('/manifest.webmanifest')).json();
  const sw = await (await app.get('/sw.js')).text();
  const shell = [...sw.matchAll(/^\s+'([^']+)',$/gm)].map((m) => m[1]);
  assert.ok(shell.includes('app.js') && shell.includes('styles.css'));
  for (const ref of new Set([...refs, ...manifest.icons.map((icon) => icon.src), ...shell])) {
    const response = await app.get(`/${ref.replace(/^\.\//, '')}`);
    assert.equal(response.status, 200, ref);
  }
});

test('revalidates files with an ETag', async () => {
  const first = await app.get('/app.js');
  const etag = first.headers.get('etag');
  assert.ok(etag);
  const second = await app.get('/app.js', { 'If-None-Match': etag });
  assert.equal(second.status, 304);
});

test('does not serve files outside the public folder', async () => {
  for (const attempt of ['/../server.js', '/..%2fserver.js', '/%2e%2e/%2e%2e/etc/passwd', '/.env', '/server.js', '/icons/../../package.json']) {
    const response = await app.get(attempt);
    const text = await response.text();
    assert.ok([400, 403, 404].includes(response.status), `${attempt} -> ${response.status}`);
    assert.doesNotMatch(text, /COLLINS_API_KEY|createServer|"scripts"/);
  }
});

test('reports status without revealing the key', async () => {
  const { status, body } = await app.json('/api/status');
  assert.equal(status, 200);
  assert.deepEqual(body, { ok: true, serverKey: true, passcodeRequired: false, dictionary: 'english' });
});

test('looks a word up and passes the key to Collins in the accessKey header', async () => {
  mock.calls.length = 0;
  const { status, body } = await app.json('/api/lookup?q=%20Word%20');
  assert.equal(status, 200);
  assert.equal(body.found, true);
  assert.equal(body.entry.id, 'word_1');
  assert.equal(body.entry.label, 'word');
  assert.match(body.entry.html, /class="hwd"/);
  assert.equal(mock.calls.length, 1);
  assert.equal(mock.calls[0].key, KEY);
  assert.match(mock.calls[0].path, /^\/api\/v1\/dictionaries\/english\/search\/first\?q=Word&format=html$/);
});

test('offers spelling suggestions when there is no entry', async () => {
  const { status, body } = await app.json('/api/lookup?q=serendipty');
  assert.equal(status, 200);
  assert.deepEqual(body, { found: false, query: 'serendipty', suggestions: ['serendipity'] });
});

test('fetches one entry by id, and says so when the id is unknown', async () => {
  const found = await app.json('/api/entry?id=bank_2');
  assert.equal(found.body.found, true);
  assert.equal(found.body.entry.id, 'bank_2');

  const missing = await app.json('/api/entry?id=nope_9');
  assert.equal(missing.status, 200);
  assert.equal(missing.body.found, false);

  const bad = await app.json('/api/entry?id=..%2F..%2Fsecret');
  assert.equal(bad.status, 400);
});

test('lists every entry for a word', async () => {
  const { body } = await app.json('/api/search?q=bank');
  assert.deepEqual(body.results, [{ id: 'bank_1', label: 'bank' }, { id: 'bank_2', label: 'bank' }]);
});

test('returns pronunciation audio links', async () => {
  const some = await app.json('/api/pronunciations?id=dictionary_1');
  assert.deepEqual(some.body.pronunciations, [{ lang: 'uk', url: 'https://example.invalid/media/dictionary.mp3' }]);
  const none = await app.json('/api/pronunciations?id=bank_2');
  assert.deepEqual(none.body.pronunciations, []);
});

test('rejects empty and oversized lookups', async () => {
  assert.equal((await app.json('/api/lookup?q=')).status, 400);
  assert.equal((await app.json('/api/lookup')).status, 400);
  assert.equal((await app.json(`/api/lookup?q=${'a'.repeat(101)}`)).status, 400);
});

test('turns Collins failures into clear errors', async () => {
  const broken = await app.json('/api/lookup?q=broken');
  assert.equal(broken.status, 502);
  assert.equal(broken.body.error.code, 'upstream_error');

  const limited = await app.json('/api/lookup?q=limit');
  assert.equal(limited.status, 429);
  assert.equal(limited.body.error.code, 'rate_limited');
});

test('only answers the app itself', async () => {
  assert.equal((await app.json('/api/lookup?q=word', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await app.json('/api/lookup?q=word', { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await app.json('/api/lookup?q=word', { 'Sec-Fetch-Site': 'same-origin' })).status, 200);
  assert.equal((await fetch(`${app.base}/api/lookup?q=word`, { method: 'POST' })).status, 405);
  assert.equal((await app.json('/api/nothing')).status, 404);
  assert.equal((await app.get('/api/lookup?q=word')).headers.get('access-control-allow-origin'), null);
});

test('never sends the server key to the browser', async () => {
  const paths = ['/', '/app.js', '/sw.js', '/styles.css', '/manifest.webmanifest', '/api/status', '/api/lookup?q=word', '/api/lookup?q=zzz', '/api/entry?id=word_1', '/api/search?q=bank', '/api/pronunciations?id=word_1', '/api/lookup?q=broken'];
  for (const pathname of paths) {
    const response = await app.get(pathname);
    const text = await response.text();
    assert.ok(!text.includes(KEY), `${pathname} body`);
    assert.ok(!JSON.stringify([...response.headers]).includes(KEY), `${pathname} headers`);
  }
});

test('says so when the key is wrong', async () => {
  const wrong = await startApp({ COLLINS_API_KEY: 'wrong-key', COLLINS_API_BASE: mockBase });
  try {
    const { status, body } = await wrong.json('/api/lookup?q=word');
    assert.equal(status, 403);
    assert.equal(body.error.code, 'key_rejected');

    // A device that brings its own key is not held back by the server's.
    const own = await wrong.json('/api/lookup?q=word', { 'X-Collins-Key': KEY });
    assert.equal(own.status, 200);
    assert.equal(own.body.entry.id, 'word_1');
  } finally {
    await wrong.stop();
  }
});

test('a device can bring its own key, and the server only passes it on', async () => {
  const bare = await startApp({ COLLINS_API_BASE: mockBase });
  try {
    assert.equal((await bare.json('/api/status')).body.serverKey, false);

    mock.calls.length = 0;
    const good = await bare.json('/api/lookup?q=word', { 'X-Collins-Key': ` ${KEY} ` });
    assert.equal(good.status, 200);
    assert.equal(good.body.entry.id, 'word_1');
    assert.equal(mock.calls.length, 1);
    assert.equal(mock.calls[0].key, KEY);

    for (const pathname of ['/api/entry?id=bank_2', '/api/search?q=bank', '/api/pronunciations?id=dictionary_1', '/api/lookup?q=serendipty']) {
      const response = await bare.get(pathname, { 'X-Collins-Key': KEY });
      const text = await response.text();
      assert.equal(response.status, 200, pathname);
      assert.ok(!text.includes(KEY), `${pathname} echoes the key`);
      assert.ok(!JSON.stringify([...response.headers]).includes(KEY), `${pathname} headers echo the key`);
    }
    assert.ok(mock.calls.every((call) => call.key === KEY));

    const wrong = await bare.json('/api/lookup?q=word', { 'X-Collins-Key': 'not-the-key' });
    assert.equal(wrong.status, 403);
    assert.equal(wrong.body.error.code, 'key_rejected');
    assert.ok(!JSON.stringify(wrong.body).includes('not-the-key'));

    // Things that cannot be a key are refused before Collins is asked.
    mock.calls.length = 0;
    for (const odd of ['has a space', 'x'.repeat(300), '']) {
      const refused = await bare.json('/api/lookup?q=word', { 'X-Collins-Key': odd });
      assert.equal(refused.status, 403, JSON.stringify(odd));
      assert.equal(refused.body.error.code, 'key_rejected');
    }
    assert.equal(mock.calls.length, 0);
  } finally {
    await bare.stop();
  }
});

test('checks a key with one real lookup', async () => {
  const bare = await startApp({ COLLINS_API_BASE: mockBase, APP_PASSCODE: 'open sesame' });
  const code = { 'X-App-Passcode': encodeURIComponent('open sesame') };
  try {
    mock.calls.length = 0;
    const good = await bare.json('/api/check', { ...code, 'X-Collins-Key': KEY });
    assert.equal(good.status, 200);
    assert.deepEqual(good.body, { ok: true });
    assert.equal(mock.calls.length, 1);
    assert.match(mock.calls[0].path, /\/dictionaries\/english\/search\/first\?q=dictionary/);

    const wrong = await bare.json('/api/check', { ...code, 'X-Collins-Key': 'not-the-key' });
    assert.equal(wrong.status, 403);
    assert.equal(wrong.body.error.code, 'key_rejected');

    const none = await bare.json('/api/check', code);
    assert.equal(none.status, 503);
    assert.equal(none.body.error.code, 'key_missing');

    // The check sits behind the access code like every other lookup.
    const locked = await bare.json('/api/check', { 'X-Collins-Key': KEY });
    assert.equal(locked.status, 401);
    assert.equal(locked.body.error.code, 'passcode_required');
  } finally {
    await bare.stop();
  }

  const other = await startApp({ COLLINS_API_BASE: mockBase, COLLINS_DICT: 'klingon' });
  try {
    const { status, body } = await other.json('/api/check', { 'X-Collins-Key': KEY });
    assert.equal(status, 502);
    assert.equal(body.error.code, 'dictionary_unavailable');
  } finally {
    await other.stop();
  }
});

test('says so when no key is set, and when the dictionary code is wrong', async () => {
  const bare = await startApp({ COLLINS_API_BASE: mockBase });
  try {
    assert.equal((await bare.json('/api/status')).body.serverKey, false);
    const { status, body } = await bare.json('/api/lookup?q=word');
    assert.equal(status, 503);
    assert.equal(body.error.code, 'key_missing');
  } finally {
    await bare.stop();
  }

  const other = await startApp({ COLLINS_API_KEY: KEY, COLLINS_API_BASE: mockBase, COLLINS_DICT: 'klingon' });
  try {
    const { status, body } = await other.json('/api/lookup?q=word');
    assert.equal(status, 502);
    assert.equal(body.error.code, 'dictionary_unavailable');
  } finally {
    await other.stop();
  }
});

test('lists the dictionaries that the key covers', async () => {
  mock.calls.length = 0;
  const { status, body } = await app.json('/api/dictionaries');
  assert.equal(status, 200);
  assert.equal(body.default, 'english');
  assert.deepEqual(body.dictionaries.map((item) => item.code), ['english', 'american']);
  assert.ok(body.dictionaries.every((item) => typeof item.name === 'string' && item.name.length > 0));
  assert.equal(mock.calls.length, 1);
  assert.equal(mock.calls[0].path, '/api/v1/dictionaries');
  assert.equal(mock.calls[0].key, KEY);
  assert.doesNotMatch(JSON.stringify(body), new RegExp(KEY));

  const wrong = await app.json('/api/dictionaries', { 'X-Collins-Key': 'not-the-key' });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.error.code, 'key_rejected');
});

test('looks words up in the dictionary the app asks for', async () => {
  mock.calls.length = 0;
  const american = await app.json('/api/lookup?q=color&dict=american');
  assert.equal(american.status, 200);
  assert.equal(american.body.found, true);
  assert.equal(american.body.entry.id, 'color_1');
  assert.equal(american.body.entry.dictionary, 'american');
  assert.match(mock.calls[0].path, /^\/api\/v1\/dictionaries\/american\/search\/first\?q=color&format=html$/);

  // The same id can be a different entry in another dictionary.
  const us = await app.json('/api/entry?id=word_1&dict=american');
  const uk = await app.json('/api/entry?id=word_1');
  assert.equal(us.body.entry.dictionary, 'american');
  assert.equal(uk.body.entry.dictionary, 'english');
  assert.notEqual(us.body.entry.html, uk.body.entry.html);

  const list = await app.json('/api/search?q=color&dict=american');
  assert.deepEqual(list.body.results, [{ id: 'color_1', label: 'color' }]);

  // With no dictionary named, the server's own default is used.
  mock.calls.length = 0;
  await app.json('/api/lookup?q=word&dict=');
  assert.match(mock.calls[0].path, /\/dictionaries\/english\//);
});

test('refuses dictionary codes that are malformed or not covered by the key', async () => {
  mock.calls.length = 0;
  for (const bad of ['..%2Fsecret', 'a%20b', 'english%2Fx', '-english', 'x'.repeat(61)]) {
    const { status, body } = await app.json(`/api/lookup?q=word&dict=${bad}`);
    assert.equal(status, 400, bad);
    assert.equal(body.error.code, 'bad_request');
  }
  assert.equal(mock.calls.length, 0, 'a malformed code never reaches Collins');

  const { status, body } = await app.json('/api/lookup?q=word&dict=klingon');
  assert.equal(status, 502);
  assert.equal(body.error.code, 'dictionary_unavailable');
});

test('keeps the number Collins gives to words that are spelled alike', async () => {
  const { body } = await app.json('/api/lookup?q=light');
  assert.equal(body.entry.id, 'light_1');
  assert.equal(body.entry.label, 'light 1');
  const list = await app.json('/api/search?q=light');
  assert.deepEqual(list.body.results, [{ id: 'light_1', label: 'light 1' }, { id: 'light_2', label: 'light 2' }]);
});

test('gives up on a slow or unreachable Collins service', async () => {
  const slow = await startApp({ COLLINS_API_KEY: KEY, COLLINS_API_BASE: mockBase, COLLINS_TIMEOUT_MS: '300' });
  try {
    const { status, body } = await slow.json('/api/lookup?q=slow');
    assert.equal(status, 504);
    assert.equal(body.error.code, 'upstream_timeout');
  } finally {
    await slow.stop();
  }

  const deadPort = await freePort();
  const dead = await startApp({ COLLINS_API_KEY: KEY, COLLINS_API_BASE: `http://127.0.0.1:${deadPort}/api/v1` });
  try {
    const { status, body } = await dead.json('/api/lookup?q=word');
    assert.equal(status, 502);
    assert.equal(body.error.code, 'upstream_unreachable');
  } finally {
    await dead.stop();
  }
});

test('access code and rate limit protect the key when they are switched on', async () => {
  const locked = await startApp({ COLLINS_API_KEY: KEY, COLLINS_API_BASE: mockBase, APP_PASSCODE: 'tea & biscuits é', RATE_LIMIT_PER_MINUTE: '3' });
  try {
    assert.equal((await locked.json('/api/status')).body.passcodeRequired, true);

    const without = await locked.json('/api/lookup?q=word');
    assert.equal(without.status, 401);
    assert.equal(without.body.error.code, 'passcode_required');
    assert.equal((await locked.json('/api/lookup?q=word', { 'X-App-Passcode': 'guess' })).status, 401);

    const code = { 'X-App-Passcode': encodeURIComponent('tea & biscuits é') };
    for (let i = 0; i < 3; i += 1) {
      assert.equal((await locked.json('/api/lookup?q=word', code)).status, 200);
    }
    const fourth = await locked.json('/api/lookup?q=word', code);
    assert.equal(fourth.status, 429);
    assert.equal(fourth.body.error.code, 'rate_limited');
  } finally {
    await locked.stop();
  }
});
