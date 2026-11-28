// Scheduled WhatsApp sender — runs from GitHub Actions every few minutes.
// Sends the due messages the cloud API isn't allowed to (outside WhatsApp's 24h window)
// as a linked device of Elior's own WhatsApp, exactly like WhatsApp Web.
// The linked-device keys live in Firebase ENCRYPTED (AES-256-GCM, key derived from the
// SEND_SECRET repo secret) — the database alone can't open them.
// PUBLIC REPO: the log prints counts / booleans only. Never names, phones, texts or keys.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, Browsers } from '@whiskeysockets/baileys';
import pino from 'pino';

const R = 'https://elior-studio-default-rtdb.firebaseio.com/whatsapp';
const SECRET = String(process.env.SEND_SECRET || '').trim();
const log = (...a) => console.log('[wa-web]', ...a);
if (!SECRET) { log('no secret'); process.exit(1); }
const KEY = crypto.createHash('sha256').update('wa-web-state|' + SECRET).digest();

async function db(p, method = 'GET', body) {
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(R + p + '.json', { method, body: body === undefined ? undefined : JSON.stringify(body) });
      if (r.ok) return await r.json();
    } catch (_) {}
    await new Promise(s => setTimeout(s, 1500 * (i + 1)));
  }
  throw new Error('db ' + method);
}
const enc = buf => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const out = Buffer.concat([c.update(buf), c.final()]); return Buffer.concat([iv, c.getAuthTag(), out]).toString('base64'); };
const dec = b64 => { const b = Buffer.from(b64, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]); };
const sig = (to, text, at) => crypto.createHash('sha256').update(SECRET + '|' + to + '|' + text + '|' + at).digest('hex');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-'));
async function loadState() {
  const s = await db('/weblink/state');
  if (!s || !s.blob) return false;
  const files = JSON.parse(dec(s.blob).toString('utf8'));
  for (const [n, v] of Object.entries(files)) fs.writeFileSync(path.join(DIR, n.replace(/[\/\\]/g, '_')), v);
  return true;
}
async function saveState() {
  const files = {};
  for (const n of fs.readdirSync(DIR)) files[n] = fs.readFileSync(path.join(DIR, n), 'utf8');
  await db('/weblink/state', 'PUT', { blob: enc(Buffer.from(JSON.stringify(files))), ts: Date.now() });
}

const now = Date.now();
const [box, req, status] = await Promise.all([db('/outbox'), db('/weblink/request'), db('/weblink/status')]);
const linked = !!(status && status.linked);
const due = Object.entries(box || {}).filter(([, it]) => it && it.status === 'pending' && it.route === 'web' && Number(it.at) <= now + 60000);
const wantLink = !!(req && req.phone && now - Number(req.ts || 0) < 30 * 60e3);
log('due=' + due.length, 'linked=' + linked, 'link_request=' + wantLink);
if (!due.length && !wantLink) process.exit(0);
if (!wantLink && !linked) { log('not linked — nothing to do'); process.exit(0); }

if (!wantLink) await loadState();
else { await db('/weblink/state', 'DELETE'); await db('/weblink/code', 'DELETE'); }
let { state, saveCreds } = await useMultiFileAuthState(DIR);
let codes = 0;
let version; try { version = (await fetchLatestBaileysVersion()).version; } catch (_) {}

let sent = 0, failed = 0, done = false, gaveUp = false;
async function flush(sock) {
  for (const [id, it] of due) {
    const to = String(it.to || '').replace(/\D/g, ''), text = String(it.text || '').slice(0, 4000);
    const mark = patch => db('/outbox/' + id, 'PATCH', patch);
    if (!to || !text || it.sig !== sig(to, text, it.at)) { await mark({ status: 'failed', err: 'חתימה לא תקינה', doneTs: Date.now() }); failed++; continue; }
    try {
      // re-check right before sending, so a message cancelled meanwhile never goes out
      const cur = await db('/outbox/' + id);
      if (!cur || cur.status !== 'pending') continue;
      await mark({ status: 'sending' });
      await sock.sendMessage(to + '@s.whatsapp.net', { text });
      await mark({ status: 'sent', doneTs: Date.now(), via: 'web' });
      await db('/msgs', 'POST', { dir: 'out', phone: to, text, ts: Date.now(), via: 'sched' });
      await db('/waiting/' + to, 'DELETE');
      sent++;
    } catch (e) { await mark({ status: 'failed', err: 'השליחה לא עברה — אפשר לנסות שוב', doneTs: Date.now() }); failed++; }
  }
}

