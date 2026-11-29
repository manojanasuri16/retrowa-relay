'use strict';
// Runs the HTTP layer against a fake backend; no WhatsApp account needed.
const EventEmitter = require('events');
const assert = require('assert');
const { Jimp } = require('jimp');
const { spawnSync } = require('child_process');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { createServer } = require('../src/server');
const conv = require('../src/convert');
const { classify, mapStatus } = require('../src/baileys-backend');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rwtest-'));
function sh(cmd, args) { const r = spawnSync(cmd, args); if (r.status !== 0) throw new Error(cmd + ' failed: ' + r.stderr); }
function fixture(name, cmd, args) { const f = path.join(TMP, name); sh(cmd, args.concat([f])); return fs.readFileSync(f); }
const FF = ['-hide_banner', '-loglevel', 'error', '-y'];
const OGG = fixture('a.ogg', 'ffmpeg', FF.concat(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:a', 'libopus']));
const WAV = fixture('a.wav', 'ffmpeg', FF.concat(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-ar', '8000', '-ac', '1']));
const MP4 = fixture('v.mp4', 'ffmpeg', FF.concat(['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10:duration=1', '-f', 'lavfi', '-i', 'sine=duration=1', '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac']));
const WEBP = fixture('s.webp', 'ffmpeg', FF.concat(['-f', 'lavfi', '-i', 'color=c=red:s=300x200:d=1', '-frames:v', '1', '-c:v', 'libwebp', '-lossless', '1']));
const T = (b) => b.toString('hex');

class Mock extends EventEmitter {
  constructor() { super(); this.st = { state: 'qr', detail: '' }; this.read = []; this.calls = []; this.avatarCalls = 0; }
  getState() { return this.st; }
  getQR() { return '2@fakeqrpayload,abcdef,ghijkl,mnop=='; }
  async pair(p) { if (p === '000') throw new Error('bad number'); return 'ABCD1234'; }
  async logout() { this.st = { state: 'loggedout', detail: '' }; }
  async chats(n, filter) {
    const all = [
      { jid: '111@s.whatsapp.net', name: 'Al\tice', unread: 2, ts: 1700000000, text: 'x'.repeat(100), isGroup: false, flags: 'pot', draft: '' },
      { jid: '123@g.us', name: 'Family', unread: 0, ts: 1699999000, text: 'hi', isGroup: true, flags: 'ma', draft: '' },
    ];
    this.lastFilter = filter;
    return (filter === 'groups' ? all.filter((c) => c.isGroup) : all).slice(0, n);
  }
  async msgs(jid, n, before) {
    const all = [
      { id: 'A1', fromMe: false, ts: 1, status: 3, sender: '', kind: 't', text: 'line1\nline2\ttab \\ slash',
        quoteId: 'Q9', quoteText: 'Bob: orig\ttext', reactions: '\u{1F44D}2 \u2764\ufe0f1', flags: 'sef', extra: '' },
      { id: 'A2', fromMe: true, ts: 2, status: 2, sender: '', kind: 'i', text: '[image]' },
      { id: 'A3', fromMe: false, ts: 3, status: 3, sender: 'Bob', kind: 'x', text: '[unsupported]' },
    ];
    const i = before ? all.findIndex((m) => m.id === before) : -1;
    return (i >= 0 ? all.slice(0, i) : all).slice(-n);
  }
  async send(jid, text, quote) { this.sent = { jid, text }; this.sentQuote = quote; return 'NEWID'; }
  async sendMedia(jid, kind, o) { this.media_ = { jid, kind, o }; return 'MEDIA1'; }
  async react(id, e) { this.calls.push(['react', id, e]); }
  async edit(id, t) { if (id === 'BAD') throw new Error('can only edit own messages'); this.calls.push(['edit', id, t]); }
  async del(id, ev) { this.calls.push(['del', id, ev]); }
  async forward(id, jid) { this.calls.push(['fwd', id, jid]); return 'FWD1'; }
  async star(id, on) { this.calls.push(['star', id, on]); }
  async location(jid, lat, lon, label) { this.calls.push(['loc', jid, lat, lon, label]); return 'LOC1'; }
  async msginfo(id) { return [{ type: 'delivered', ts: 10, name: 'Bob' }, { type: 'read', ts: 20, name: 'Bob' }, { type: 'played', ts: 30, name: 'Bo\tb' }]; }
  async contacts(q) { return [{ jid: '111@s.whatsapp.net', name: 'Alice', number: '111', about: 'hey' }].filter((c) => !q || c.name.toLowerCase().includes(q)); }
  async search(q) { return { chats: [{ jid: '111@s.whatsapp.net', name: 'Alice' }], msgs: [{ jid: '111@s.whatsapp.net', id: 'A1', ts: 5, text: 'hello '.repeat(20) }] }; }
  async msgsearch(jid, q, n) { return [{ id: 'A1', fromMe: false, ts: 1, status: 3, sender: '', kind: 't', text: 'found' }]; }
  async newchat(num) { return num === '15551234567' ? '15551234567@s.whatsapp.net' : null; }
  async chatinfo(jid) {
    if (jid.endsWith('@g.us')) return { jid, name: 'Family', about: '', number: '', avatar: true, muted: true, blocked: false, ephemeral: 86400,
      group: { desc: 'desc', owner: '111@s.whatsapp.net', created: 1600000000, members: [{ jid: '111@s.whatsapp.net', name: 'Alice', role: 'super' }, { jid: '222@s.whatsapp.net', name: 'Bob', role: '' }] } };
    return { jid, name: 'Alice', about: 'hey', number: '111', avatar: false, muted: false, blocked: true, ephemeral: 0, group: null };
  }
  async avatarSource(jid) { this.avatarCalls++; return jid.startsWith('111') ? new Jimp({ width: 200, height: 200, color: 0x00ff00ff }).getBuffer('image/png') : null; }
  async chatctl(jid, a, v) { this.calls.push(['ctl', jid, a, v]); if (a === 'block' && jid === 'x') throw new Error('unsupported'); }
  async group(a, jid, v, p) { this.calls.push(['group', a, jid, v, p]); return a === 'create' ? 'NEW@g.us' : a === 'invite' ? 'CODE123' : ''; }
  async profile() { return { name: 'Me', about: 'busy', number: '999' }; }
  async setme(n, a) { this.calls.push(['setme', n, a]); }
  async presence(jid, on) { this.calls.push(['pres', jid, on]); }
  async statuses() { return [{ jid: '111@s.whatsapp.net', name: 'Alice', count: 2, ts: 1700000100 }]; }
  async statusItems(jid) { return [{ id: 'S1', ts: 1700000000, kind: 'i', text: 'cap\tx' }, { id: 'S2', ts: 1700000100, kind: 't', text: 'hi' }]; }
  async markRead(jid) { this.read.push(jid); }
  async thumbSource(id) {
    if (id === 'VID') return MP4;
    if (id === 'STK') return WEBP;
    if (id !== 'A2') return null;
    return new Jimp({ width: 400, height: 300, color: 0xff0000ff }).getBuffer('image/png');
  }
  async media(id) {
    if (id === 'DOC') return { buffer: Buffer.from('RAWBYTES'), mime: 'application/pdf', name: 'my file.pdf' };
    if (id === 'AUD') return { buffer: OGG, mime: 'audio/ogg' };
    if (id === 'VID') return { buffer: MP4, mime: 'video/mp4' };
    return id === 'A2' ? { buffer: Buffer.from('RAWBYTES'), mime: 'image/png' } : null;
  }
  async typing(jid, on) { this.typed = [jid, on]; }
  async rejectCall(id) { this.rejected = id; }
}

const K = 'secret';
let base;
async function get(path, raw) {
  const r = await fetch(base + path + (path.includes('?') ? '&' : '?') + 'k=' + K);
  const body = raw ? Buffer.from(await r.arrayBuffer()) : await r.text();
  return { r, body };
}
let n = 0;
async function t(name, fn) { await fn(); n++; console.log('ok  ' + name); }

(async () => {
  const mock = new Mock();
  const server = createServer(mock, { token: K, cacheDir: path.join(TMP, 'av') });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;

  await t('token required (403)', async () => {
    assert.strictEqual((await fetch(base + '/status')).status, 403);
    assert.strictEqual((await fetch(base + '/status?k=wrong')).status, 403);
  });
  await t('/status format', async () => {
    const { r, body } = await get('/status');
    assert.match(r.headers.get('content-type'), /^text\/plain; charset=utf-8/);
    assert.strictEqual(body, 'qr\t\n');
  });
  await t('/qr.png is 240x240 PNG', async () => {
    const { r, body } = await get('/qr.png', true);
    assert.strictEqual(r.headers.get('content-type'), 'image/png');
    const img = await Jimp.read(body);
    assert.strictEqual(img.bitmap.width, 240); assert.strictEqual(img.bitmap.height, 240);
  });
  await t('/pair ok and err', async () => {
    assert.strictEqual((await get('/pair?phone=15551234567')).body, 'ok\tABCD1234\n');
    assert.strictEqual((await get('/pair?phone=000')).body, 'err\tbad number\n');
    assert.match((await get('/pair')).body, /^err\t/);
  });
  await t('/chats 6 fields, escaping, 60 char cap, n', async () => {
    const lines = (await get('/chats?n=30')).body.split('\n').filter(Boolean);
    assert.strictEqual(lines.length, 2);
    const f = lines[0].split('\t');
    assert.strictEqual(f.length, 8);
    assert.deepStrictEqual(f.slice(0, 4), ['111@s.whatsapp.net', 'Al\\tice', '2', '1700000000']);
    assert.strictEqual(f[4].length, 60); assert.strictEqual(f[5], '0'); assert.strictEqual(f[6], 'pot'); assert.strictEqual(f[7], '');
    assert.strictEqual(lines[1].split('\t')[5], '1');
    assert.strictEqual((await get('/chats?n=1')).body.split('\n').filter(Boolean).length, 1);
  });
  await t('/msgs 7 fields oldest first, escaping, before', async () => {
    const lines = (await get('/msgs?jid=123%40g.us&n=30')).body.split('\n').filter(Boolean);
    assert.strictEqual(lines.length, 3);
    assert.deepStrictEqual(lines[0].split('\t').slice(0, 7), ['A1', '0', '1', '3', '', 't', 'line1\\nline2\\ttab \\\\ slash']);
    assert.deepStrictEqual(lines[2].split('\t'), ['A3', '0', '3', '3', 'Bob', 'x', '[unsupported]', '', '', '', '', '']);
    assert.deepStrictEqual(lines[0].split('\t').slice(7), ['Q9', 'Bob: orig\\ttext', '\u{1F44D}2 \u2764\ufe0f1', 'sef', '']);
    const older = (await get('/msgs?jid=x&before=A3')).body.split('\n').filter(Boolean);
    assert.deepStrictEqual(older.map((l) => l.split('\t')[0]), ['A1', 'A2']);
  });
  await t('/send', async () => {
    assert.strictEqual((await get('/send?jid=111%40s.whatsapp.net&text=h%C3%A9llo%09x')).body, 'ok\tNEWID\n');
    assert.deepStrictEqual(mock.sent, { jid: '111@s.whatsapp.net', text: 'héllo\tx' });
    assert.match((await get('/send?jid=a')).body, /^err\t/);
  });
  await t('/read', async () => {
    assert.strictEqual((await get('/read?jid=111%40s.whatsapp.net')).body, 'ok\n');
    assert.deepStrictEqual(mock.read, ['111@s.whatsapp.net']);
  });
  await t('/thumb scaled JPEG, capped 160, 404', async () => {
    const { r, body } = await get('/thumb?id=A2&w=120', true);
    assert.strictEqual(r.headers.get('content-type'), 'image/jpeg');
    const img = await Jimp.read(body);
    assert.strictEqual(img.bitmap.width, 120); assert.strictEqual(img.bitmap.height, 90);
    const big = await Jimp.read((await get('/thumb?id=A2&w=999', true)).body);
    assert.strictEqual(big.bitmap.width, 160);
    assert.strictEqual((await get('/thumb?id=nope')).r.status, 404);
  });
  await t('/media bytes + Content-Length, 404', async () => {
    const { r, body } = await get('/media?id=A2', true);
    assert.strictEqual(r.headers.get('content-length'), '8');
    assert.strictEqual(body.toString(), 'RAWBYTES');
    assert.strictEqual((await get('/media?id=zz')).r.status, 404);
  });
  await t('/poll head line, long-poll wakeup, timeout, events', async () => {
    assert.strictEqual((await get('/poll?since=0&wait=0')).body, 'head\t0\n');
    const t0 = Date.now();
    const pending = get('/poll?since=0&wait=10');
    setTimeout(() => {
      mock.emit('event', { type: 'msg', jid: 'j@s.whatsapp.net', id: 'M1' });
      mock.emit('event', { type: 'call', jid: 'j@s.whatsapp.net', id: 'C9', extra: 'Mom' });
      mock.emit('event', { type: 'typing', jid: 'j@s.whatsapp.net', extra: '1' });
      mock.emit('event', { type: 'status', extra: 'open' });
    }, 150);
    const lines = (await pending).body.split('\n').filter(Boolean);
    assert.ok(Date.now() - t0 < 3000);
    assert.strictEqual(lines[0], 'head\t4');
    assert.strictEqual(lines[1], '1\tmsg\tj@s.whatsapp.net\tM1\t');
    assert.strictEqual(lines[2], '2\tcall\tj@s.whatsapp.net\tC9\tMom');
    assert.strictEqual(lines[3], '3\ttyping\tj@s.whatsapp.net\t\t1');
    assert.strictEqual(lines[4], '4\tstatus\t\t\topen');
    assert.strictEqual((await get('/poll?since=3&wait=0')).body.split('\n').filter(Boolean).length, 2);
    const t1 = Date.now();
    assert.strictEqual((await get('/poll?since=4&wait=1')).body, 'head\t4\n');
    assert.ok(Date.now() - t1 >= 900);
  });
  await t('/typing /rejectcall /logout', async () => {
    assert.strictEqual((await get('/typing?jid=a%40g.us&on=1')).body, 'ok\n');
    assert.deepStrictEqual(mock.typed, ['a@g.us', true]);
    assert.strictEqual((await get('/rejectcall?id=C9')).body, 'ok\n');
    assert.strictEqual(mock.rejected, 'C9');
    assert.strictEqual((await get('/logout')).body, 'ok\n');
    assert.strictEqual((await get('/qr.png')).r.status, 404);
  });
  await t('classify placeholders + status map', async () => {
    assert.deepStrictEqual(classify({ conversation: 'hi' }), { kind: 't', text: 'hi' });
    assert.deepStrictEqual(classify({ imageMessage: {} }), { kind: 'i', text: '[image]' });
    assert.deepStrictEqual(classify({ stickerMessage: {} }), { kind: 's', text: '[sticker]' });
    assert.strictEqual(classify({ locationMessage: {} }).kind, 'l');
    assert.strictEqual(classify({ contactMessage: {} }).kind, 'c');
    assert.strictEqual(classify({ ephemeralMessage: { message: { conversation: 'e' } } }).text, 'e');
    assert.strictEqual(classify({ somethingNew: {} }).kind, 'x');
    assert.strictEqual(classify({ protocolMessage: {} }), null);
    assert.deepStrictEqual([0, 1, 2, 3, 4, 5].map(mapStatus), [9, 0, 1, 2, 3, 3]);
  });

  const lines = (b) => b.split('\n').filter(Boolean).map((l) => l.split('\t'));
  const post = async (p, body, extra) => {
    const r = await fetch(base + p + (p.includes('?') ? '&' : '?') + 'k=' + K, { method: 'POST', body, headers: extra || {} });
    return { r, body: await r.text() };
  };

  await t('/chats filter passed, groups only', async () => {
    const l = lines((await get('/chats?filter=groups')).body);
    assert.strictEqual(l.length, 1); assert.strictEqual(l[0][6], 'ma');
    assert.strictEqual(mock.lastFilter, 'groups');
    await get('/chats?filter=bogus'); assert.strictEqual(mock.lastFilter, 'all');
  });
  await t('/send quote', async () => {
    assert.strictEqual((await get('/send?jid=a%40g.us&text=hi&quote=Q9')).body, 'ok\tNEWID\n');
    assert.strictEqual(mock.sentQuote, 'Q9');
  });
  await t('/react /edit /delete /forward /star /location', async () => {
    assert.strictEqual((await get('/react?id=A1&emoji=%F0%9F%91%8D')).body, 'ok\n');
    assert.strictEqual((await get('/react?id=A1&emoji=')).body, 'ok\n');
    assert.strictEqual((await get('/edit?id=A1&text=new')).body, 'ok\n');
    assert.strictEqual((await get('/edit?id=BAD&text=new')).body, 'err\tcan only edit own messages\n');
    assert.strictEqual((await get('/delete?id=A1&everyone=1')).body, 'ok\n');
    assert.strictEqual((await get('/delete?id=A1')).body, 'ok\n');
    assert.strictEqual((await get('/forward?id=A1&jid=b%40g.us')).body, 'ok\tFWD1\n');
    assert.strictEqual((await get('/star?id=A1&on=1')).body, 'ok\n');
    assert.strictEqual((await get('/star?id=A1&on=0')).body, 'ok\n');
    assert.strictEqual((await get('/location?jid=a%40g.us&lat=51.5&lon=-0.12&label=Home')).body, 'ok\tLOC1\n');
    assert.match((await get('/location?jid=a&lat=999&lon=0')).body, /^err\t/);
    assert.match((await get('/react')).body, /^err\tid required/);
    assert.deepStrictEqual(mock.calls.splice(0), [['react', 'A1', '\u{1F44D}'], ['react', 'A1', ''], ['edit', 'A1', 'new'], ['del', 'A1', true], ['del', 'A1', false],
      ['fwd', 'A1', 'b@g.us'], ['star', 'A1', true], ['star', 'A1', false], ['loc', 'a@g.us', 51.5, -0.12, 'Home']]);
  });
  await t('/msginfo lines', async () => {
    assert.deepStrictEqual(lines((await get('/msginfo?id=A1')).body), [['delivered', '10', 'Bob'], ['read', '20', 'Bob'], ['played', '30', 'Bo\\tb']]);
  });
  await t('/contacts /search /msgsearch /newchat', async () => {
    assert.deepStrictEqual(lines((await get('/contacts?q=ali')).body), [['111@s.whatsapp.net', 'Alice', '111', 'hey']]);
    assert.strictEqual((await get('/contacts?q=zzz')).body, '');
    const s = lines((await get('/search?q=hello')).body);
    assert.deepStrictEqual(s[0], ['chat', '111@s.whatsapp.net', 'Alice']);
    assert.deepStrictEqual(s[1].slice(0, 4), ['msg', '111@s.whatsapp.net', 'A1', '5']);
    assert.strictEqual(s[1][4].length, 60);
    const ms = lines((await get('/msgsearch?jid=a%40g.us&q=found')).body);
    assert.deepStrictEqual(ms[0], ['A1', '0', '1', '3', '', 't', 'found', '', '', '', '', '']);
    assert.strictEqual((await get('/newchat?number=%2B1+555-123-4567')).body, 'ok\t15551234567@s.whatsapp.net\n');
    assert.strictEqual((await get('/newchat?number=123')).body, 'err\tnot on whatsapp\n');
  });
  await t('/chatinfo 1:1 and group layout', async () => {
    assert.deepStrictEqual(lines((await get('/chatinfo?jid=111%40s.whatsapp.net')).body), [['name', 'Alice'], ['about', 'hey'], ['number', '111'],
      ['jid', '111@s.whatsapp.net'], ['avatar', '0'], ['muted', '0'], ['blocked', '1'], ['ephemeral', '0']]);
    assert.deepStrictEqual(lines((await get('/chatinfo?jid=123%40g.us')).body), [['name', 'Family'], ['about', ''], ['number', ''], ['jid', '123@g.us'], ['avatar', '1'],
      ['desc', 'desc'], ['owner', '111@s.whatsapp.net'], ['created', '1600000000'], ['members', '2'], ['muted', '1'], ['blocked', '0'], ['ephemeral', '86400'],
      ['member', '111@s.whatsapp.net', 'Alice', 'super'], ['member', '222@s.whatsapp.net', 'Bob', '']]);
  });
  await t('/avatar scaled JPEG, cached on disk, 404', async () => {
    const { r, body } = await get('/avatar?jid=111%40s.whatsapp.net&w=32', true);
    assert.strictEqual(r.headers.get('content-type'), 'image/jpeg');
    assert.strictEqual((await Jimp.read(body)).bitmap.width, 32);
    await get('/avatar?jid=111%40s.whatsapp.net&w=32', true);
    assert.strictEqual(mock.avatarCalls, 1);
    assert.ok(fs.readdirSync(path.join(TMP, 'av')).length >= 1);
    assert.strictEqual((await get('/avatar?jid=999%40s.whatsapp.net')).r.status, 404);
  });
  await t('/chatctl all actions + validation + unsupported', async () => {
    for (const a of ['mute', 'unmute', 'archive', 'unarchive', 'pin', 'unpin', 'unread', 'clear', 'delete', 'block', 'unblock', 'ephemeral'])
      assert.strictEqual((await get('/chatctl?jid=a%40g.us&a=' + a + '&v=5')).body, 'ok\n', a);
    assert.strictEqual(mock.calls.length, 12);
    assert.deepStrictEqual(mock.calls[0], ['ctl', 'a@g.us', 'mute', '5']); mock.calls.length = 0;
    assert.match((await get('/chatctl?jid=a&a=explode')).body, /^err\t/);
    assert.strictEqual((await get('/chatctl?jid=x&a=block')).body, 'err\tunsupported\n');
  });
  await t('/group actions', async () => {
    mock.calls.length = 0;
    assert.strictEqual((await get('/group?a=create&v=Club&p=111,222')).body, 'ok\tNEW@g.us\n');
    assert.strictEqual((await get('/group?a=invite&jid=a%40g.us')).body, 'ok\tCODE123\n');
    for (const a of ['subject', 'desc', 'add', 'remove', 'promote', 'demote', 'leave']) assert.strictEqual((await get('/group?a=' + a + '&jid=a%40g.us&v=333')).body, 'ok\n');
    assert.deepStrictEqual(mock.calls[0], ['group', 'create', '', 'Club', '111,222']);
    assert.match((await get('/group?a=subject')).body, /^err\tjid required/);
    assert.match((await get('/group?a=nope&jid=a')).body, /^err\t/);
    mock.calls.length = 0;
  });
  await t('/me /setme /presence', async () => {
    assert.deepStrictEqual(lines((await get('/me')).body), [['name', 'Me'], ['about', 'busy'], ['number', '999']]);
    assert.strictEqual((await get('/setme?name=Neo&about=')).body, 'ok\n');
    assert.match((await get('/setme')).body, /^err\t/);
    assert.strictEqual((await get('/presence?jid=a%40s.whatsapp.net&on=1')).body, 'ok\n');
    assert.deepStrictEqual(mock.calls.splice(0), [['setme', 'Neo', ''], ['pres', 'a@s.whatsapp.net', true]]);
  });
  await t('/statuses /status_items', async () => {
    assert.deepStrictEqual(lines((await get('/statuses')).body), [['111@s.whatsapp.net', 'Alice', '2', '1700000100']]);
    assert.deepStrictEqual(lines((await get('/status_items?jid=111%40s.whatsapp.net')).body), [['S1', '1700000000', 'i', 'cap\\tx'], ['S2', '1700000100', 't', 'hi']]);
  });
  await t('/media X-Name header', async () => {
    const { r } = await get('/media?id=DOC', true);
    assert.strictEqual(decodeURIComponent(r.headers.get('x-name')), 'my file.pdf');
    assert.strictEqual(r.headers.get('content-type'), 'application/pdf');
  });
  await t('/audio WAV 8k mono, AMR, cap, 404', async () => {
    const { r, body } = await get('/audio?id=AUD', true);
    assert.strictEqual(r.headers.get('content-type'), 'audio/wav');
    assert.strictEqual(body.slice(0, 4).toString(), 'RIFF'); assert.strictEqual(body.readUInt16LE(22), 1); assert.strictEqual(body.readUInt32LE(24), 8000);
    assert.strictEqual(body.readUInt16LE(34), 16);
    const amr = await get('/audio?id=AUD&fmt=amr', true);
    assert.strictEqual(amr.body.slice(0, 6).toString(), '#!AMR\n');
    assert.strictEqual((await get('/audio?id=nope')).r.status, 404);
  });
  await t('/sticker webp -> PNG, /thumb of webp and video', async () => {
    const { r, body } = await get('/sticker?id=STK&w=96', true);
    assert.strictEqual(r.headers.get('content-type'), 'image/png');
    assert.strictEqual(body.slice(1, 4).toString(), 'PNG');
    const img = await Jimp.read(body); assert.ok(img.bitmap.width <= 96 && img.bitmap.width >= 90);
    const t1 = await get('/thumb?id=STK&w=64', true);
    assert.strictEqual(t1.r.headers.get('content-type'), 'image/jpeg'); assert.strictEqual((await Jimp.read(t1.body)).bitmap.width, 64);
    const t2 = await get('/thumb?id=VID&w=80', true);
    assert.strictEqual(t2.r.headers.get('content-type'), 'image/jpeg'); assert.strictEqual((await Jimp.read(t2.body)).bitmap.width, 80);
    assert.strictEqual((await get('/sticker?id=zz')).r.status, 404);
  });
  await t('/video -> 3GP H.263 176x144, Content-Length', async () => {
    const { r, body } = await get('/video?id=VID', true);
    assert.strictEqual(r.headers.get('content-type'), 'video/3gpp');
    assert.strictEqual(r.headers.get('content-length'), String(body.length));
    assert.ok(body.length < 8 * 1024 * 1024);
    assert.strictEqual(body.slice(4, 8).toString(), 'ftyp'); assert.strictEqual(body.slice(8, 11).toString(), '3gp');
    const f = path.join(TMP, 'o.3gp'); fs.writeFileSync(f, body);
    const pr = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,width,height', '-of', 'csv=p=0', f]).stdout.toString();
    assert.match(pr, /h263,176,144/); assert.match(pr, /amr_nb/);
  });
  await t('/upload ptt (WAV -> ogg opus), image, document, video, quote, errors', async () => {
    let x = await post('/upload?jid=a%40g.us&kind=ptt&quote=Q9', WAV);
    assert.strictEqual(x.body, 'ok\tMEDIA1\n');
    assert.strictEqual(mock.media_.kind, 'ptt'); assert.strictEqual(mock.media_.o.quote, 'Q9');
    assert.strictEqual(mock.media_.o.buffer.slice(0, 4).toString(), 'OggS'); assert.match(mock.media_.o.mime, /^audio\/ogg/);
    assert.ok(mock.media_.o.seconds >= 0 && mock.media_.o.seconds <= 2);
    const jpg = await new Jimp({ width: 20, height: 20, color: 0xff0000ff }).getBuffer('image/jpeg');
    x = await post('/upload?jid=a%40g.us&kind=image&caption=Hi%20there', jpg);
    assert.strictEqual(x.body, 'ok\tMEDIA1\n'); assert.strictEqual(mock.media_.o.caption, 'Hi there');
    assert.ok(mock.media_.o.buffer.equals(jpg)); assert.strictEqual(mock.media_.o.mime, 'image/jpeg');
    x = await post('/upload?jid=a%40g.us&kind=document&name=r%C3%A9sum%C3%A9.pdf', Buffer.from('%PDF'));
    assert.strictEqual(mock.media_.o.name, 'résumé.pdf'); assert.strictEqual(mock.media_.o.mime, 'application/pdf');
    x = await post('/upload?jid=a%40g.us&kind=audio', OGG);
    assert.strictEqual(x.body, 'ok\tMEDIA1\n'); assert.strictEqual(mock.media_.o.mime, 'audio/mp4');
    x = await post('/upload?jid=a%40g.us&kind=video', MP4);
    assert.strictEqual(x.body, 'ok\tMEDIA1\n'); assert.strictEqual(mock.media_.o.buffer.slice(4, 8).toString(), 'ftyp'); assert.strictEqual(mock.media_.o.mime, 'video/mp4');
    assert.match((await post('/upload?jid=a%40g.us&kind=bogus', jpg)).body, /^err\t/);
    assert.match((await post('/upload?jid=a%40g.us&kind=ptt', Buffer.from('not audio at all'))).body, /^err\t/);
    assert.strictEqual((await fetch(base + '/upload?jid=a&kind=image&k=' + K)).status, 405); // GET not allowed
    assert.strictEqual((await fetch(base + '/upload?jid=a&kind=image', { method: 'POST', body: 'x' })).status, 403);
  });
  await t('new poll event types pass through', async () => {
    const head = parseInt((await get('/poll?since=0&wait=0')).body.split('\t')[1], 10);
    for (const ty of ['reaction', 'edit', 'delete', 'read', 'group']) mock.emit('event', { type: ty, jid: 'j@g.us', id: 'M1', extra: ty === 'reaction' ? '\u{1F44D}' : '' });
    const l = lines((await get('/poll?since=' + head + '&wait=0')).body);
    assert.deepStrictEqual(l.slice(1).map((x) => x[1]), ['reaction', 'edit', 'delete', 'read', 'group']);
    assert.deepStrictEqual(l[1].slice(2), ['j@g.us', 'M1', '\u{1F44D}']);
  });
  await t('details(): extra/flags/quote extraction', async () => {
    const { details } = require('../src/baileys-backend');
    assert.strictEqual(details({ audioMessage: { seconds: 7 } }).extra, '7');
    assert.strictEqual(details({ locationMessage: { degreesLatitude: 1.5, degreesLongitude: 2.5, name: 'X' } }).extra, '1.5,2.5,X');
    assert.strictEqual(details({ contactMessage: { displayName: 'Al', vcard: 'BEGIN:VCARD\nTEL;type=CELL:+1 555\nEND:VCARD' } }).extra, 'Al,+1 555');
    assert.strictEqual(details({ documentMessage: { fileName: 'a.pdf', fileLength: 1234 } }).extra, 'a.pdf,1234');
    const d = details({ viewOnceMessage: { message: { extendedTextMessage: { text: 'x', contextInfo: { isForwarded: true, stanzaId: 'Q1', quotedMessage: { conversation: 'orig' } } } } } });
    assert.ok(d.vo && d.fwd); assert.strictEqual(d.quote.id, 'Q1'); assert.strictEqual(d.quote.text, 'orig');
    assert.ok(details({ pollCreationMessage: {} }).poll);
  });
  await t('backend store logic: quote, reaction, edit, delete, status, flags (fake sock)', async () => {
    const { BaileysBackend } = require('../src/baileys-backend');
    const be = new BaileysBackend({ dataDir: path.join(TMP, 'be') });
    be.me = '999'; be.state = 'open';
    const ev = []; be.on('event', (e) => ev.push(e.type));
    const J = '111@s.whatsapp.net';
    be.onMessage({ key: { remoteJid: J, id: 'M1', fromMe: false }, messageTimestamp: 100, pushName: 'Al', message: { conversation: 'hello' } }, true);
    be.onMessage({ key: { remoteJid: J, id: 'M2', fromMe: true }, messageTimestamp: 101,
      message: { extendedTextMessage: { text: 'reply', contextInfo: { stanzaId: 'M1', isForwarded: true } } } }, true);
    be.onMessage({ key: { remoteJid: J, id: 'R1', fromMe: false }, messageTimestamp: 102, message: { reactionMessage: { key: { id: 'M2' }, text: '\u{1F44D}' } } }, true);
    be.onMessage({ key: { remoteJid: J, id: 'R2', fromMe: true }, messageTimestamp: 103, message: { reactionMessage: { key: { id: 'M2' }, text: '\u{1F44D}' } } }, true);
    let m = (await be.msgs(J, 10, '')).find((x) => x.id === 'M2');
    assert.strictEqual(m.quoteId, 'M1'); assert.ok(m.quoteText.endsWith(': hello'));
    assert.strictEqual(m.reactions, '\u{1F44D}2'); assert.strictEqual(m.flags, 'f');
    assert.strictEqual((await be.msgs(J, 10, '')).length, 2); // reactions are not messages
    be.onMessage({ key: { remoteJid: J, id: 'E1', fromMe: true }, messageTimestamp: 104,
      message: { protocolMessage: { type: 14, key: { id: 'M2' }, editedMessage: { conversation: 'fixed' } } } }, true);
    m = (await be.msgs(J, 10, '')).find((x) => x.id === 'M2');
    assert.strictEqual(m.text, 'fixed'); assert.ok(m.flags.includes('e'));
    be.onMessage({ key: { remoteJid: J, id: 'D1', fromMe: false }, messageTimestamp: 105, message: { protocolMessage: { type: 0, key: { id: 'M1' } } } }, true);
    m = (await be.msgs(J, 10, '')).find((x) => x.id === 'M1');
    assert.ok(m.flags.includes('d')); assert.strictEqual(m.text, '[message deleted]');
    assert.deepStrictEqual(['reaction', 'edit', 'delete'].filter((x) => ev.includes(x)), ['reaction', 'edit', 'delete']);
    // statuses live apart from chats
    be.onMessage({ key: { remoteJid: 'status@broadcast', id: 'S1', participant: '222@s.whatsapp.net' }, messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: 'my status' } }, true);
    assert.deepStrictEqual(await be.statusItems('222@s.whatsapp.net'), [{ id: 'S1', ts: (await be.statusItems('222@s.whatsapp.net'))[0].ts, kind: 't', text: 'my status' }]);
    assert.strictEqual((await be.statuses())[0].count, 1);
    assert.ok(!be.store.chats['status@broadcast']);
    // chat flags/filters
    be.onChat({ id: J, pinned: 1, archived: false, muteEndTime: Date.now() + 99999 });
    assert.strictEqual((await be.chats(10, 'all'))[0].flags, 'pm');
    be.onChat({ id: J, archived: true });
    assert.strictEqual((await be.chats(10, 'all')).length, 0); assert.strictEqual((await be.chats(10, 'archived')).length, 1);
    // unsupported path surfaces as err
    be.sock = { sendMessage: async () => { throw new Error('boom'); } };
    await assert.rejects(() => be.react('M2', 'x'), /boom/);
    await assert.rejects(() => be.react('NOPE', 'x'), /message not found/);
    be.store.flush();
  });

  await t('/health format and token', async () => {
    assert.strictEqual((await fetch(base + '/health')).status, 403);
    const { body } = await get('/health');
    assert.match(body, /^ok\t[^\t]+\t1\t\d+\n$/);
  });
  await t('webp goes through ffmpeg only (no convert/magick spawned)', async () => {
    assert.ok(!/['"](convert|magick)['"]/.test(require('fs').readFileSync(require.resolve('../src/convert'), 'utf8').replace(/\/\/.*$/gm, '')));
    const png = await conv.webpToPng(WEBP, 96);
    const img = await Jimp.read(png);
    assert.ok(img.bitmap.width === 96 && img.bitmap.height === 64, img.bitmap.width + 'x' + img.bitmap.height);
  });
  await t('ffmpeg missing: health 0, endpoints err, others fine', async () => {
    const saved = Object.assign({}, conv.tools);
    conv.configure({ ffmpeg: path.join(TMP, 'nope-ffmpeg'), ffprobe: path.join(TMP, 'nope-ffprobe') });
    const c = await conv.check();
    assert.strictEqual(c.ffmpeg, false);
    try {
      assert.match((await get('/health')).body, /^ok\t[^\t]+\t0\t\d+\n$/);
      assert.strictEqual((await get('/sticker?id=STK')).body, 'err\tffmpeg not available\n');
      assert.strictEqual((await get('/thumb?id=STK')).body, 'err\tffmpeg not available\n');
      assert.strictEqual((await get('/audio?id=AUD')).body, 'err\tffmpeg not available\n');
      assert.strictEqual((await get('/video?id=VID')).body, 'err\tffmpeg not available\n');
      const up = await fetch(base + '/upload?k=' + K + '&jid=111@s.whatsapp.net&kind=ptt', { method: 'POST', body: OGG });
      assert.strictEqual(await up.text(), 'err\tffmpeg not available\n');
      assert.match((await get('/status')).body, /^\w+\t/);
      assert.match((await get('/chats')).body, /^111@/);
      const doc = await fetch(base + '/upload?k=' + K + '&jid=111@s.whatsapp.net&kind=document&name=a.txt', { method: 'POST', body: 'hi' });
      assert.strictEqual(await doc.text(), 'ok\tMEDIA1\n');
    } finally {
      conv.configure({ ffmpeg: saved.ffmpeg, ffprobe: saved.ffprobe });
      await conv.check();
    }
    assert.match((await get('/health')).body, /\t1\t/);
  });

  server.close();
  console.log('\nall ' + n + ' tests passed');
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
