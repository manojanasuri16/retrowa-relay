'use strict';
// Tiny append-only log file with size rotation (file -> file.1), used by the embedded entry.
const fs = require('fs');
const path = require('path');

function createLogStream(file, maxBytes) {
  maxBytes = maxBytes || 1024 * 1024;
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  let size = 0;
  try { size = fs.statSync(file).size; } catch (e) { /* new file */ }
  function write(chunk) {
    const s = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    try {
      if (size + s.length > maxBytes) {
        try { fs.renameSync(file, file + '.1'); } catch (e) { /* ignore */ }
        size = 0;
      }
      fs.appendFileSync(file, s);
      size += s.length;
    } catch (e) { /* never crash on logging */ }
  }
  return { write };
}

// Route console.* (and process.stdout/stderr writes) into the log stream with timestamps.
function redirectConsole(stream) {
  const fmt = (args) => args.map((a) => (a instanceof Error ? (a.stack || a.message) : typeof a === 'string' ? a : require('util').inspect(a))).join(' ');
  for (const lvl of ['log', 'info', 'warn', 'error', 'debug']) {
    console[lvl] = (...args) => stream.write(new Date().toISOString() + ' ' + lvl + ' ' + fmt(args) + '\n');
  }
}

module.exports = { createLogStream, redirectConsole };
