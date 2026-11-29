'use strict';
// Media conversion helpers (ffmpeg / ffprobe only). All work on Buffers via temp files.
// Tool paths come from configure() (env FFMPEG_PATH / FFPROBE_PATH via config.js).
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tools = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' };
const present = { ffmpeg: null, ffprobe: null }; // null = unknown (not checked yet)
function configure(o) {
  if (o && o.ffmpeg) tools.ffmpeg = o.ffmpeg;
  if (o && o.ffprobe) tools.ffprobe = o.ffprobe;
  present.ffmpeg = present.ffprobe = null;
}
function probeTool(bin) {
  return new Promise((resolve) => {
    let p;
    try { p = spawn(bin, ['-version'], { stdio: 'ignore' }); } catch (e) { return resolve(false); }
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) { /* */ } resolve(false); }, 10000);
    p.on('error', () => { clearTimeout(t); resolve(false); });
    p.on('close', (c) => { clearTimeout(t); resolve(c === 0); });
  });
}
async function check() {
  present.ffmpeg = await probeTool(tools.ffmpeg);
  present.ffprobe = await probeTool(tools.ffprobe);
  return { ffmpeg: present.ffmpeg, ffprobe: present.ffprobe, ffmpegPath: tools.ffmpeg, ffprobePath: tools.ffprobe };
}
const hasFfmpeg = () => present.ffmpeg !== false;

let active = 0;
const queue = [];
const MAX_PARALLEL = 2;
async function slot(fn) {
  if (active >= MAX_PARALLEL) await new Promise((r) => queue.push(r));
  active++;
  try { return await fn(); } finally { active--; const n = queue.shift(); if (n) n(); }
}

function run(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const name = cmd === tools.ffprobe ? 'ffprobe' : 'ffmpeg';
    if (present[name] === false) return reject(new Error(name + ' not available'));
    let p;
    try { p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return reject(new Error(name + ' not available')); }
    let out = [], err = '';
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    const t = setTimeout(() => { p.kill('SIGKILL'); }, timeoutMs || 120000);
    p.on('error', (e) => { clearTimeout(t); reject(new Error(name + ' not available')); });
    p.on('close', (code) => {
      clearTimeout(t);
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error('convert failed'));
    });
  });
}

async function withTmp(buf, inExt, fn) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'retrowa-'));
  const inp = path.join(dir, 'in' + inExt);
  try {
    await fs.promises.writeFile(inp, buf);
    return await fn(inp, dir);
  } finally { fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

// generic ffmpeg: outArgs includes output extension via `ext`
function ffmpeg(buf, inExt, ext, args, timeoutMs) {
  return slot(() => withTmp(buf, inExt, async (inp, dir) => {
    const out = path.join(dir, 'out' + ext);
    await run(tools.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', inp, ...args, out], timeoutMs);
    return fs.promises.readFile(out);
  }));
}

function sniff(buf) {
  if (!buf || buf.length < 12) return 'unknown';
  if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'webp';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'jpeg';
  if (buf.slice(1, 4).toString() === 'PNG') return 'png';
  if (buf.slice(0, 3).toString() === 'GIF') return 'gif';
  return 'other';
}

const duration = (buf, ext) => slot(() => withTmp(buf, ext || '.bin', async (inp) => {
  try {
    const o = await run(tools.ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', inp], 20000);
    return Math.max(0, Math.round(parseFloat(o.toString()) || 0));
  } catch (e) { return 0; }
}));

module.exports = {
  sniff, duration, configure, check, hasFfmpeg, tools,
  toPtt: (buf) => ffmpeg(buf, '.bin', '.ogg', ['-vn', '-t', '900', '-c:a', 'libopus', '-b:a', '24k', '-ar', '48000', '-ac', '1', '-application', 'voip', '-f', 'ogg']),
  toAac: (buf) => ffmpeg(buf, '.bin', '.m4a', ['-vn', '-t', '1800', '-c:a', 'aac', '-b:a', '64k', '-ac', '1', '-f', 'ipod']),
  toMp4: (buf) => ffmpeg(buf, '.bin', '.mp4', ['-t', '600', '-vf', "scale='min(640,iw)':-2", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '64k', '-ac', '2', '-movflags', '+faststart', '-f', 'mp4'], 300000),
  toWav: (buf, maxSec) => ffmpeg(buf, '.bin', '.wav', ['-vn', '-t', String(maxSec || 180), '-ar', '8000', '-ac', '1', '-c:a', 'pcm_s16le', '-f', 'wav']),
  toAmr: (buf, maxSec) => ffmpeg(buf, '.bin', '.amr', ['-vn', '-t', String(maxSec || 180), '-ar', '8000', '-ac', '1', '-c:a', 'libopencore_amrnb', '-b:a', '12.2k', '-f', 'amr']),
  // H.263 only allows standard sizes, so 176x144 (QCIF) is used; 320x240 is not encodable.
  to3gp: (buf) => ffmpeg(buf, '.bin', '.3gp', ['-t', '300', '-vf', 'scale=176:144:force_original_aspect_ratio=decrease,pad=176:144:(ow-iw)/2:(oh-ih)/2',
    '-r', '12', '-c:v', 'h263', '-b:v', '120k', '-c:a', 'libopencore_amrnb', '-ar', '8000', '-ac', '1', '-b:a', '12.2k', '-f', '3gp'], 300000),
  videoFrame: (buf) => ffmpeg(buf, '.bin', '.png', ['-frames:v', '1', '-f', 'image2', '-c:v', 'png']),
  // first frame of a webp (also animated) as PNG scaled to fit w x w
  async webpToPng(buf, w) {
    return slot(() => withTmp(buf, '.webp', async (inp, dir) => {
      const out = path.join(dir, 'out.png');
      await run(tools.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', inp, '-frames:v', '1', '-vf', "scale='min(" + w + ",iw)':-2", '-f', 'image2', '-c:v', 'png', out], 30000);
      return fs.promises.readFile(out);
    }));
  },
};
