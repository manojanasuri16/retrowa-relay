'use strict';
// Embedded entry (Android): node src/embedded.js
// Env: PORT, TOKEN, DATA_DIR, HOST, FFMPEG_PATH, FFPROBE_PATH, LOG_FILE (rotated at ~1 MB), LOG_LEVEL.
// Exit codes: 0 clean shutdown, 2 fatal config error, 1 runtime startup failure.
const fs = require('fs');
const path = require('path');
const { load } = require('./config');
const { createLogStream, redirectConsole } = require('./logfile');

function fatal(msg) { process.stderr.write('retrowa-embedded: ' + msg + '\n'); process.exit(2); }

const cfg = load();
if (!cfg.token) fatal('TOKEN is not set (env TOKEN is required)');
if (!(cfg.port > 0 && cfg.port < 65536)) fatal('PORT is invalid: ' + process.env.PORT);
try {
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  fs.accessSync(cfg.dataDir, fs.constants.W_OK);
} catch (e) { fatal('DATA_DIR is not writable: ' + cfg.dataDir + ' (' + e.code + ')'); }

let log = console;
if (cfg.logFile) {
  try {
    const stream = createLogStream(path.resolve(cfg.logFile), 1024 * 1024);
    cfg.logStream = stream; // pino writes through this too
    redirectConsole(stream);
    log = console;
  } catch (e) { fatal('LOG_FILE is not writable: ' + cfg.logFile + ' (' + e.code + ')'); }
}

process.on('uncaughtException', (e) => { console.error('uncaught', e); });
process.on('unhandledRejection', (e) => { console.error('unhandled rejection', e); });

const { startRelay } = require('./app');
startRelay(cfg, log).then((r) => {
  let n = 0;
  const bye = (sig) => {
    if (n++) return process.exit(0);
    console.log('received ' + sig + ', shutting down');
    r.stop().catch(() => {}).finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 4000).unref();
  };
  process.on('SIGTERM', () => bye('SIGTERM'));
  process.on('SIGINT', () => bye('SIGINT'));
}).catch((e) => {
  const m = e && e.code === 'EADDRINUSE' ? 'port ' + cfg.port + ' already in use' : e && e.code === 'EACCES' ? 'cannot bind ' + cfg.host + ':' + cfg.port : (e && e.message) || String(e);
  console.error('fatal: ' + m);
  process.stderr.write('retrowa-embedded: ' + m + '\n');
  process.exit(1);
});
