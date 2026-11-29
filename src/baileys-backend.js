'use strict';
// Real backend: wraps @whiskeysockets/baileys (ESM, loaded dynamically).
const EventEmitter = require('events');
const path = require('path');
const fs = require('fs');
const pino = require('pino');
const { Store } = require('./store');

const KIND_PLACEHOLDER = { i: '[image]', a: '[audio]', v: '[video]', d: '[document]', s: '[sticker]', l: '[location]', c: '[contact]', x: '[unsupported]' };

function unwrap(message) {
  let m = message;
  for (let i = 0; i < 5 && m; i++) {
    const inner = m.ephemeralMessage || m.viewOnceMessage || m.viewOnceMessageV2 || m.viewOnceMessageV2Extension ||
      m.documentWithCaptionMessage || m.editedMessage;
    if (!inner || !inner.message) break;
    m = inner.message;
  }
  return m || {};
}

// -> {kind, text}
function classify(message) {
  const m = unwrap(message);
  if (m.conversation) return { kind: 't', text: m.conversation };
  if (m.extendedTextMessage) return { kind: 't', text: m.extendedTextMessage.text || '' };
  if (m.imageMessage) return { kind: 'i', text: m.imageMessage.caption || KIND_PLACEHOLDER.i };
  if (m.videoMessage) return { kind: 'v', text: m.videoMessage.caption || KIND_PLACEHOLDER.v };
  if (m.audioMessage) return { kind: 'a', text: m.audioMessage.ptt ? '[voice message]' : KIND_PLACEHOLDER.a };
  if (m.documentMessage) return { kind: 'd', text: m.documentMessage.caption || (m.documentMessage.fileName ? '[document] ' + m.documentMessage.fileName : KIND_PLACEHOLDER.d) };
  if (m.stickerMessage) return { kind: 's', text: KIND_PLACEHOLDER.s };
  if (m.locationMessage || m.liveLocationMessage) return { kind: 'l', text: KIND_PLACEHOLDER.l };
  if (m.contactMessage || m.contactsArrayMessage) return { kind: 'c', text: KIND_PLACEHOLDER.c };
  if (m.reactionMessage) return { kind: 'x', text: '[reaction] ' + (m.reactionMessage.text || '') };
  if (m.pollCreationMessage || m.pollCreationMessageV3) return { kind: 'x', text: '[poll]' };
  if (m.protocolMessage || m.senderKeyDistributionMessage) return null; // not user visible
  return { kind: 'x', text: KIND_PLACEHOLDER.x };
}

function nodeOf(m) {
  return m.extendedTextMessage || m.imageMessage || m.videoMessage || m.audioMessage || m.documentMessage || m.stickerMessage ||
    m.locationMessage || m.contactMessage || m.liveLocationMessage || null;
}
// extra info for RW/2 msg fields: {extra, fwd, poll, vo, quote:{id,text,participant}}
function details(message) {
  const outer = message || {};
  const vo = !!(outer.viewOnceMessage || outer.viewOnceMessageV2 || outer.viewOnceMessageV2Extension);
  const m = unwrap(message);
  const d = { extra: '', fwd: false, poll: !!(m.pollCreationMessage || m.pollCreationMessageV3), vo, quote: null };
  const node = nodeOf(m);
  const ci = node && node.contextInfo;
  if (ci) {
    d.fwd = !!ci.isForwarded;
    if (ci.stanzaId) d.quote = { id: ci.stanzaId, text: ci.quotedMessage ? ((classify(ci.quotedMessage) || {}).text || '') : '', participant: ci.participant || '' };
  }
  if (m.audioMessage) d.extra = String(m.audioMessage.seconds || 0);
  else if (m.videoMessage) d.extra = String(m.videoMessage.seconds || 0);
  else if (m.locationMessage || m.liveLocationMessage) {
    const l = m.locationMessage || m.liveLocationMessage;
    d.extra = [l.degreesLatitude, l.degreesLongitude, l.name || l.address || ''].join(',');
  } else if (m.contactMessage) {
    const tel = /TEL[^:]*:([^\r\n]+)/i.exec(m.contactMessage.vcard || '');
    d.extra = (m.contactMessage.displayName || '') + ',' + (tel ? tel[1].trim() : '');
  } else if (m.documentMessage) {
    d.extra = (m.documentMessage.fileName || '') + ',' + Number(m.documentMessage.fileLength && m.documentMessage.fileLength.toNumber ? m.documentMessage.fileLength.toNumber() : m.documentMessage.fileLength || 0);
  }
  return d;
}

function mapStatus(s) {
  // Baileys WAMessageStatus: 0 ERROR,1 PENDING,2 SERVER_ACK,3 DELIVERY_ACK,4 READ,5 PLAYED
  if (s === 0) return 9;
  if (s === 1) return 0;
  if (s === 2) return 1;
  if (s === 3) return 2;
  if (s >= 4) return 3;
  return 1;
}
function tsOf(t) { return Number(t && t.toNumber ? t.toNumber() : t) || Math.floor(Date.now() / 1000); }

