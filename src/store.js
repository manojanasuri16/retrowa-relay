'use strict';
// Small bounded JSON store of chats + recent messages, persisted to disk.
const fs = require('fs');
const path = require('path');

class Store {
  constructor(dir, { maxChats = 200, maxMsgs = 100 } = {}) {
    this.file = path.join(dir, 'store.json');
    this.maxChats = maxChats; this.maxMsgs = maxMsgs;
    this.chats = {};   // jid -> {name, unread, ts, text, isGroup}
    this.msgs = {};    // jid -> [{id,fromMe,ts,status,sender,kind,text,raw?}]
    this.names = {};   // jid -> contact/group name
    this.statuses = {}; // jid -> [{id,ts,kind,text,raw?}] (status@broadcast posts, kept apart from chats)
    this.about = {};   // jid -> about text
    this.timer = null;
    fs.mkdirSync(dir, { recursive: true });
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.chats = d.chats || {}; this.msgs = d.msgs || {}; this.names = d.names || {};
      this.statuses = d.statuses || {}; this.about = d.about || {};
    } catch (e) { /* fresh */ }
  }
  save() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, 2000);
    if (this.timer.unref) this.timer.unref();
  }
  flush() {
    try {
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ chats: this.chats, msgs: this.msgs, names: this.names, statuses: this.statuses, about: this.about }));
      fs.renameSync(tmp, this.file);
    } catch (e) { console.error('store save failed', e.message); }
  }
  clear() { this.chats = {}; this.msgs = {}; this.names = {}; this.statuses = {}; this.about = {}; this.flush(); }
  chat(jid) {
    if (!this.chats[jid]) this.chats[jid] = { name: '', unread: 0, ts: 0, text: '', isGroup: jid.endsWith('@g.us') };
    return this.chats[jid];
  }
  addMsg(jid, m) {
    const list = this.msgs[jid] || (this.msgs[jid] = []);
    const i = list.findIndex((x) => x.id === m.id);
    if (i >= 0) list[i] = Object.assign(list[i], m);
    else { list.push(m); list.sort((a, b) => a.ts - b.ts); }
    // keep raw only on the newest media messages to bound size
    if (list.length > this.maxMsgs) list.splice(0, list.length - this.maxMsgs);
    let withRaw = 0;
    for (let k = list.length - 1; k >= 0; k--) if (list[k].raw && ++withRaw > 20) delete list[k].raw;
    this.prune();
    this.save();
    return i < 0;
  }
  prune() {
    const jids = Object.keys(this.chats);
    if (jids.length <= this.maxChats) return;
    jids.sort((a, b) => this.chats[b].ts - this.chats[a].ts);
    for (const j of jids.slice(this.maxChats)) { delete this.chats[j]; delete this.msgs[j]; }
  }
  findMsg(id) {
    for (const jid of Object.keys(this.msgs)) {
      const m = this.msgs[jid].find((x) => x.id === id);
      if (m) return { jid, m };
    }
    for (const jid of Object.keys(this.statuses)) {
      const m = this.statuses[jid].find((x) => x.id === id);
      if (m) return { jid, m, status: true };
    }
    return null;
  }
  addStatus(jid, m) {
    const list = this.statuses[jid] || (this.statuses[jid] = []);
    const i = list.findIndex((x) => x.id === m.id);
    if (i >= 0) Object.assign(list[i], m); else list.push(m);
    list.sort((a, b) => a.ts - b.ts);
    if (list.length > 15) list.splice(0, list.length - 15);
    this.pruneStatuses();
    this.save();
  }
  pruneStatuses() {
    const cutoff = Math.floor(Date.now() / 1000) - 24 * 3600;
    for (const j of Object.keys(this.statuses)) {
      this.statuses[j] = this.statuses[j].filter((x) => x.ts >= cutoff);
      if (!this.statuses[j].length) delete this.statuses[j];
    }
    const jids = Object.keys(this.statuses);
    if (jids.length > 60) {
      jids.sort((a, b) => this.statuses[b].slice(-1)[0].ts - this.statuses[a].slice(-1)[0].ts);
      for (const j of jids.slice(60)) delete this.statuses[j];
    }
  }
  removeMsg(jid, id) {
    const list = this.msgs[jid]; if (!list) return false;
    const i = list.findIndex((x) => x.id === id);
    if (i < 0) return false;
    list.splice(i, 1); this.save(); return true;
  }
}
module.exports = { Store };
