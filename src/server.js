'use strict';
// HTTP layer implementing RW/1 (see ../../PROTOCOL.md). Works against any
// backend object implementing the interface documented in backend-iface below.
//
// backend-iface:
//   getState() -> {state, detail}
//   getQR() -> string|null           (raw QR payload while state=qr)
//   pair(phone) -> Promise<string>   (8 char code)
//   logout() -> Promise
//   chats(n) -> Promise<[{jid,name,unread,ts,text,isGroup}]>
//   msgs(jid,n,before) -> Promise<[{id,fromMe,ts,status,sender,kind,text}]> oldest first
//   send(jid,text) -> Promise<id>
//   markRead(jid) -> Promise
//   thumbSource(id) -> Promise<Buffer|null>   raw image bytes
//   media(id) -> Promise<{buffer,mime}|null>
//   typing(jid,on) -> Promise
//   rejectCall(id) -> Promise
//   on('event', {type,jid,id,extra})

const http = require('http');
const QRCode = require('qrcode');
const { Jimp } = require('jimp');
const fs = require('fs');
const path = require('path');
const conv = require('./convert');

const MAX_N = 50, MAX_TEXT = 2000, MAX_WAIT = 30, EVENT_CAP = 500;

function esc(v) {
  return String(v == null ? '' : v).replace(/\\/g, '\\\\').replace(/\t/g, '\\t')
    .replace(/\r?\n|\r/g, '\\n');
}
function line(fields) { return fields.map(esc).join('\t') + '\n'; }
const FILTERS = ['all', 'unread', 'groups', 'archived', 'starred', 'fav'];
const CHATCTL = ['mute', 'unmute', 'archive', 'unarchive', 'pin', 'unpin', 'unread', 'clear', 'delete', 'block', 'unblock', 'ephemeral'];
const GROUPCTL = ['create', 'subject', 'desc', 'add', 'remove', 'promote', 'demote', 'leave', 'invite'];
const UPLOAD_KINDS = ['image', 'audio', 'video', 'document', 'ptt'];
const MAX_UPLOAD = 16 * 1024 * 1024, MAX_VIDEO = 8 * 1024 * 1024, MAX_AUDIO_SEC = 180, AVATAR_TTL = 24 * 3600 * 1000;
const MIMES = { pdf: 'application/pdf', txt: 'text/plain', jpg: 'image/jpeg', png: 'image/png', mp3: 'audio/mpeg', zip: 'application/zip',
  doc: 'application/msword', xls: 'application/vnd.ms-excel', sis: 'application/vnd.symbian.install', sisx: 'x-epoc/x-sisx-app' };
function mimeOf(name) { const e = String(name).split('.').pop().toLowerCase(); return MIMES[e] || 'application/octet-stream'; }
function msgLine(m) {
  return line([m.id, m.fromMe ? 1 : 0, m.ts | 0, m.status, m.sender || '', m.kind, String(m.text || '').slice(0, MAX_TEXT),
    m.quoteId || '', String(m.quoteText || '').slice(0, 120), m.reactions || '', m.flags || '', String(m.extra || '').slice(0, 300)]);
}
function clampN(v, d) {
  let n = parseInt(v, 10);
  if (!(n > 0)) n = d;
  return Math.min(n, MAX_N);
}

