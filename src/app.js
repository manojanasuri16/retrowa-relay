'use strict';
// Shared startup used by index.js (CLI) and embedded.js (Android).
const path = require('path');
const conv = require('./convert');
const { createServer } = require('./server');
const { BaileysBackend } = require('./baileys-backend');
const VERSION = require('../package.json').version;

async function startRelay(cfg, log) {
  log = log || console;
  conv.configure({ ffmpeg: cfg.ffmpegPath, ffprobe: cfg.ffprobePath });
  const tools = await conv.check();
  log.log('tools: ffmpeg=' + (tools.ffmpeg ? 'yes' : 'MISSING') + ' (' + tools.ffmpegPath + ') ffprobe=' + (tools.ffprobe ? 'yes' : 'MISSING') + ' (' + tools.ffprobePath + ')');
  if (!tools.ffmpeg) log.warn('ffmpeg not available: audio/video/sticker/upload-conversion endpoints will answer "err<TAB>ffmpeg not available"');
  const backend = new BaileysBackend(cfg);
  const server = createServer(backend, { token: cfg.token, cacheDir: path.join(cfg.dataDir, 'avatars'), version: VERSION });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, cfg.host, () => { server.removeListener('error', reject); resolve(); });
  });
  log.log('RetroWA relay ' + VERSION + ' on http://' + cfg.host + ':' + cfg.port);
  backend.start().catch((e) => { log.error('baileys start failed', e); process.exit(1); });
  let closing = false;
  async function stop() {
    if (closing) return; closing = true;
    await backend.shutdown();
    await new Promise((r) => { server.close(() => r()); setTimeout(r, 1500).unref(); });
  }
  return { backend, server, stop };
}
module.exports = { startRelay, VERSION };
