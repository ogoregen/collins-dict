'use strict';

/*
 * A stand-in for the Collins API, for tests and for "npm run demo".
 * It answers the same addresses with the same JSON field names as the
 * Collins documentation describes. The entries are short samples written
 * for this project. They are not Collins content.
 */

const http = require('node:http');

const SPEAKER = '<a href="#" class="playback"><img src="https://example.invalid/speaker.gif" alt="Pronunciation" class="sound" style="cursor: pointer"/></a>';

/*
 * Builds an entry the way Collins lays its HTML out: a headword line in
 * span.inline, one div.hom per part of speech (later ones open with a
 * marker), div.sense blocks with padded numbers that run on across parts
 * of speech, and word forms, variants and derived words in span.inline.
 */
function entryHtml({ id, word, number, pron, audio, homs, etym, derived }) {
  const sound = audio
    ? `${SPEAKER}<audio type="pronunciation" title="${word}"><source type="audio/mpeg" src="${audio}"/>Your browser does not support HTML5 audio.</audio>`
    : '';
  const total = homs.reduce((sum, hom) => sum + hom.senses.length, 0);
  let n = 0;
  const body = homs.map((hom, index) => {
    const marker = index > 0 ? '<span> <br/>▷ </span>' : '';
    const forms = hom.forms
      ? `<span class="inline">${hom.forms.map((form) => `<span class="orth">${form}</span>`).join(', ')}</span>`
      : '';
    const senses = hom.senses.map((sense) => {
      n += 1;
      const num = total > 1 ? `<span class="sensenum">     ${n}. </span>` : '<span>     </span>';
      const also = sense.also ? `<span class="lbl">Also called</span><span class="inline">: <span class="orth">${sense.also}</span></span>` : '';
      const label = sense.label ? `<span class="lbl">${sense.label}</span><span> </span>` : '';
      const def = sense.def ? `<span class="def">${sense.def}</span>` : '';
      const related = sense.related ? `<span class="lbl">${sense.related[0].toLowerCase()}</span> ▶ ${sense.related[0]}: ${sense.related[1]}` : '';
      const example = sense.example ? `<span class="cit"> ⇒ <span class="quote">${sense.example}</span></span>` : '';
      const see = sense.see ? ` <span class="xr"><span class="lbl">See also</span><span> </span><a href="/api/v1/dictionaries/english/entries/${sense.see.id}">${sense.see.label}</a></span>` : '';
      const idiom = sense.idiom ? `<span class="re"><span class="xr"><span class="lbl">See</span><span> </span><a href="#">${sense.idiom}</a></span></span>` : '';
      return `<div class="sense">${num}${also}${label}${def}${related}${example}${see}${idiom}</div><!-- End of DIV sense-->`;
    }).join('');
    return `<div class="hom" id="${id}.${index + 1}">${marker}<span class="gramGrp"><span>\u00a0</span><span class="pos">${hom.pos}</span></span>${forms}${senses}</div>`;
  }).join('');
  const origin = etym ? `<span class="etym"><span>\u00a0</span>[${etym}]</span>` : '';
  const runOns = (derived || []).map((item) => `<div class="re"><span> &gt; </span><span class="inline"><span class="orth">${item.word}</span><span> (</span>${item.pron}<span>)</span></span>`
    + `<div class="hom"><span class="gramGrp"><span>\u00a0</span><span class="pos">${item.pos}</span></span></div></div>`).join('');
  return `<div class="entry_container"><div class="entry lang_en-gb" id="${id}"><span class="inline"><h1 class="hwd">${word}${number || ''}</h1>`
    + `<span> (</span><span class="pron" type="">${pron}${sound}</span><span>)</span></span>${body}${origin}${runOns}</div></div>`;
}

