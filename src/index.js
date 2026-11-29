'use strict';
const { load } = require('./config');
const { createServer } = require('./server');
const { BaileysBackend } = require('./baileys-backend');

const cfg = load();
if (!cfg.token) { console.error('TOKEN is not set (env TOKEN or config.json). Refusing to start.'); process.exit(1); }
const backend = new BaileysBackend(cfg);
const server = createServer(backend, { token: cfg.token, cacheDir: require('path').join(cfg.dataDir, 'avatars') });
server.listen(cfg.port, cfg.host, () => console.log('RetroWA relay on http://' + cfg.host + ':' + cfg.port));
backend.start().catch((e) => { console.error('baileys start failed', e); process.exit(1); });
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { backend.stopped = true; backend.store.flush(); process.exit(0); });