function createServer(backend, opts) {
  const token = opts.token || '';
  const cacheDir = opts.cacheDir || '';
  const noAvatar = new Map();
  const startedAt = Date.now();
  const version = opts.version || '0';
  let seq = 0;
  const events = [];
  const waiters = new Set();

  backend.on('event', (ev) => {
    seq++;
    events.push({ seq, type: ev.type, jid: ev.jid || '', id: ev.id || '', extra: ev.extra == null ? '' : ev.extra });
    if (events.length > EVENT_CAP) events.shift();
    // small coalescing delay so bursts arrive in one poll response
    setTimeout(() => { for (const w of Array.from(waiters)) w(); }, 30);
  });

  // generic action: validates required params, maps result to ok / ok<TAB>value / err<TAB>reason
  async function act(res, q, required, fn) {
    for (const r of required) if (!q.get(r)) return text(res, line(['err', r + ' required']));
    try {
      const v = await fn();
      return text(res, v == null || v === '' ? 'ok\n' : line(['ok', v]));
    } catch (e) { return text(res, line(['err', e.message || 'failed'])); }
  }

  function pollBody(since) {
    let out = line(['head', seq]);
    for (const e of events) if (e.seq > since) out += line([e.seq, e.type, e.jid, e.id, e.extra]);
    return out;
  }

  function send(res, code, type, body, extra) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
    res.writeHead(code, Object.assign({ 'Content-Type': type, 'Content-Length': buf.length, 'Connection': 'close', 'Cache-Control': 'no-store' }, extra || {}));
    res.end(buf);
  }
  const T = 'text/plain; charset=utf-8';
  const text = (res, body, code) => send(res, code || 200, T, body);

  async function handle(req, res) {
    const u = new URL(req.url, 'http://x');
    const q = u.searchParams;
    const p = u.pathname;
    if (req.method !== 'GET' && !(req.method === 'POST' && p === '/upload')) return text(res, 'err\tmethod\n', 405);
    if (!token || q.get('k') !== token) return text(res, 'forbidden\n', 403);

    switch (p) {
      case '/health': {
        return text(res, line(['ok', version, conv.hasFfmpeg() ? 1 : 0, Math.floor((Date.now() - startedAt) / 1000)]));
      }
      case '/status': {
        const s = backend.getState();
        return text(res, line([s.state, s.detail || '']));
      }
      case '/qr.png': {
        const s = backend.getState();
        const qr = s.state === 'qr' ? backend.getQR() : null;
        if (!qr) return text(res, 'not available\n', 404);
        // 240x240 exactly: pick integer module scale, then pad to 240.
        const probe = QRCode.create(qr, { errorCorrectionLevel: 'L' });
        const modules = probe.modules.size;
        const margin = 2;
        const scale = Math.max(1, Math.floor(240 / (modules + margin * 2)));
        const png = await QRCode.toBuffer(qr, { type: 'png', errorCorrectionLevel: 'L', margin, scale, color: { dark: '#000000ff', light: '#ffffffff' } });
        const img = await Jimp.read(png);
        const canvas = new Jimp({ width: 240, height: 240, color: 0xffffffff });
        canvas.composite(img, Math.floor((240 - img.bitmap.width) / 2), Math.floor((240 - img.bitmap.height) / 2));
        return send(res, 200, 'image/png', await canvas.getBuffer('image/png'));
      }
      case '/pair': {
        const phone = (q.get('phone') || '').replace(/\D/g, '');
        if (!phone) return text(res, 'err\tphone required\n');
        try {
          const code = await backend.pair(phone);
          return text(res, line(['ok', code]));
        } catch (e) { return text(res, line(['err', e.message || 'pair failed'])); }
      }
      case '/logout': {
        try { await backend.logout(); } catch (e) { /* still report */ }
        return text(res, 'ok\n');
      }
      case '/chats': {
        const n = clampN(q.get('n'), 30);
        const filter = FILTERS.includes(q.get('filter')) ? q.get('filter') : 'all';
        const rows = await backend.chats(n, filter);
        return text(res, rows.slice(0, n).map((c) =>
          line([c.jid, c.name, c.unread | 0, c.ts | 0, String(c.text || '').slice(0, 60), c.isGroup ? 1 : 0, c.flags || '', String(c.draft || '').slice(0, 200)])).join(''));
      }
      case '/msgs': {
        const jid = q.get('jid');
        if (!jid) return text(res, 'err\tjid required\n');
        const n = clampN(q.get('n'), 30);
        const rows = await backend.msgs(jid, n, q.get('before') || '');
        return text(res, rows.slice(-n).map(msgLine).join(''));
      }
      case '/send': {
        const jid = q.get('jid'), t = q.get('text');
        if (!jid || !t) return text(res, 'err\tjid and text required\n');
        try {
          const id = await backend.send(jid, t.slice(0, MAX_TEXT), q.get('quote') || '');
          return text(res, line(['ok', id]));
        } catch (e) { return text(res, line(['err', e.message || 'send failed'])); }
      }
      case '/read': {
        const jid = q.get('jid');
        if (!jid) return text(res, 'err\tjid required\n');
        try { await backend.markRead(jid); } catch (e) { return text(res, line(['err', e.message])); }
        return text(res, 'ok\n');
      }
      case '/thumb': {
        const id = q.get('id');
        let w = parseInt(q.get('w'), 10);
        if (!(w > 0)) w = 120;
        w = Math.min(w, 160);
        let src = id ? await backend.thumbSource(id) : null;
        if (!src) return text(res, 'not found\n', 404);
        try {
          const kind = conv.sniff(src);
          if ((kind === 'webp' || kind === 'other') && !conv.hasFfmpeg()) return text(res, 'err\tffmpeg not available\n');
          if (kind === 'webp') src = await conv.webpToPng(src, w);
          else if (kind === 'other') src = await conv.videoFrame(src);
          const img = await Jimp.read(src);
          img.scaleToFit({ w, h: w });
          return send(res, 200, 'image/jpeg', await img.getBuffer('image/jpeg', { quality: 60 }));
        } catch (e) { return text(res, 'not found\n', 404); }
      }
      case '/media': {
        const id = q.get('id');
        const m = id ? await backend.media(id) : null;
        if (!m) return text(res, 'not found\n', 404);
        const extra = m.name ? { 'X-Name': encodeURIComponent(String(m.name)) } : {};
        return send(res, 200, m.mime || 'application/octet-stream', m.buffer, extra);
      }
      case '/sticker': {
        const id = q.get('id');
        let w = parseInt(q.get('w'), 10);
        if (!(w > 0)) w = 96;
        w = Math.min(w, 256);
        const src = id ? await backend.thumbSource(id) : null;
        if (!src) return text(res, 'not found\n', 404);
        if (conv.sniff(src) === 'webp' && !conv.hasFfmpeg()) return text(res, 'err\tffmpeg not available\n');
        try {
          const png = conv.sniff(src) === 'webp' ? await conv.webpToPng(src, w) : src;
          const img = await Jimp.read(png);
          img.scaleToFit({ w, h: w });
          return send(res, 200, 'image/png', await img.getBuffer('image/png'));
        } catch (e) { return text(res, 'not found\n', 404); }
      }
      case '/audio': {
        const id = q.get('id');
        const m = id ? await backend.media(id) : null;
        if (!m) return text(res, 'not found\n', 404);
        if (!conv.hasFfmpeg()) return text(res, 'err\tffmpeg not available\n');
        const amr = q.get('fmt') === 'amr';
        try {
          const out = amr ? await conv.toAmr(m.buffer, MAX_AUDIO_SEC) : await conv.toWav(m.buffer, MAX_AUDIO_SEC);
          return send(res, 200, amr ? 'audio/amr' : 'audio/wav', out);
        } catch (e) { return text(res, line(['err', e.message]), 500); }
      }
      case '/video': {
        const id = q.get('id');
        const m = id ? await backend.media(id) : null;
        if (!m) return text(res, 'not found\n', 404);
        if (!conv.hasFfmpeg()) return text(res, 'err\tffmpeg not available\n');
        try {
          const out = await conv.to3gp(m.buffer);
          if (out.length > MAX_VIDEO) return text(res, 'err\ttoo big\n', 413);
          return send(res, 200, 'video/3gpp', out);
        } catch (e) { return text(res, line(['err', e.message]), 500); }
      }
      case '/avatar': {
        const jid = q.get('jid');
        if (!jid) return text(res, 'err\tjid required\n');
        let w = parseInt(q.get('w'), 10);
        if (!(w > 0)) w = 64;
        w = Math.min(w, 160);
        const cf = cacheDir ? path.join(cacheDir, jid.replace(/[^A-Za-z0-9@._-]/g, '_') + '_' + w + '.jpg') : '';
        try {
          if (cf) { const st = fs.statSync(cf); if (Date.now() - st.mtimeMs < AVATAR_TTL) return send(res, 200, 'image/jpeg', fs.readFileSync(cf)); }
        } catch (e) { /* miss */ }
        if (noAvatar.get(jid) > Date.now()) return text(res, 'not found\n', 404);
        let src = null;
        try { src = await backend.avatarSource(jid); } catch (e) { src = null; }
        if (!src) { noAvatar.set(jid, Date.now() + 600000); return text(res, 'not found\n', 404); }
        try {
          const img = await Jimp.read(src);
          img.scaleToFit({ w, h: w });
          const out = await img.getBuffer('image/jpeg', { quality: 70 });
          if (cf) { try { fs.mkdirSync(cacheDir, { recursive: true }); fs.writeFileSync(cf, out); } catch (e) { /* ignore */ } }
          return send(res, 200, 'image/jpeg', out);
        } catch (e) { return text(res, 'not found\n', 404); }
      }
      case '/upload': {
        if (req.method !== 'POST') return text(res, 'err\tmethod\n', 405);
        const jid = q.get('jid'), kind = q.get('kind');
        const len = parseInt(req.headers['content-length'], 10);
        if (!jid || !UPLOAD_KINDS.includes(kind)) { req.resume(); return text(res, 'err\tjid and valid kind required\n'); }
        if (!(len > 0)) { req.resume(); return text(res, 'err\tcontent-length required\n', 411); }
        if (len > MAX_UPLOAD) { req.resume(); return text(res, 'err\ttoo big\n', 413); }
        const chunks = []; let got = 0;
        await new Promise((resolve, reject) => {
          req.on('data', (c) => { got += c.length; if (got <= MAX_UPLOAD) chunks.push(c); });
          req.on('end', resolve); req.on('error', reject); req.on('aborted', () => reject(new Error('aborted')));
        });
        const buf = Buffer.concat(chunks);
        if (buf.length !== len) return text(res, 'err\tbody length mismatch\n');
        if (kind !== 'image' && kind !== 'document' && !conv.hasFfmpeg()) return text(res, 'err\tffmpeg not available\n');
        try {
          const name = (q.get('name') || '').replace(/[\/\\]/g, '_').slice(0, 100);
          const o = { name, caption: (q.get('caption') || '').slice(0, MAX_TEXT), quote: q.get('quote') || '' };
          if (kind === 'image') { o.buffer = buf; o.mime = conv.sniff(buf) === 'png' ? 'image/png' : 'image/jpeg'; }
          else if (kind === 'document') { o.buffer = buf; o.mime = mimeOf(name); o.name = name || 'file'; }
          else if (kind === 'ptt') { o.buffer = await conv.toPtt(buf); o.mime = 'audio/ogg; codecs=opus'; o.seconds = await conv.duration(o.buffer, '.ogg'); }
          else if (kind === 'audio') { o.buffer = await conv.toAac(buf); o.mime = 'audio/mp4'; o.seconds = await conv.duration(o.buffer, '.m4a'); }
          else { o.buffer = await conv.toMp4(buf); o.mime = 'video/mp4'; o.seconds = await conv.duration(o.buffer, '.mp4'); }
          const id = await backend.sendMedia(jid, kind, o);
          return text(res, line(['ok', id]));
        } catch (e) { return text(res, line(['err', e.message || 'upload failed'])); }
      }
      case '/poll': {
        const since = parseInt(q.get('since'), 10) || 0;
        let wait = parseInt(q.get('wait'), 10);
        if (!(wait >= 0)) wait = 25;
        wait = Math.min(wait, MAX_WAIT);
        if (seq > since || wait === 0) return text(res, pollBody(since));
        return new Promise((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return; done = true;
            clearTimeout(timer); waiters.delete(finish);
            text(res, pollBody(since)); resolve();
          };
          const timer = setTimeout(finish, wait * 1000);
          waiters.add(finish);
          req.on('close', () => { if (!done) { done = true; clearTimeout(timer); waiters.delete(finish); resolve(); } });
        });
      }
      case '/typing': {
        const jid = q.get('jid');
        if (!jid) return text(res, 'err\tjid required\n');
        try { await backend.typing(jid, q.get('on') !== '0'); } catch (e) { /* best effort */ }
        return text(res, 'ok\n');
      }
      case '/rejectcall': {
        try { await backend.rejectCall(q.get('id') || ''); } catch (e) { return text(res, line(['err', e.message])); }
        return text(res, 'ok\n');
      }
      case '/react': return act(res, q, ['id'], () => backend.react(q.get('id'), q.get('emoji') || ''));
      case '/edit': return act(res, q, ['id', 'text'], () => backend.edit(q.get('id'), q.get('text').slice(0, MAX_TEXT)));
      case '/delete': return act(res, q, ['id'], () => backend.del(q.get('id'), q.get('everyone') === '1'));
      case '/forward': return act(res, q, ['id', 'jid'], () => backend.forward(q.get('id'), q.get('jid')));
      case '/star': return act(res, q, ['id'], () => backend.star(q.get('id'), q.get('on') !== '0'));
      case '/location': {
        const lat = Number(q.get('lat')), lon = Number(q.get('lon'));
        if (!q.get('jid') || q.get('lat') == null || q.get('lon') == null || !(Math.abs(lat) <= 90) || !(Math.abs(lon) <= 180)) return text(res, 'err\tjid, lat, lon required\n');
        return act(res, q, [], () => backend.location(q.get('jid'), lat, lon, (q.get('label') || '').slice(0, 200)));
      }
      case '/msginfo': {
        if (!q.get('id')) return text(res, 'err\tid required\n');
        try {
          const rows = await backend.msginfo(q.get('id'));
          return text(res, rows.slice(0, 100).map((r) => line([r.type, r.ts | 0, r.name || ''])).join(''));
        } catch (e) { return text(res, line(['err', e.message])); }
      }
      case '/contacts': {
        const rows = await backend.contacts(q.get('q') || '');
        return text(res, rows.slice(0, 50).map((c) => line([c.jid, c.name, c.number, String(c.about || '').slice(0, 100)])).join(''));
      }
      case '/search': {
        const qq = q.get('q') || '';
        if (!qq) return text(res, 'err\tq required\n');
        const r = await backend.search(qq);
        return text(res, r.chats.slice(0, 20).map((c) => line(['chat', c.jid, c.name])).join('') +
          r.msgs.slice(0, 30).map((m) => line(['msg', m.jid, m.id, m.ts | 0, String(m.text || '').slice(0, 60)])).join(''));
      }
      case '/msgsearch': {
        if (!q.get('jid') || !q.get('q')) return text(res, 'err\tjid and q required\n');
        const n = clampN(q.get('n'), 30);
        const rows = await backend.msgsearch(q.get('jid'), q.get('q'), n);
        return text(res, rows.slice(-n).map(msgLine).join(''));
      }
      case '/newchat': {
        const num = (q.get('number') || '').replace(/\D/g, '');
        if (!num) return text(res, 'err\tnumber required\n');
        try {
          const jid = await backend.newchat(num);
          return text(res, jid ? line(['ok', jid]) : 'err\tnot on whatsapp\n');
        } catch (e) { return text(res, line(['err', e.message])); }
      }
      case '/chatinfo': {
        if (!q.get('jid')) return text(res, 'err\tjid required\n');
        try {
          const i = await backend.chatinfo(q.get('jid'));
          let out = line(['name', i.name]) + line(['about', i.about || '']) + line(['number', i.number || '']) + line(['jid', i.jid]) + line(['avatar', i.avatar ? 1 : 0]);
          if (i.group) {
            const g = i.group;
            out += line(['desc', String(g.desc || '').slice(0, 500)]) + line(['owner', g.owner || '']) + line(['created', g.created | 0]) + line(['members', g.members.length]);
          }
          out += line(['muted', i.muted ? 1 : 0]) + line(['blocked', i.blocked ? 1 : 0]) + line(['ephemeral', i.ephemeral | 0]);
          if (i.group) out += i.group.members.slice(0, 100).map((m) => line(['member', m.jid, m.name, m.role || ''])).join('');
          return text(res, out);
        } catch (e) { return text(res, line(['err', e.message])); }
      }
      case '/chatctl': {
        const a = q.get('a');
        if (!q.get('jid') || !CHATCTL.includes(a)) return text(res, 'err\tjid and valid a required\n');
        return act(res, q, [], () => backend.chatctl(q.get('jid'), a, q.get('v') || ''));
      }
      case '/group': {
        const a = q.get('a');
        if (!GROUPCTL.includes(a)) return text(res, 'err\tvalid a required\n');
        if (a !== 'create' && !q.get('jid')) return text(res, 'err\tjid required\n');
        return act(res, q, [], () => backend.group(a, q.get('jid') || '', (q.get('v') || '').slice(0, 1000), q.get('p') || ''));
      }
      case '/me': {
        const m = await backend.profile();
        return text(res, line(['name', m.name]) + line(['about', m.about || '']) + line(['number', m.number]));
      }
      case '/setme': {
        if (q.get('name') == null && q.get('about') == null) return text(res, 'err\tname or about required\n');
        return act(res, q, [], () => backend.setme(q.get('name'), q.get('about')));
      }
      case '/presence': return act(res, q, ['jid'], () => backend.presence(q.get('jid'), q.get('on') !== '0'));
      case '/statuses': {
        const rows = await backend.statuses();
        return text(res, rows.slice(0, 50).map((r) => line([r.jid, r.name, r.count | 0, r.ts | 0])).join(''));
      }
      case '/status_items': {
        if (!q.get('jid')) return text(res, 'err\tjid required\n');
        const rows = await backend.statusItems(q.get('jid'));
        return text(res, rows.slice(0, 50).map((r) => line([r.id, r.ts | 0, r.kind, String(r.text || '').slice(0, 200)])).join(''));
      }
      default:
        return text(res, 'not found\n', 404);
    }
  }

  const server = http.createServer((req, res) => {
    Promise.resolve(handle(req, res)).catch((e) => {
      if (!res.headersSent) text(res, line(['err', e.message || 'internal']), 500);
      else res.end();
    });
  });
  server.keepAliveTimeout = 0;
  return server;
}

module.exports = { createServer, esc };