const ENTRIES = {
  serendipity_1: {
    label: 'serendipity',
    html: entryHtml({
      id: 'serendipity_1', word: 'serendipity', pron: 'ˌsɛrənˈdɪpɪtɪ',
      audio: 'https://example.invalid/media/serendipity.mp3',
      homs: [{ pos: 'noun', senses: [{ def: 'the knack of finding pleasant things by chance', example: 'it was pure serendipity that we met' }] }],
      etym: 'coined in the 18th century from a Persian fairy tale',
    }),
  },
  word_1: {
    label: 'word',
    html: entryHtml({
      id: 'word_1', word: 'word', pron: 'wɜːd',
      audio: 'https://example.invalid/media/word.mp3',
      homs: [
        { pos: 'noun', senses: [
          { def: 'a single unit of language that carries meaning', see: { id: 'dictionary_1', label: 'dictionary' } },
          { def: 'a short talk', example: 'can I have a word?' },
          { label: 'informal', def: 'news or information', example: 'any word from the office?' },
        ] },
        { pos: 'verb', senses: [{ def: 'to put into words', example: 'she worded the note with care' }] },
      ],
    }),
  },
  dictionary_1: {
    label: 'dictionary',
    html: entryHtml({
      id: 'dictionary_1', word: 'dictionary', pron: 'ˈdɪkʃənərɪ',
      homs: [{ pos: 'noun', senses: [
        { def: 'a book or app that lists words with their meanings' },
        { def: 'a list of terms used in one subject', example: 'a dictionary of music' },
      ] }],
    }),
  },
  bank_1: {
    label: 'bank',
    html: entryHtml({
      id: 'bank_1', word: 'bank', pron: 'bæŋk',
      audio: 'https://example.invalid/media/bank.mp3',
      homs: [{ pos: 'noun', senses: [{ def: 'a business that keeps and lends money' }, { def: 'a store of something kept for later use', example: 'a blood bank' }] }],
    }),
  },
  bank_2: {
    label: 'bank',
    html: entryHtml({
      id: 'bank_2', word: 'bank', pron: 'bæŋk',
      homs: [{ pos: 'noun', senses: [{ def: 'the sloping ground beside a river or lake' }] }],
    }),
  },
  // Two words spelled alike, laid out like a long Collins entry: Collins
  // numbers them in the label ("light 1") and runs the number onto the word.
  light_1: {
    label: 'light 1',
    html: entryHtml({
      id: 'light_1', word: 'light', number: '1', pron: 'laɪt',
      audio: 'https://example.invalid/media/light.mp3',
      homs: [
        { pos: 'noun', senses: [
          { def: 'the brightness that lets you see things', related: ['Related adjective', 'luminous'] },
          { def: 'a lamp or other thing that shines', example: 'turn the light off' },
          { also: 'beacon', label: 'nautical', def: 'a signal lamp on a coast' },
          { idiom: 'in the light of' },
        ] },
        { pos: 'adjective', forms: ['lighter', 'lightest'], senses: [
          { def: 'pale in colour', example: 'light blue' },
          { def: 'full of brightness', example: 'a light room' },
        ] },
        { pos: 'verb', forms: ['lights', 'lighting', 'lit'], senses: [{ def: 'to make something start to burn' }] },
      ],
      etym: 'Old English <em>lēoht</em>',
      derived: [{ word: 'lightish', pron: 'ˈlightish', pos: 'adjective' }, { word: 'lightness', pron: 'ˈlightness', pos: 'noun' }],
    }),
  },
  light_2: {
    label: 'light 2',
    html: entryHtml({
      id: 'light_2', word: 'light', number: '2', pron: 'laɪt',
      homs: [{ pos: 'adjective', forms: ['lighter', 'lightest'], senses: [{ def: 'not heavy' }] }],
    }),
  },
  // Hostile markup, to prove the app cleans what it shows.
  hostile_1: {
    label: 'hostile',
    html: '<div class="entry"><h1 class="hwd" onclick="window.__pwned = 1" style="position:fixed">hostile</h1>'
      + '<script>window.__pwned = 1</script><img src="x" onerror="window.__pwned = 1">'
      + '<a href="javascript:window.__pwned = 1">bad link</a> '
      + '<a href="https://example.com/safe">outside link</a>'
      + '<iframe src="https://example.com"></iframe><form><input name="x"><button>go</button></form>'
      + '<svg><script>window.__pwned = 1</script></svg>'
      + '<div class="sense"><span class="def">meant to do harm</span></div></div>',
  },
};

// A second dictionary, so the app has something to switch to.
const AMERICAN = {
  word_1: {
    label: 'word',
    html: entryHtml({
      id: 'word_1', word: 'word', pron: 'wɜrd',
      homs: [{ pos: 'noun', senses: [{ def: 'a unit of language, as this American sample has it' }] }],
    }),
  },
  color_1: {
    label: 'color',
    html: entryHtml({
      id: 'color_1', word: 'color', pron: 'ˈkʌlər',
      homs: [{ pos: 'noun', senses: [{ def: 'what the eye sees when light bounces off a thing' }] }],
    }),
  },
};