function start(attempt = 0) {
  const sock = makeWASocket({
    auth: state, version, logger: pino({ level: 'silent' }), browser: Browsers.macOS('Maestro'),
    printQRInTerminal: false, syncFullHistory: false, markOnlineOnConnect: false,
    shouldSyncHistoryMessage: () => false, generateHighQualityLinkPreview: false
  });
  sock.ev.on('creds.update', saveCreds);
  let asked = false;
  sock.ev.on('connection.update', async u => {
    log('update', u.connection || '-', u.qr ? 'qr' : '', u.isNewLogin ? 'newlogin' : '', (u.lastDisconnect && u.lastDisconnect.error && u.lastDisconnect.error.output && u.lastDisconnect.error.output.statusCode) || '');
    if (wantLink && !asked && !state.creds.registered && u.qr) {
      asked = true;
      await new Promise(s => setTimeout(s, 2500));
      try {
        const code = await sock.requestPairingCode(String(req.phone).replace(/\D/g, ''));
        codes++;
        await db('/weblink/code', 'PUT', { code, ts: Date.now(), n: codes });
        try { await fetch('https://ravid-whatsapp.djeliorravid.workers.dev/wa-pair', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code, sig: crypto.createHash('sha256').update(SECRET + '|pair|' + code).digest('hex') }) }).then(async r => log('push', r.status, (await r.text()).replace(/[^a-z0-9:{}",]/gi, '').slice(0, 60))); } catch (_) { log('push failed'); }
        log('pairing code ready');
      } catch (e) { log('pairing code failed', String(e && e.message || e).replace(/\d{6,}/g, '#').slice(0, 120)); await db('/weblink/status', 'PUT', { linked: false, err: 'pair', ts: Date.now() }); gaveUp = true; }
    }
    if (u.connection === 'open') {
      log('connected');
      if (wantLink) { await db('/weblink/request', 'DELETE'); await db('/weblink/code', 'DELETE');
        await db('/weblink/status', 'PUT', { linked: true, ts: Date.now() }); }
      await new Promise(s => setTimeout(s, 4000));
      await flush(sock);
      await new Promise(s => setTimeout(s, 6000)); // let acks + key updates land
      done = true;
      try { sock.end(undefined); } catch (_) {}
    }
    if (u.connection === 'close' && !done) {
      const code = u.lastDisconnect && u.lastDisconnect.error && u.lastDisconnect.error.output && u.lastDisconnect.error.output.statusCode;
      // linking: a pairing code lives ~2.5 min — if it wasn't entered, issue a fresh one (up to 3)
      if (wantLink && !(state.creds && state.creds.registered)) {
        if (codes >= 3) { gaveUp = true; return; }
        for (const n of fs.readdirSync(DIR)) fs.rmSync(path.join(DIR, n), { force: true });
        ({ state, saveCreds } = await useMultiFileAuthState(DIR));
        setTimeout(() => start(0), 1500); return;
      }
      if (code === DisconnectReason.loggedOut) {
        log('logged out'); await db('/weblink/status', 'PUT', { linked: false, err: 'logged_out', ts: Date.now() });
        await db('/weblink/state', 'DELETE'); gaveUp = true; return;
      }
      if (attempt < 4) setTimeout(() => start(attempt + 1), 2000); else gaveUp = true;
    }
  });
}
start();
const limit = Date.now() + (wantLink ? 9 * 60e3 : 3 * 60e3);
while (!done && !gaveUp && Date.now() < limit) await new Promise(s => setTimeout(s, 1000));
if (done || (state.creds && state.creds.registered)) await saveState();
if (wantLink && !done && !gaveUp) { await db('/weblink/code', 'DELETE'); log('code not entered in time'); }
log('sent=' + sent, 'failed=' + failed, 'ok=' + done);
process.exit(0);
