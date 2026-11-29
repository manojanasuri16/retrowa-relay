'use strict';
const { load } = require('./config');
const { startRelay } = require('./app');

const cfg = load();
if (!cfg.token) { console.error('TOKEN is not set (env TOKEN or config.json). Refusing to start.'); process.exit(1); }
startRelay(cfg).then((r) => {
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { r.stop().finally(() => process.exit(0)); });
}).catch((e) => { console.error('startup failed:', e.message); process.exit(1); });
