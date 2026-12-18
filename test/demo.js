'use strict';

/*
 * npm run demo
 * Runs the app against a small built-in sample dictionary, so you can see
 * how it looks and behaves before adding a Collins key.
 * Sample words: word, dictionary, serendipity, bank, light.
 */

const { createMock } = require('./mock-collins.js');

const mock = createMock({ key: 'demo-key' });
mock.server.listen(0, '127.0.0.1', () => {
  process.env.COLLINS_API_BASE = `http://127.0.0.1:${mock.server.address().port}/api/v1`;
  process.env.COLLINS_API_KEY = 'demo-key';
  process.env.COLLINS_DICT = 'english';
  process.env.APP_PASSCODE = '';

  const { server, config } = require('../server.js');
  server.listen(config.port, config.host, () => {
    console.log(`Dictionary demo (sample words only) at http://localhost:${config.port}`);
    console.log('Try: word, dictionary, serendipity, bank, light');
  });
});
