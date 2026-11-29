'use strict';
const fs = require('fs');
const path = require('path');

function load() {
  let file = {};
  try {
    file = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
  } catch (e) { /* optional */ }
  const e = process.env;
  return {
    port: parseInt(e.PORT || file.PORT || file.port || '1760', 10),
    token: e.TOKEN || file.TOKEN || file.token || '',
    dataDir: path.resolve(e.DATA_DIR || file.DATA_DIR || file.dataDir || path.join(__dirname, '..', 'data')),
    host: e.HOST || file.HOST || '0.0.0.0',
  };
}
module.exports = { load };