const DICTIONARIES = {
  english: { name: 'Sample English Dictionary (mock)', entries: null, words: null },
  american: { name: 'Sample American Dictionary (mock)', entries: AMERICAN, words: new Map([['word', 'word_1'], ['color', 'color_1']]) },
};

const WORDS = new Map([
  ['light', 'light_1'],
  ['serendipity', 'serendipity_1'],
  ['word', 'word_1'],
  ['words', 'word_1'],
  ['dictionary', 'dictionary_1'],
  ['bank', 'bank_1'],
  ['hostile', 'hostile_1'],
]);

const BRITISH = ENTRIES;
const BRITISH_WORDS = WORDS;

function createMock({ key = 'demo-key', dictionaries = ['english', 'american'] } = {}) {
  const calls = [];

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://mock');
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    calls.push({ path: url.pathname + url.search, key: req.headers.accesskey || '' });

    if (req.headers.accesskey !== key) return send(403, { errorCode: 'Forbidden', errorMessage: 'Invalid access key' });

    const path = url.pathname.replace(/^\/api\/v1/, '');
    if (path === '/dictionaries') {
      return send(200, dictionaries.map((code) => ({
        dictionaryCode: code, dictionaryName: DICTIONARIES[code].name, dictionaryUrl: `http://mock/api/v1/dictionaries/${code}`,
      })));
    }

    const match = path.match(/^\/dictionaries\/([^/]+)(\/.*)$/);
    if (!match) return send(404, { errorCode: 'NotFound', errorMessage: 'Not found' });
    const code = match[1];
    if (!dictionaries.includes(code)) return send(404, { errorCode: 'InvalidDictionary', errorMessage: 'Invalid dictionary code' });
    const ENTRIES = DICTIONARIES[code].entries || BRITISH;
    const WORDS = DICTIONARIES[code].words || BRITISH_WORDS;

    const rest = match[2];
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const asEntry = (id) => ({
      topics: [], dictionaryCode: code, entryLabel: ENTRIES[id].label, entryContent: ENTRIES[id].html,
      entryUrl: `http://mock/api/v1/dictionaries/${code}/entries/${id}`, format: 'html', entryId: id,
    });
    const asResult = (id) => ({ entryLabel: ENTRIES[id].label, entryUrl: `http://mock/api/v1/dictionaries/${code}/entries/${id}`, entryId: id });

    if (rest === '/search/first') {
      if (!q) return send(400, { errorCode: 'EmptyQuery', errorMessage: 'Search term not specified' });
      if (q === 'slow') return void setTimeout(() => send(404, { errorCode: 'InvalidEntryId', errorMessage: 'slow' }), 1500);
      if (q === 'broken') return send(500, { errorCode: 'ServerError', errorMessage: 'boom' });
      if (q === 'limit') return send(429, { errorCode: 'TooManyRequests', errorMessage: 'quota' });
      if (!WORDS.has(q)) return send(404, { errorCode: 'InvalidEntryId', errorMessage: 'Entry not found' });
      return send(200, asEntry(WORDS.get(q)));
    }
    if (rest === '/search/didyoumean') {
      const suggestions = q.startsWith('seren') ? ['serendipity'] : q.startsWith('dic') ? ['dictionary', 'diction'] : [];
      return send(200, { dictionaryCode: code, searchTerm: q, suggestions });
    }
    if (rest === '/search') {
      if (!q) return send(400, { errorCode: 'EmptyQuery', errorMessage: 'Search term not specified' });
      const ids = Object.keys(ENTRIES).filter((id) => ENTRIES[id].label.replace(/ \d+$/, '') === q);
      return send(200, { resultNumber: ids.length, results: ids.map(asResult), dictionaryCode: code, currentPageIndex: 1, pageNumber: 1 });
    }

    const entry = rest.match(/^\/entries\/([^/]+)(\/pronunciations)?$/);
    if (entry) {
      const id = decodeURIComponent(entry[1]);
      if (!ENTRIES[id]) return send(404, { errorCode: 'InvalidEntryId', errorMessage: 'Entry not found' });
      if (entry[2]) {
        const list = id === 'dictionary_1'
          ? [{ dictionaryCode: code, entryId: id, lang: 'uk', pronunciationUrl: 'https://example.invalid/media/dictionary.mp3' }]
          : [];
        return send(200, list);
      }
      return send(200, asEntry(id));
    }
    return send(404, { errorCode: 'NotFound', errorMessage: 'Not found' });
  });

  return { server, calls };
}

module.exports = { createMock, ENTRIES };