class BaileysBackend extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.authDir = path.join(cfg.dataDir, 'auth');
    this.store = new Store(cfg.dataDir);
    this.state = 'init'; this.detail = '';
    this.qr = null;
    this.sock = null;
    this.me = '';
    this.stopped = false;
    this.retry = 0;
    this.pres = {};
    this.blocked = new Set();
    this.logger = pino({ level: process.env.LOG_LEVEL || 'warn' }, cfg.logStream || undefined);
  }

  getState() { return { state: this.state, detail: this.detail }; }
  getQR() { return this.qr; }
  setState(s, d) {
    if (s === this.state && (d || '') === this.detail) return;
    this.state = s; this.detail = d || '';
    this.emit('event', { type: 'status', jid: '', id: '', extra: s });
  }

  async start() {
    this.B = await import('@whiskeysockets/baileys');
    await this.connect();
  }

  async connect() {
    const B = this.B;
    const makeWASocket = B.default || B.makeWASocket;
    const { state, saveCreds } = await B.useMultiFileAuthState(this.authDir);
    let version;
    try { version = (await B.fetchLatestBaileysVersion()).version; } catch (e) { /* use bundled */ }
    const sock = makeWASocket({
      version, auth: { creds: state.creds, keys: B.makeCacheableSignalKeyStore(state.keys, this.logger) },
      logger: this.logger, browser: B.Browsers ? B.Browsers.ubuntu('RetroWA') : ['RetroWA', 'Chrome', '1.0'],
      syncFullHistory: false, markOnlineOnConnect: false, printQRInTerminal: false,
      getMessage: async (key) => {
        const f = this.store.findMsg(key.id);
        return f && f.m.raw ? JSON.parse(JSON.stringify(f.m.raw), B.BufferJSON.reviver).message : undefined;
      },
    });
    this.sock = sock;
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', (u) => this.onConn(u, sock));
    sock.ev.on('messaging-history.set', (h) => {
      for (const c of h.chats || []) this.onChat(c);
      for (const c of h.contacts || []) this.onContact(c);
      for (const m of h.messages || []) this.onMessage(m, false);
      this.emit('event', { type: 'chat' });
    });
    sock.ev.on('chats.upsert', (cs) => { cs.forEach((c) => this.onChat(c)); this.emit('event', { type: 'chat' }); });
    sock.ev.on('chats.update', (cs) => {
      for (const c of cs) {
        const prev = c.id && this.store.chats[c.id] ? this.store.chats[c.id].unread : 0;
        this.onChat(c);
        if (c.id && prev > 0 && c.unreadCount === 0) this.emit('event', { type: 'read', jid: c.id });
      }
      this.emit('event', { type: 'chat' });
    });
    sock.ev.on('blocklist.set', ({ blocklist }) => { this.blocked = new Set(blocklist); });
    sock.ev.on('blocklist.update', ({ blocklist, type }) => {
      for (const j of blocklist) { if (type === 'add') this.blocked.add(j); else this.blocked.delete(j); }
    });
    sock.ev.on('group-participants.update', (g) => this.emit('event', { type: 'group', jid: g.id, extra: g.action }));
    sock.ev.on('messages.delete', (d) => {
      if (d.keys) for (const k of d.keys) { if (this.store.removeMsg(k.remoteJid, k.id)) this.emit('event', { type: 'delete', jid: k.remoteJid, id: k.id }); }
      else if (d.all && d.jid) { this.store.msgs[d.jid] = []; this.emit('event', { type: 'chat' }); }
    });
    sock.ev.on('contacts.upsert', (cs) => cs.forEach((c) => this.onContact(c)));
    sock.ev.on('contacts.update', (cs) => cs.forEach((c) => this.onContact(c)));
    sock.ev.on('groups.upsert', (gs) => gs.forEach((g) => { this.store.names[g.id] = g.subject; this.store.chat(g.id).name = g.subject; this.store.save(); }));
    sock.ev.on('groups.update', (gs) => gs.forEach((g) => {
      if (g.subject) { this.store.names[g.id] = g.subject; this.store.chat(g.id).name = g.subject; this.store.save(); }
      this.emit('event', { type: 'group', jid: g.id, extra: g.subject ? 'subject' : 'update' });
    }));
    sock.ev.on('messages.upsert', ({ messages, type }) => {
      for (const m of messages) this.onMessage(m, type === 'notify');
    });
    sock.ev.on('messages.update', (ups) => {
      for (const u of ups) {
        const jid = u.key.remoteJid; if (!jid) continue;
        const list = this.store.msgs[jid]; const m = list && list.find((x) => x.id === u.key.id);
        const up = u.update || {};
        if (m && up.status != null) {
          m.status = mapStatus(up.status);
          if (m.fromMe && !jid.endsWith('@g.us')) {
            const rc = m.rc || (m.rc = {}); const r = rc[jid] || (rc[jid] = {}); const now = Math.floor(Date.now() / 1000);
            if (m.status >= 2 && !r.d) r.d = now;
            if (m.status >= 3 && !r.r) r.r = now;
          }
          this.store.save();
          this.emit('event', { type: 'msg', jid, id: m.id });
        }
        if (m && typeof up.starred === 'boolean') { m.star = up.starred; this.store.save(); this.emit('event', { type: 'msg', jid, id: m.id }); }
        const ed = up.message && up.message.editedMessage && up.message.editedMessage.message;
        if (m && ed) this.applyEdit(jid, m.id, (classify(ed) || {}).text, true);
        if (m && (up.messageStubType === 1 || up.messageStubType === 'REVOKE')) this.applyDelete(jid, m.id, true);
      }
    });
    sock.ev.on('message-receipt.update', (rs) => {
      for (const { key, receipt } of rs) {
        const list = this.store.msgs[key.remoteJid]; const m = list && list.find((x) => x.id === key.id);
        if (!m || !receipt || !receipt.userJid) continue;
        const rc = m.rc || (m.rc = {});
        if (Object.keys(rc).length >= 100 && !rc[receipt.userJid]) continue;
        const r = rc[receipt.userJid] || (rc[receipt.userJid] = {});
        if (receipt.receiptTimestamp) r.d = tsOf(receipt.receiptTimestamp);
        if (receipt.readTimestamp) r.r = tsOf(receipt.readTimestamp);
        if (receipt.playedTimestamp) r.p = tsOf(receipt.playedTimestamp);
        this.store.save();
      }
    });
    sock.ev.on('presence.update', ({ id, presences }) => {
      for (const p of Object.values(presences || {})) {
        const st = p.lastKnownPresence;
        const ps = this.pres[id] || (this.pres[id] = { online: false, typing: false });
        if (st === 'composing' || st === 'recording') ps.typing = true;
        else if (st === 'paused') ps.typing = false;
        else if (st === 'available') ps.online = true;
        else if (st === 'unavailable') { ps.online = false; ps.typing = false; }
        if (st === 'composing' || st === 'recording') this.emit('event', { type: 'typing', jid: id, extra: '1' });
        else if (st === 'paused') this.emit('event', { type: 'typing', jid: id, extra: '0' });
        else if (st === 'available') this.emit('event', { type: 'presence', jid: id, extra: 'online' });
        else if (st === 'unavailable') this.emit('event', { type: 'presence', jid: id, extra: 'offline' });
      }
    });
    sock.ev.on('call', (calls) => {
      for (const c of calls) {
        if (c.status !== 'offer') continue;
        const jid = c.chatId || c.from;
        this.lastCall = this.lastCall || {}; this.lastCall[c.id] = { from: c.from, jid };
        const name = this.nameOf(jid) || this.nameOf(c.from) || String(c.from).split('@')[0];
        this.emit('event', { type: 'call', jid, id: c.id, extra: name });
      }
    });
  }

  onConn(u, sock) {
    if (sock !== this.sock) return;
    const B = this.B;
    if (u.qr) { this.qr = u.qr; this.setState('qr', ''); }
    if (u.connection === 'open') {
      this.retry = 0; this.qr = null;
      this.me = String((sock.user && sock.user.id) || '').split(':')[0].split('@')[0];
      this.setState('open', this.me);
      sock.fetchBlocklist().then((l) => { this.blocked = new Set((l || []).filter(Boolean)); }).catch(() => {});
    } else if (u.connection === 'close') {
      const code = u.lastDisconnect && u.lastDisconnect.error && u.lastDisconnect.error.output && u.lastDisconnect.error.output.statusCode;
      if (this.stopped) return;
      if (code === B.DisconnectReason.loggedOut) {
        this.setState('loggedout', '');
        this.wipeAuth();
        setTimeout(() => this.connect().catch(() => {}), 1000); // fresh QR
      } else {
        this.setState('closed', '');
        const delay = Math.min(30000, 1000 * Math.pow(2, this.retry++));
        setTimeout(() => this.connect().catch((e) => { console.error('reconnect failed', e.message); }), delay);
      }
    }
  }

  wipeAuth() {
    try { fs.rmSync(this.authDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    this.store.clear();
  }

  nameOf(jid) {
    if (!jid) return '';
    return this.store.names[jid] || (this.store.chats[jid] && this.store.chats[jid].name) || '';
  }
  onContact(c) {
    const n = c.name || c.notify || c.verifiedName;
    if (c.id && n) { this.store.names[c.id] = n; if (this.store.chats[c.id]) this.store.chats[c.id].name = n; this.store.save(); }
  }
  onChat(c) {
    if (!c.id || c.id === 'status@broadcast') return;
    const ch = this.store.chat(c.id);
    if (c.name) { ch.name = c.name; this.store.names[c.id] = c.name; }
    if (c.unreadCount != null) { ch.unread = Math.max(0, c.unreadCount); ch.umark = c.unreadCount === -1; }
    if ('archived' in c) ch.archived = !!c.archived;
    if ('pinned' in c) ch.pinned = !!c.pinned;
    if ('muteEndTime' in c) ch.mute = c.muteEndTime ? Number(c.muteEndTime.toNumber ? c.muteEndTime.toNumber() : c.muteEndTime) : 0;
    if (c.ephemeralExpiration != null) ch.eph = Number(c.ephemeralExpiration) || 0;
    if (c.conversationTimestamp) ch.ts = Math.max(ch.ts, tsOf(c.conversationTimestamp));
    this.store.save();
  }

  // ---- RW/2 message mutations ----
  findIn(jid, id) { const l = this.store.msgs[jid]; return l && l.find((x) => x.id === id); }
  applyEdit(jid, id, text, live) {
    const m = this.findIn(jid, id);
    if (!m || text == null) return;
    m.text = text; m.edited = true;
    const ch = this.store.chat(jid); const last = this.store.msgs[jid][this.store.msgs[jid].length - 1];
    if (last && last.id === id) ch.text = (m.fromMe ? 'You: ' : '') + text;
    this.store.save();
    if (live) this.emit('event', { type: 'edit', jid, id });
  }
  applyDelete(jid, id, live) {
    const m = this.findIn(jid, id);
    if (!m) return;
    m.deleted = true; m.text = '[message deleted]'; m.kind = 't'; delete m.raw; m.extra = '';
    this.store.save();
    if (live) this.emit('event', { type: 'delete', jid, id });
  }
  applyReaction(jid, id, who, emoji, live) {
    const m = this.findIn(jid, id);
    if (!m) return;
    const rx = m.rx || (m.rx = {});
    if (emoji) { if (Object.keys(rx).length < 100 || rx[who]) rx[who] = emoji; } else delete rx[who];
    this.store.save();
    if (live) this.emit('event', { type: 'reaction', jid, id, extra: emoji || '' });
  }
  onStatus(wm) {
    const key = wm.key; const c = classify(wm.message);
    if (!c || !wm.message) return;
    const who = key.fromMe ? this.me + '@s.whatsapp.net' : (key.participant || wm.participant || '');
    if (!who) return;
    if (wm.pushName && !key.fromMe) this.store.names[who] = this.store.names[who] || wm.pushName;
    const rec = { id: key.id, ts: tsOf(wm.messageTimestamp), kind: c.kind, text: c.text };
    if (['i', 'a', 'v', 'd', 's'].includes(c.kind) && this.B) {
      try { rec.raw = JSON.parse(JSON.stringify({ key, message: wm.message }, this.B.BufferJSON.replacer)); } catch (e) { /* skip */ }
    }
    this.store.addStatus(who, rec);
  }

  onMessage(wm, live) {
    const key = wm.key || {};
    const jid = key.remoteJid;
    if (!jid || !wm.message) return;
    if (jid === 'status@broadcast') return this.onStatus(wm);
    const um = unwrap(wm.message);
    if (um.reactionMessage) {
      const r = um.reactionMessage;
      if (r.key && r.key.id) this.applyReaction(jid, r.key.id, key.fromMe ? 'me' : (key.participant || jid), r.text || '', live);
      return;
    }
    const pm = um.protocolMessage;
    if (pm) {
      if (pm.key && (pm.type === 0 || pm.type === 'REVOKE')) this.applyDelete(jid, pm.key.id, live);
      else if (pm.key && pm.editedMessage && (pm.type === 14 || pm.type === 'MESSAGE_EDIT')) this.applyEdit(jid, pm.key.id, (classify(pm.editedMessage) || {}).text, live);
      return;
    }
    const c = classify(wm.message);
    if (!c) return;
    const fromMe = !!key.fromMe;
    const ts = tsOf(wm.messageTimestamp);
    const isGroup = jid.endsWith('@g.us');
    let sender = '';
    if (isGroup) {
      const who = fromMe ? 'me' : (key.participant || wm.participant || '');
      sender = fromMe ? 'You' : (wm.pushName || this.nameOf(who) || String(who).split('@')[0]);
      if (!fromMe && wm.pushName && who) this.store.names[who] = this.store.names[who] || wm.pushName;
    }
    const rec = { id: key.id, fromMe, ts, status: fromMe ? mapStatus(wm.status == null ? 1 : wm.status) : 3, sender, kind: c.kind, text: c.text };
    const d = details(wm.message);
    if (isGroup) rec.who = fromMe ? this.me + '@s.whatsapp.net' : (key.participant || wm.participant || '');
    if (d.extra) rec.extra = d.extra;
    if (d.fwd) rec.fwd = true;
    if (d.poll) rec.poll = true;
    if (d.vo) rec.vo = true;
    if (d.quote) {
      rec.quoteId = d.quote.id;
      const qm = this.findIn(jid, d.quote.id);
      const qfrom = qm ? (qm.fromMe ? 'You' : (qm.sender || this.nameOf(qm.who) || '')) : (d.quote.participant ? (d.quote.participant.split('@')[0] === this.me ? 'You' : this.nameOf(d.quote.participant) || d.quote.participant.split('@')[0]) : '');
      const qtext = (qm && qm.text) || d.quote.text || '';
      rec.quoteText = ((qfrom || (!isGroup ? (fromMe ? this.nameOf(jid) : 'You') : '')) + ': ' + qtext).slice(0, 60);
    }
    const prev = this.findIn(jid, key.id);
    if (prev) { for (const f of ['rx', 'rc', 'star', 'edited', 'deleted']) if (prev[f] != null) rec[f] = prev[f]; if (prev.deleted) { rec.text = prev.text; rec.kind = 't'; } }
    if (['i', 'a', 'v', 'd', 's'].includes(c.kind) && this.B) {
      try { rec.raw = JSON.parse(JSON.stringify({ key, message: wm.message }, this.B.BufferJSON.replacer)); } catch (e) { /* skip */ }
    }
    const isNew = this.store.addMsg(jid, rec);
    const ch = this.store.chat(jid);
    if (!ch.name) ch.name = this.nameOf(jid) || (isGroup ? '' : (!fromMe && wm.pushName) || '');
    if (ts >= ch.ts) { ch.ts = ts; ch.text = (fromMe ? 'You: ' : '') + c.text; }
    if (isNew && !fromMe && live) ch.unread++;
    this.store.save();
    if (live) {
      this.emit('event', { type: 'msg', jid, id: rec.id });
      this.emit('event', { type: 'chat' });
    }
  }

  // ---- interface used by server.js ----
  flagsOf(jid, c) {
    let f = '';
    if (c.pinned) f += 'p';
    if (c.mute && (c.mute < 0 || c.mute > Date.now())) f += 'm';
    if (c.archived) f += 'a';
    if (c.umark) f += 'u';
    const ps = this.pres[jid];
    if (ps && !jid.endsWith('@g.us')) { if (ps.online) f += 'o'; if (ps.typing) f += 't'; }
    return f;
  }
  async chats(n, filter) {
    filter = filter || 'all';
    const starred = (jid) => (this.store.msgs[jid] || []).some((m) => m.star);
    const rows = Object.entries(this.store.chats).filter(([jid, c]) => {
      if (!c.ts) return false;
      if (filter === 'archived') return !!c.archived;
      if (c.archived) return false;
      if (filter === 'unread') return c.unread > 0 || c.umark;
      if (filter === 'groups') return jid.endsWith('@g.us');
      if (filter === 'starred') return starred(jid);
      if (filter === 'fav') return !!c.pinned; // WhatsApp has no favourites list over Baileys; pinned chats stand in
      return true;
    }).sort((a, b) => b[1].ts - a[1].ts).slice(0, n);
    return rows.map(([jid, c]) => ({
      jid, name: c.name || this.nameOf(jid) || jid.split('@')[0], unread: c.unread, ts: c.ts, text: c.text, isGroup: jid.endsWith('@g.us'),
      flags: this.flagsOf(jid, c), draft: '',
    }));
  }
  reactionStr(m) {
    const cnt = {};
    for (const e of Object.values(m.rx || {})) cnt[e] = (cnt[e] || 0) + 1;
    return Object.keys(cnt).map((e) => e + cnt[e]).join(' ');
  }
  out(m) {
    let fl = '';
    if (m.star) fl += 's'; if (m.edited) fl += 'e'; if (m.deleted) fl += 'd'; if (m.fwd) fl += 'f';
    if (m.raw) fl += 'm'; if (m.poll) fl += 'p'; if (m.vo) fl += 'v';
    return { id: m.id, fromMe: m.fromMe, ts: m.ts, status: m.status, sender: m.sender, kind: m.kind, text: m.text,
      quoteId: m.quoteId || '', quoteText: m.quoteText || '', reactions: this.reactionStr(m), flags: fl, extra: m.extra || '' };
  }
  async msgs(jid, n, before) {
    let list = (this.store.msgs[jid] || []).slice();
    if (before) {
      const i = list.findIndex((m) => m.id === before);
      if (i >= 0) list = list.slice(0, i);
    }
    return list.slice(-n).map((m) => this.out(m));
  }
  need() { if (!this.sock || this.state !== 'open') throw new Error('not connected'); return this.sock; }
  // resolve a message id to {jid, m}
  target(id) {
    const f = this.store.findMsg(id);
    if (!f || f.status) throw new Error('message not found');
    return f;
  }
  keyOf(f) {
    const k = { remoteJid: f.jid, id: f.m.id, fromMe: !!f.m.fromMe };
    if (f.jid.endsWith('@g.us') && !f.m.fromMe && f.m.who) k.participant = f.m.who;
    return k;
  }
  // WAMessage usable as `quoted` / `forward` source
  wmOf(f) {
    if (f.m.raw) return JSON.parse(JSON.stringify(f.m.raw), this.B.BufferJSON.reviver);
    if (f.m.kind === 't') return { key: this.keyOf(f), message: { conversation: f.m.text } };
    return null;
  }
  async send(jid, text, quote) {
    const sock = this.need();
    const opts = {};
    if (quote) {
      const f = this.target(quote); const wm = this.wmOf(f);
      if (!wm) throw new Error('cannot quote this message');
      opts.quoted = wm;
    }
    const sent = await sock.sendMessage(jid, { text }, opts);
    this.onMessage(sent, true);
    return sent.key.id;
  }
  async sendMedia(jid, kind, o) {
    const sock = this.need();
    let content;
    if (kind === 'image') content = { image: o.buffer, mimetype: o.mime, caption: o.caption || undefined };
    else if (kind === 'video') content = { video: o.buffer, mimetype: o.mime, caption: o.caption || undefined, seconds: o.seconds };
    else if (kind === 'ptt') content = { audio: o.buffer, ptt: true, mimetype: o.mime, seconds: o.seconds };
    else if (kind === 'audio') content = { audio: o.buffer, mimetype: o.mime, seconds: o.seconds };
    else content = { document: o.buffer, mimetype: o.mime, fileName: o.name || 'file', caption: o.caption || undefined };
    const opts = {};
    if (o.quote) { const wm = this.wmOf(this.target(o.quote)); if (!wm) throw new Error('cannot quote this message'); opts.quoted = wm; }
    const sent = await sock.sendMessage(jid, content, opts);
    this.onMessage(sent, true);
    return sent.key.id;
  }
  async react(id, emoji) {
    const sock = this.need(); const f = this.target(id);
    await sock.sendMessage(f.jid, { react: { text: emoji, key: this.keyOf(f) } });
    this.applyReaction(f.jid, id, 'me', emoji, true);
  }
  async edit(id, text) {
    const sock = this.need(); const f = this.target(id);
    if (!f.m.fromMe) throw new Error('can only edit own messages');
    if (f.m.kind !== 't') throw new Error('can only edit text messages');
    await sock.sendMessage(f.jid, { text, edit: this.keyOf(f) });
    this.applyEdit(f.jid, id, text, true);
  }
  async del(id, everyone) {
    const sock = this.need(); const f = this.target(id);
    if (everyone) {
      await sock.sendMessage(f.jid, { delete: this.keyOf(f) });
      this.applyDelete(f.jid, id, true);
    } else {
      await sock.chatModify({ deleteForMe: { key: this.keyOf(f), timestamp: f.m.ts, deleteMedia: false } }, f.jid);
      this.store.removeMsg(f.jid, id);
      this.emit('event', { type: 'delete', jid: f.jid, id });
    }
  }
  async forward(id, jid) {
    const sock = this.need(); const f = this.target(id);
    const wm = this.wmOf(f);
    if (!wm) throw new Error('message content unavailable');
    const sent = await sock.sendMessage(jid, { forward: wm });
    this.onMessage(sent, true);
    return sent.key.id;
  }
  async star(id, on) {
    const sock = this.need(); const f = this.target(id);
    await sock.chatModify({ star: { messages: [{ id, fromMe: !!f.m.fromMe }], star: !!on } }, f.jid);
    f.m.star = !!on; this.store.save();
    this.emit('event', { type: 'msg', jid: f.jid, id });
  }
  async location(jid, lat, lon, label) {
    const sock = this.need();
    const sent = await sock.sendMessage(jid, { location: { degreesLatitude: lat, degreesLongitude: lon, name: label || undefined } });
    this.onMessage(sent, true);
    return sent.key.id;
  }
  async msginfo(id) {
    const f = this.target(id);
    const rows = [];
    const rc = f.m.rc || {};
    for (const [j, r] of Object.entries(rc)) {
      const name = this.nameOf(j) || j.split('@')[0];
      if (r.d) rows.push({ type: 'delivered', ts: r.d, name });
      if (r.r) rows.push({ type: 'read', ts: r.r, name });
      if (r.p) rows.push({ type: 'played', ts: r.p, name });
    }
    return rows;
  }
  async contacts(q) {
    q = String(q || '').toLowerCase();
    const rows = [];
    for (const [jid, name] of Object.entries(this.store.names)) {
      if (!jid.endsWith('@s.whatsapp.net')) continue;
      const number = jid.split('@')[0];
      if (q && !String(name).toLowerCase().includes(q) && !number.includes(q)) continue;
      rows.push({ jid, name, number, about: this.store.about[jid] || '' });
    }
    rows.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    return rows.slice(0, 50);
  }
  async search(q) {
    q = String(q).toLowerCase();
    const chats = Object.keys(this.store.chats).filter((j) => (this.nameOf(j) || j).toLowerCase().includes(q))
      .slice(0, 20).map((jid) => ({ jid, name: this.nameOf(jid) || jid.split('@')[0] }));
    const msgs = [];
    for (const [jid, list] of Object.entries(this.store.msgs)) {
      for (const m of list) if (!m.deleted && String(m.text).toLowerCase().includes(q)) msgs.push({ jid, id: m.id, ts: m.ts, text: m.text });
    }
    msgs.sort((a, b) => b.ts - a.ts);
    return { chats, msgs: msgs.slice(0, 30) };
  }
  async msgsearch(jid, q, n) {
    q = String(q).toLowerCase();
    return (this.store.msgs[jid] || []).filter((m) => !m.deleted && String(m.text).toLowerCase().includes(q)).slice(-n).map((m) => this.out(m));
  }
  async newchat(number) {
    const sock = this.need();
    const r = await sock.onWhatsApp(number + '@s.whatsapp.net');
    const hit = r && r[0] && r[0].exists ? r[0].jid : null;
    return hit;
  }
  async avatarSource(jid) {
    const sock = this.need();
    const url = await sock.profilePictureUrl(jid, 'preview');
    if (!url) return null;
    const r = await fetch(url);
    if (!r.ok) return null;
    return Buffer.from(await r.arrayBuffer());
  }
  async chatinfo(jid) {
    const sock = this.need();
    const ch = this.store.chats[jid] || {};
    const isGroup = jid.endsWith('@g.us');
    const info = { jid, name: ch.name || this.nameOf(jid) || jid.split('@')[0], about: this.store.about[jid] || '',
      number: isGroup ? '' : jid.split('@')[0], avatar: false, group: null,
      muted: !!(ch.mute && (ch.mute < 0 || ch.mute > Date.now())), blocked: this.blocked.has(jid), ephemeral: ch.eph || 0 };
    try { info.avatar = !!(await sock.profilePictureUrl(jid, 'preview')); } catch (e) { /* none */ }
    if (isGroup) {
      const g = await sock.groupMetadata(jid);
      info.name = g.subject || info.name;
      info.ephemeral = g.ephemeralDuration || info.ephemeral;
      info.group = { desc: g.desc || '', owner: g.owner || '', created: g.creation || 0,
        members: (g.participants || []).map((p) => {
          const j = p.phoneNumber || p.id;
          return { jid: j, name: this.nameOf(j) || this.nameOf(p.id) || String(j).split('@')[0], role: p.admin === 'superadmin' ? 'super' : (p.admin ? 'admin' : '') };
        }) };
    } else {
      try {
        const st = await sock.fetchStatus(jid);
        const e = Array.isArray(st) ? st[0] : st;
        const txt = e && (e.status && e.status.status != null ? e.status.status : e.status);
        if (typeof txt === 'string') { info.about = txt; this.store.about[jid] = txt; this.store.save(); }
      } catch (e) { /* keep cached */ }
    }
    return info;
  }
  lastMsgs(jid) {
    const l = this.store.msgs[jid] || [];
    if (!l.length) throw new Error('no messages in chat');
    const m = l[l.length - 1];
    return [{ key: { remoteJid: jid, id: m.id, fromMe: !!m.fromMe }, messageTimestamp: m.ts }];
  }
  async chatctl(jid, a, v) {
    const sock = this.need();
    const ch = this.store.chat(jid);
    switch (a) {
      case 'mute': {
        const h = parseFloat(v) || 0;
        const until = h > 0 ? Date.now() + h * 3600000 : -1;
        await sock.chatModify({ mute: until }, jid); ch.mute = until; break;
      }
      case 'unmute': await sock.chatModify({ mute: null }, jid); ch.mute = 0; break;
      case 'archive': await sock.chatModify({ archive: true, lastMessages: this.lastMsgs(jid) }, jid); ch.archived = true; break;
      case 'unarchive': await sock.chatModify({ archive: false, lastMessages: this.lastMsgs(jid) }, jid); ch.archived = false; break;
      case 'pin': await sock.chatModify({ pin: true }, jid); ch.pinned = true; break;
      case 'unpin': await sock.chatModify({ pin: false }, jid); ch.pinned = false; break;
      case 'unread': await sock.chatModify({ markRead: false, lastMessages: this.lastMsgs(jid) }, jid); ch.umark = true; break;
      case 'clear': await sock.chatModify({ clear: true, lastMessages: this.lastMsgs(jid) }, jid); this.store.msgs[jid] = []; ch.text = ''; break;
      case 'delete': await sock.chatModify({ delete: true, lastMessages: this.lastMsgs(jid) }, jid); delete this.store.chats[jid]; delete this.store.msgs[jid]; break;
      case 'block': await sock.updateBlockStatus(jid, 'block'); this.blocked.add(jid); break;
      case 'unblock': await sock.updateBlockStatus(jid, 'unblock'); this.blocked.delete(jid); break;
      case 'ephemeral': {
        const secs = parseInt(v, 10);
        if (![0, 86400, 604800, 7776000].includes(secs)) throw new Error('bad ephemeral value');
        if (jid.endsWith('@g.us')) await sock.groupToggleEphemeral(jid, secs);
        else await sock.sendMessage(jid, { disappearingMessagesInChat: secs });
        ch.eph = secs; break;
      }
      default: throw new Error('unsupported');
    }
    this.store.save();
    this.emit('event', { type: 'chat' });
  }
  jidsOf(v) {
    return String(v || '').split(',').map((x) => x.trim()).filter(Boolean).map((x) => (x.includes('@') ? x : x.replace(/\D/g, '') + '@s.whatsapp.net'));
  }
  async group(a, jid, v, p) {
    const sock = this.need();
    switch (a) {
      case 'create': {
        const members = this.jidsOf(p);
        if (!v) throw new Error('subject required');
        const g = await sock.groupCreate(v, members);
        return g.id;
      }
      case 'subject': await sock.groupUpdateSubject(jid, v); return '';
      case 'desc': await sock.groupUpdateDescription(jid, v); return '';
      case 'add': case 'remove': case 'promote': case 'demote': {
        const list = this.jidsOf(v || p);
        if (!list.length) throw new Error('numbers required');
        const r = await sock.groupParticipantsUpdate(jid, list, a);
        const bad = (r || []).filter((x) => x.status && String(x.status) !== '200');
        if (bad.length) throw new Error('failed for ' + bad.length + ' (status ' + bad[0].status + ')');
        return '';
      }
      case 'leave': await sock.groupLeave(jid); return '';
      case 'invite': return await sock.groupInviteCode(jid);
      default: throw new Error('unsupported');
    }
  }
  async profile() {
    const sock = this.need();
    const own = this.me + '@s.whatsapp.net';
    let about = this.store.about[own] || '';
    try {
      const st = await sock.fetchStatus(own);
      const e = Array.isArray(st) ? st[0] : st;
      const txt = e && (e.status && e.status.status != null ? e.status.status : e.status);
      if (typeof txt === 'string') { about = txt; this.store.about[own] = txt; this.store.save(); }
    } catch (e) { /* cached */ }
    return { name: (sock.user && sock.user.name) || this.store.names[own] || '', about, number: this.me };
  }
  async setme(name, about) {
    const sock = this.need();
    if (name != null) await sock.updateProfileName(name.slice(0, 25));
    if (about != null) { await sock.updateProfileStatus(about.slice(0, 139)); this.store.about[this.me + '@s.whatsapp.net'] = about; this.store.save(); }
  }
  async presence(jid, on) {
    const sock = this.need();
    if (on) await sock.presenceSubscribe(jid);
    else delete this.pres[jid]; // WhatsApp has no unsubscribe; stop reporting locally
  }
  async statuses() {
    this.store.pruneStatuses();
    return Object.entries(this.store.statuses).map(([jid, l]) => ({
      jid, name: this.nameOf(jid) || jid.split('@')[0], count: l.length, ts: l[l.length - 1].ts,
    })).sort((a, b) => b.ts - a.ts);
  }
  async statusItems(jid) {
    return (this.store.statuses[jid] || []).map((m) => ({ id: m.id, ts: m.ts, kind: m.kind, text: m.text }));
  }
  async markRead(jid) {
    const ch = this.store.chat(jid); ch.unread = 0; this.store.save();
    const sock = this.need();
    const unread = (this.store.msgs[jid] || []).filter((m) => !m.fromMe).slice(-20);
    if (unread.length) {
      await sock.readMessages(unread.map((m) => ({ remoteJid: jid, id: m.id, fromMe: false, participant: undefined })));
    }
  }
  async rawMsg(id) {
    const f = this.store.findMsg(id);
    if (!f || !f.m.raw) return null;
    return JSON.parse(JSON.stringify(f.m.raw), this.B.BufferJSON.reviver);
  }
  async download(id) {
    const wm = await this.rawMsg(id);
    if (!wm) return null;
    const sock = this.sock;
    return this.B.downloadMediaMessage(wm, 'buffer', {}, { logger: this.logger, reuploadRequest: sock && sock.updateMediaMessage });
  }
  async thumbSource(id) {
    const f = this.store.findMsg(id);
    if (!f || !['i', 's', 'v'].includes(f.m.kind)) return null;
    try { return await this.download(id); } catch (e) { return null; }
  }
  async media(id) {
    const wm = await this.rawMsg(id);
    if (!wm) return null;
    try {
      const buffer = await this.download(id);
      const m = unwrap(wm.message);
      const node = m.imageMessage || m.audioMessage || m.videoMessage || m.documentMessage || m.stickerMessage || {};
      return { buffer, mime: node.mimetype || 'application/octet-stream', name: node.fileName || '' };
    } catch (e) { return null; }
  }
  async typing(jid, on) {
    const sock = this.need();
    await sock.sendPresenceUpdate(on ? 'composing' : 'paused', jid);
  }
  async rejectCall(id) {
    const sock = this.need();
    const c = this.lastCall && this.lastCall[id];
    if (!c) throw new Error('unknown call');
    await sock.rejectCall(id, c.from);
  }
  async pair(phone) {
    if (!this.sock) throw new Error('not ready');
    if (this.state === 'open') throw new Error('already linked');
    const code = await this.sock.requestPairingCode(phone);
    return String(code).replace(/[^A-Za-z0-9]/g, '').slice(0, 8);
  }
  // Clean stop: no reconnects, flush the store, close the socket. Auth creds are written by
  // Baileys on every creds.update, so nothing else is pending.
  async shutdown() {
    this.stopped = true;
    try { this.store.flush(); } catch (e) { /* ignore */ }
    try { if (this.sock && this.sock.end) this.sock.end(undefined); } catch (e) { /* ignore */ }
    try { this.store.flush(); } catch (e) { /* ignore */ }
  }
  async logout() {
    this.stopped = true;
    try { if (this.sock) await this.sock.logout(); } catch (e) { /* ignore */ }
    this.wipeAuth();
    this.qr = null;
    this.setState('loggedout', '');
    this.stopped = false;
    setTimeout(() => this.connect().catch(() => {}), 1000);
  }
}
module.exports = { BaileysBackend, classify, mapStatus, details };
