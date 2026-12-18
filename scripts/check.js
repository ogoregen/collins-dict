'use strict';

/*
 * Checks a Collins API key from the command line:  npm run check
 * It asks for the key (what you type is not shown), asks Collins which
 * dictionaries the key covers, then looks up one word. The key is not
 * saved and nothing is changed anywhere. It is here for when the app
 * says a key was not accepted and you want to see Collins's own answer.
 */

const readline = require('node:readline');
const { Writable } = require('node:stream');
const { config } = require('../server.js');

let apiKey = config.apiKey;

/** Reads one line without showing it on screen. */
function askHidden(question) {
  return new Promise((resolve) => {
    const silent = new Writable({ write(chunk, encoding, done) { done(); } });
    const reader = readline.createInterface({ input: process.stdin, output: silent, terminal: Boolean(process.stdin.isTTY) });
    process.stdout.write(question);
    let answered = false;
    reader.once('line', (line) => {
      answered = true;
      reader.close();
      process.stdout.write('\n');
      resolve(line.trim());
    });
    reader.once('close', () => {
      if (!answered) resolve('');
    });
  });
}

async function get(path) {
  const response = await fetch(`${config.apiBase}${path}`, {
    headers: { accessKey: apiKey, Accept: 'application/json' },
    redirect: 'manual',
    signal: AbortSignal.timeout(config.timeoutMs),
  });
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: response.status, data, text };
}

function explain(result) {
  if (result.data && result.data.errorMessage) return `${result.status} ${result.data.errorCode || ''} ${result.data.errorMessage}`.trim();
  return `${result.status} ${String(result.text || '').replace(/\s+/g, ' ').slice(0, 200)}`.trim();
}

async function main() {
  if (!apiKey) apiKey = await askHidden('Paste your Collins API key and press Enter: ');
  if (!apiKey) {
    console.log('No key given.');
    process.exitCode = 1;
    return;
  }
  if (!/^[\x21-\x7E]{1,256}$/.test(apiKey)) {
    console.log('That does not look like a key: it has spaces or unusual characters in it.');
    process.exitCode = 1;
    return;
  }
  console.log(`Asking ${config.apiBase} ...`);

  const list = await get('/dictionaries');
  if (list.status === 401 || list.status === 403) {
    console.log(`Collins did not accept the key (${explain(list)}). Check it for typos or spaces.`);
    process.exitCode = 1;
    return;
  }
  if (list.status !== 200 || !Array.isArray(list.data)) {
    console.log(`Unexpected answer when listing dictionaries: ${explain(list)}`);
    process.exitCode = 1;
    return;
  }

  console.log('The key works. It covers these dictionaries:');
  for (const item of list.data) {
    const mark = item.dictionaryCode === config.dictionary ? '  <- in use' : '';
    console.log(`  ${item.dictionaryCode}  (${item.dictionaryName})${mark}`);
  }
  if (!list.data.some((item) => item.dictionaryCode === config.dictionary)) {
    console.log(`\n"${config.dictionary}" is not in that list. Set COLLINS_DICT to one of the codes above (see .env.example).`);
    process.exitCode = 1;
    return;
  }

  const word = 'dictionary';
  const first = await get(`/dictionaries/${encodeURIComponent(config.dictionary)}/search/first?q=${word}&format=html`);
  if (first.status === 200 && first.data && typeof first.data.entryContent === 'string') {
    console.log(`\nLooked up "${word}": got the entry "${first.data.entryLabel}" (${first.data.entryContent.length} characters). All good.`);
  } else {
    console.log(`\nLooking up "${word}" did not return an entry: ${explain(first)}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.log(`Could not reach Collins: ${error.message}`);
  process.exitCode = 1;
});
