// ═════════════════════════════════════════════════════════════════
//  Ravid Studio — WhatsApp webhook receiver + sender
//  Runs as a Cloudflare Worker. Meta (via DualHook coexistence)
//  delivers message webhooks here; we answer the hub.challenge
//  verification handshake and write a compact record of every
//  incoming customer message + every reply Elior sends from the
//  WhatsApp Business app into the app's Firebase RTDB, where the
//  "ממתינים לתשובה" screen reads it.
//
//  /send — replies FROM the app, via Meta's Graph API. Requires two
//  SECRETS configured in the Cloudflare dashboard (Settings →
//  Variables and Secrets — NEVER hardcoded here, this file is public):
//    WHATSAPP_TOKEN — the Meta access token
//    SEND_SECRET    — a password of your choosing; the app asks for
//                     it once and sends it with every /send call
//
//  HOURLY SERVER PUSH (v8) — the worker itself reminds Elior's iPhone
//  "X אנשים מחכים לתשובה" through Apple Push, so reminders arrive even
//  when the app has been closed for days. Needs:
//    • a Cron Trigger:  Settings → Triggers → Cron Triggers → 0 * * * *
//    • three more secrets: APNS_KEY (the full contents of the .p8 key
//      file from Apple Developer → Keys), APNS_KEY_ID, APNS_TEAM_ID
//  Without them the cron runs and quietly does nothing (result logged
//  to /whatsapp/pushlog for debugging).
//
//  Deploy: Cloudflare dashboard → Workers → Create → paste → Deploy.
//  The public URL of this worker is the "Webhook URL" DualHook asks
//  for, and VERIFY_TOKEN below is the "Verify token".
// ═════════════════════════════════════════════════════════════════

const VERIFY_TOKEN = 'ravid-studio-whatsapp-2026';
const FIREBASE = 'https://elior-studio-default-rtdb.firebaseio.com/whatsapp';
const DB_ROOT = 'https://elior-studio-default-rtdb.firebaseio.com';
const PHONE_ID = '1552942354566265';   // 050-8494247 business number (DualHook coexistence, 13.12.2026); was 1246363738550836
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};
// Whitespace-proof secret: pasted values often carry a stray trailing
// space or newline — never let that break auth or signatures.
function sendSecret(env) {
  return String((env && env.SEND_SECRET) || '').trim();
}
// ── Firebase credential (lockdown step 1). Every request this server makes to the Realtime Database carries
// the database secret, so the server keeps working once the rules are locked. Set per request from env; the
// secret is appended only to database URLs and never logged.
const FB_HOST = 'https://elior-studio-default-rtdb.firebaseio.com';
let _fbSecret = '';
const _rawFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = function (input, init) {
  try {
    if (_fbSecret) {
      const u = typeof input === 'string' ? input : (input instanceof URL ? input.href : null);
      if (u && u.startsWith(FB_HOST) && !/[?&]auth=/.test(u)) input = u + (u.includes('?') ? '&' : '?') + 'auth=' + encodeURIComponent(_fbSecret);
    }
  } catch (_) {}
  return _rawFetch(input, init);
};
function useFbSecret(env) { _fbSecret = String((env && env.FIREBASE_DB_SECRET) || '').trim(); }

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json', ...CORS }
  });
}

// ── appsecret_proof: Meta now requires HMAC-SHA256(token, app_secret)
// on Graph API calls ("appsecret_proof is required but not provided",
// 1.8.26). Computed only when META_APP_SECRET is set; without it the
// calls go out unsigned exactly as before.
const _proofCache = {};
async function graphProof(token, env) {
  // Meta DOES require appsecret_proof on this System-User token
  // (confirmed 4.9.26: no proof -> "required"). Sign every call with
  // META_APP_SECRET — the secret of the app that owns the token.
  const isAsstTok = !!(env && env.ASSISTANT_TOKEN && String(token || '').trim() === String(env.ASSISTANT_TOKEN).trim());
  const secret = env && (isAsstTok ? (env.META_APP_SECRET_ASSISTANT || '') : env.META_APP_SECRET);
  if (!secret || !token) return '';
  const ck = token.slice(-12);
  if (_proofCache[ck]) return _proofCache[ck];
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(String(secret).trim()),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(token));
  const hex = [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
  _proofCache[ck] = hex;
  return hex;
}
async function graphFetch(path, token, env, init) {
  init = init || {};
  // ── DualHook outbound (5.9.26) — the WhatsApp number was onboarded
  // via DualHook coexistence, so the Meta app + secret live on their
  // side and no appsecret_proof we can compute is valid. DualHook
  // exposes a Graph-compatible endpoint that signs to Meta for us:
  // same path + body, only the host and the auth key change. Their
  // Meta credentials stay encrypted on their end. Routes every Graph
  // call (send / media / mark-read) when DUALHOOK_KEY is set.
  const dh = env && env.DUALHOOK_KEY && String(env.DUALHOOK_KEY).trim();
  // v705: the DualHook key belongs to the business number's connection only. The assistant number
  // (ASSISTANT_PHONE_ID) is not on DualHook — sending it through DualHook made every call "key for the
  // wrong connection". Those calls go straight to Meta with the assistant's own token.
  const asst = env && env.ASSISTANT_PHONE_ID && String(env.ASSISTANT_PHONE_ID).trim();
  const isAsst = !!(asst && (String(path).startsWith(asst) || (env.ASSISTANT_TOKEN && String(token || '').trim() === String(env.ASSISTANT_TOKEN).trim())));
  if (dh && !isAsst) {
    init.headers = Object.assign({ 'Authorization': 'Bearer ' + dh }, init.headers || {});
    return fetch('https://api.dualhook.com/v25.0/' + path, init);
  }
  // trim BOTH sides of the token: the HMAC runs over the exact bytes,
  // so a stray newline pasted with the secret years ago silently makes
  // every proof invalid while the Bearer header still authenticates.
  token = String(token || '').trim();
  let u = 'https://graph.facebook.com/v21.0/' + path;
  const proof = await graphProof(token, env);
  if (proof) u += (u.indexOf('?') === -1 ? '?' : '&') + 'appsecret_proof=' + proof;
  init.headers = Object.assign({ 'Authorization': 'Bearer ' + token }, init.headers || {});
  return fetch(u, init);
}

export default {
  async fetch(request, env, ctx) {
    useFbSecret(env);
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    // ── /public/* — client pages (proposal, workshop, contract, pay, booking) get ONLY their own item ──
    if (url.pathname.startsWith('/public/')) return publicApi(request, env, url);

    // ── /mcp/<key> — read-only MCP server for Claude (custom connector) ──
    // The key is sha256(SEND_SECRET + '|mcp'), shown in the app's settings; nothing can be written through it.
    if (url.pathname.startsWith('/mcp/')) return mcpHandle(request, env, url);

    // Meta's one-time webhook verification handshake
    if (request.method === 'GET') {
      if (url.searchParams.get('hub.mode') === 'subscribe' &&
          url.searchParams.get('hub.verify_token') === VERIFY_TOKEN) {
        return new Response(url.searchParams.get('hub.challenge') || '', { status: 200 });
      }
      // ── /media — stream a WhatsApp voice note (or any media) to the
      // app. Meta media URLs need the API token and expire in minutes,
      // so the app can't fetch them itself; this proxies with auth. ──
      // ── /pay/go?id=<ref>&n=<installments> — the client's click. The
      // Morning/Grow form URL dies after ~10 minutes, so the branded page
      // never links to it directly: it comes here, we mint a fresh form
      // NOW (with the installment count the client picked) and redirect.
      // Needs MORNING_API_ID + MORNING_API_SECRET (GitHub secrets).
      if (url.pathname === '/pay/go') {
        const id = String(url.searchParams.get('id') || '').replace(/[^A-Za-z0-9_-]/g, '');
        const nReq = Math.max(1, Math.min(12, Number(url.searchParams.get('n')) || 1));
        const back = 'https://djeliorravid-crypto.github.io/elior-studio-app/pay.html?id=' + encodeURIComponent(id);
        const fail = msg => new Response('<!doctype html><html lang="he" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:Heebo,system-ui,sans-serif;background:#f6f3ee;color:#1c1713;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;text-align:center"><div><p style="font-size:16px;line-height:1.7">' + msg + '</p><a href="' + back + '" style="color:#8a6d3b">חזרה</a></div></body></html>', { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
        if (!id) return fail('קישור לא תקין.');
        let rec = null;
        try { rec = await fetch(DB_ROOT + '/grow_links/' + id + '.json').then(r => r.json()); } catch (_) {}
        if (!rec) return fail('הקישור לא נמצא. אנא בקשו קישור חדש.');
        if (rec.paid) return Response.redirect(back, 302);
        if (rec.urls && rec.urls[nReq]) return Response.redirect(rec.urls[nReq], 302);   // pre-made Grow links (pasted)
        if (!env.MORNING_API_ID || !env.MORNING_API_SECRET) return rec.url ? Response.redirect(rec.url, 302) : fail('דף התשלום אינו זמין כרגע. אנא פנו לאליאור.');
        // env plugin id is the verified-correct one; a stale/wrong id in the
        // record (e.g. the API id pasted by mistake) must not win → env first.
        const pluginId = String(env.MORNING_PLUGIN_ID || rec.pluginId || '').trim();
        if (!pluginId) return rec.url ? Response.redirect(rec.url, 302) : fail('דף התשלום אינו מוגדר. אנא פנו לאליאור.');
        const n = Math.min(nReq, Math.max(1, Number(rec.payments) || 1));
        try {
          const tk = await fetch('https://api.greeninvoice.co.il/api/v1/account/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: String(env.MORNING_API_ID).trim(), secret: String(env.MORNING_API_SECRET).trim() }) }).then(r => r.json()).catch(() => null);
          if (!tk || !tk.token) { await diag(env, 'pay-go-token-fail', { id }); return fail('לא ניתן לפתוח את דף התשלום כרגע. נסו שוב בעוד רגע.'); }
          const amount = Number(rec.cardSum) > Number(rec.sum) ? Number(rec.cardSum) : Number(rec.sum);
          const notifyKey = (await sha256hex('grow|' + sendSecret(env))).slice(0, 24);
          const body = {
            description: rec.title || 'תשלום לרביד סטודיו', type: Number(rec.docType) || 400, lang: 'he', currency: 'ILS', vatType: 0,
            amount, maxPayments: n, pluginId,
            client: { name: rec.name || 'לקוח', emails: rec.email ? [rec.email] : [], phone: rec.phone || '', add: true },
            income: [{ description: rec.title || 'שירותי אולפן', quantity: 1, price: amount, currency: 'ILS', vatType: 0 }],
            remarks: 'Ravid Studio', custom: id,
            successUrl: url.origin + '/grow/thanks', failureUrl: back + '&failed=1', notifyUrl: url.origin + '/grow/notify?k=' + notifyKey + '&src=morning'
          };
          const r = await fetch('https://api.greeninvoice.co.il/api/v1/payments/form', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tk.token }, body: JSON.stringify(body) });
          const j = await r.json().catch(() => null);
          if (!r.ok || !j || !j.url) { await diag(env, 'pay-go-form-fail', { id, status: r.status, msg: j && (j.errorMessage || j.message) }); return fail('דף התשלום לא נפתח: ' + ((j && (j.errorMessage || j.message)) || ('שגיאה ' + r.status)) + '. אנא פנו לאליאור.'); }
          return Response.redirect(j.url, 302);
        } catch (e) { await diag(env, 'pay-go-error', { id, msg: String(e && e.message).slice(0, 120) }); return fail('תקלה זמנית. נסו שוב בעוד רגע.'); }
      }
      if (url.pathname === '/grow/thanks') {
        return new Response('<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>תודה</title></head>'
          + '<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:linear-gradient(160deg,#2a1810,#5c3a28);color:#fff;font-family:Heebo,system-ui,sans-serif;text-align:center;padding:24px">'
          + '<div><div style="font-size:54px">🎉</div><h1 style="font-size:30px;margin:10px 0 6px">תודה רבה!</h1><p style="font-size:16px;color:rgba(255,255,255,.8);margin:0">התשלום התקבל. נתראה באולפן 🎹<br>אליאור רביד · Ravid Studio</p></div></body></html>',
          { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
      if (url.pathname === '/media') {
        const sec = String(url.searchParams.get('sec') || '').trim();
        if (!env || !sendSecret(env) || sec !== sendSecret(env)) return new Response('forbidden', { status: 403 });
        const id = String(url.searchParams.get('id') || '').replace(/[^\w.-]/g, '');
        if (!id || !(env.WHATSAPP_TOKEN || env.DUALHOOK_KEY)) return new Response('missing id/token', { status: 400 });
        const { meta, res: media } = await mediaFetch(id, env);
        if (!meta || !meta.url) return new Response('media expired or not found', { status: 404 });
        if (!media) return new Response('media fetch failed', { status: 502 });
        return new Response(media.body, {
          headers: {
            'Content-Type': meta.mime_type || 'application/octet-stream',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'private, max-age=1800'
          }
        });
      }
      return new Response('ravid-studio-whatsapp-webhook', { status: 200 });
    }

    if (request.method !== 'POST') return new Response('ok', { status: 200 });

    // ── shared bits for the app-facing endpoints ──
    const graphMsg = (body) => graphFetch(PHONE_ID + '/messages', env.WHATSAPP_TOKEN, env, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const markRead = async (id) => {
      if (!id) return;
      try {
        await graphMsg({ messaging_product: 'whatsapp', status: 'read', message_id: id });
      } catch (_) {}
    };

    // ── /send — text reply from the app ──
    if (url.pathname === '/send') {
      let b = null;
      try { b = await request.json(); } catch (_) { return json({ error: 'bad json' }, 400); }
      // trim both sides — a stray space/newline picked up while
      // pasting the secret must never break sending
      if (!env || !sendSecret(env) || !b || String(b.secret || '').trim() !== sendSecret(env)) {
        return json({ error: 'forbidden' }, 403);
      }
      if (!env.WHATSAPP_TOKEN) return json({ error: 'WHATSAPP_TOKEN not configured' }, 500);
      const to = String(b.to || '').replace(/\D/g, '');
      const text = String(b.text || '').slice(0, 4000);
      if (!to || !text) return json({ error: 'missing to/text' }, 400);
      await markRead(b.readId);   // customer's message → read (no more unanswered look)
      const r = await graphMsg({ messaging_product: 'whatsapp', to, type: 'text', text: { body: text } });
      const j = await r.json().catch(() => ({}));
      if (r.ok) {
        // API sends don't echo back on the webhook — record ourselves
        // so the app's waiting row clears instantly.
        await fetch(FIREBASE + '/msgs.json', {
          method: 'POST',
          body: JSON.stringify({ dir: 'out', phone: to, text, ts: Date.now(), via: 'app' })
        });
        await fetch(FIREBASE + '/waiting/' + to + '.json', { method: 'DELETE' });
        return json({ ok: true });
      }
      return json({ error: (j.error && j.error.message) || ('graph ' + r.status), code: j.error && j.error.code });
    }

    // ── /gcaltok — the app hands over its fresh Google Calendar
    // token (55-min lifetime) so the worker can mirror events into
    // Google Calendar THE MOMENT a command lands, app closed or not.
    // Stored AES-GCM-encrypted in RTDB; only the worker can read it. ──
    if (url.pathname === '/gcaltok') {
      let b = null;
      try { b = await request.json(); } catch (_) { return json({ error: 'bad json' }, 400); }
      if (!env || !sendSecret(env) || !b || String(b.secret || '').trim() !== sendSecret(env)) {
        return json({ error: 'forbidden' }, 403);
      }
      const token = String(b.token || '');
      const exp = Number(b.exp) || 0;
      if (!token || !exp) return json({ error: 'missing token/exp' }, 400);
      const key = await gcalCryptKey(env);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(token));
      const b64 = (buf) => btoa(String.fromCharCode.apply(null, new Uint8Array(buf)));
      await fetch(FIREBASE + '/gcaltok.json', {
        method: 'PUT',
        body: JSON.stringify({ iv: b64(iv), ct: b64(ct), exp })
      });
      return json({ ok: true });
    }

    // ── /twilio — Twilio WhatsApp sandbox webhook. A REAL WhatsApp
    // chat that answers him TODAY, no Meta onboarding: the reply rides
    // back on the TwiML response, so no Twilio credentials are needed.
    if (url.pathname === '/twilio') {
      const twiml = (s) => new Response(s, { headers: { 'Content-Type': 'text/xml' } });
      const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      let form = null;
      try { form = await request.formData(); } catch (_) { return twiml('<Response/>'); }
      const from = String(form.get('From') || '').replace(/\D/g, '');
      const text = String(form.get('Body') || '').trim();
      // Only Elior's number gets the assistant — anyone else who joins
      // the sandbox is ignored silently.
      if (!text || !from || from !== ownerDigits(env)) return twiml('<Response/>');
      const replies = [];
      await handleOwnerCmd(text, env, from, true, async (m) => { replies.push(String(m)); });
      return twiml(replies.length
        ? '<Response><Message>' + xml(replies.join('\n\n')) + '</Message></Response>'
        : '<Response/>');
    }

    // ── /tg — Telegram assistant webhook. A bot that ACTUALLY answers
    // him in a real chat TODAY, while Meta's onboarding block sits on
    // the WhatsApp assistant number. Free-form commands, freeMode=true.
    if (url.pathname === '/tg') {
      if (!env.TELEGRAM_TOKEN) return json({ ok: true });
      // Telegram echoes back the secret registered via setWebhook
      if (request.headers.get('x-telegram-bot-api-secret-token') !== sendSecret(env)) {
        return json({ error: 'forbidden' }, 403);
      }
      let b = null;
      try { b = await request.json(); } catch (_) { return json({ ok: true }); }
      const msg = b && (b.message || b.edited_message);
      const text = msg && msg.text;
      const chat = msg && msg.chat && msg.chat.id;
      if (!text || !chat) return json({ ok: true });
      // First person to write claims the bot as owner; anyone else is ignored.
      let ownerChat = await fetch(FIREBASE + '/tgchat.json').then(r => r.json()).catch(() => null);
      if (!ownerChat) {
        ownerChat = chat;
        await fetch(FIREBASE + '/tgchat.json', { method: 'PUT', body: JSON.stringify(chat) });
      }
      if (String(chat) !== String(ownerChat)) return json({ ok: true });
      const tgReply = async (m) => {
        try {
          await fetch('https://api.telegram.org/bot' + env.TELEGRAM_TOKEN + '/sendMessage', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: chat, text: String(m).slice(0, 4000) })
          });
        } catch (_) {}
      };
      await handleOwnerCmd(text, env, ownerDigits(env), true, tgReply);
      return json({ ok: true });
    }

    // ── /tg-setup — register this worker as the bot's webhook (run
    // once after TELEGRAM_TOKEN lands in secrets, via the probe CI) ──
    if (url.pathname === '/tg-setup') {
      let b = null;
      try { b = await request.json(); } catch (_) { return json({ error: 'bad json' }, 400); }
      if (!env || !sendSecret(env) || !b || String(b.secret || '').trim() !== sendSecret(env)) {
        return json({ error: 'forbidden' }, 403);
      }
      if (!env.TELEGRAM_TOKEN) return json({ error: 'TELEGRAM_TOKEN not set' }, 500);
      const r = await fetch('https://api.telegram.org/bot' + env.TELEGRAM_TOKEN + '/setWebhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: 'https://ravid-whatsapp.djeliorravid.workers.dev/tg',
          secret_token: sendSecret(env),
          allowed_updates: ['message']
        })
      });
      return json(await r.json().catch(() => ({})));
    }

    // ── /testcmd — run one assistant command end-to-end (real brain,
    // real data) and return the reply, for CI-driven verification ──
    if (url.pathname === '/testcmd') {
      let b = null;
      try { b = await request.json(); } catch (_) { return json({ error: 'bad json' }, 400); }
      if (!env || !sendSecret(env) || !b || String(b.secret || '').trim() !== sendSecret(env)) {
        return json({ error: 'forbidden' }, 403);
      }
      const replies = [];
      await handleOwnerCmd(String(b.text || ''), env, ownerDigits(env), true, async (m) => { replies.push(String(m)); });
      return json({ ok: true, replies });
    }

    // ── /contract-signed — the client page calls this right after a
    // signature is saved. Public, so it trusts nothing it's told: it reads
    // the contract from the database, checks it really was signed in the
    // last 30 minutes, and sends ONE push (marked so it never repeats). ──
    // ── /relay/push — the song platform (Elior Projects) sends its app notifications through this
    // server, which already holds the APNs key; the key never leaves here. Every request must be
    // signed (Ed25519) by the platform's private key; only the matching public key is stored here.
    if (url.pathname === '/relay/push' && request.method === 'POST') return relayPush(request, env);
    if (url.pathname === '/contract-signed') {
      let b = null;
      try { b = await request.json(); } catch (_) { return json({ error: 'bad json' }, 400); }
      const id = String((b && b.id) || '').replace(/[^A-Za-z0-9_\-]/g, '').slice(0, 80);
      if (!id) return json({ error: 'no id' }, 400);
      const done = await fetch(DB_ROOT + '/studio_diag/signed_push/' + id + '.json').then(r => r.json()).catch(() => null);
      if (done) return json({ ok: true, already: true });
      const all = await fetch(DB_ROOT + '/studio_data/contracts.json').then(r => r.json()).catch(() => null);
      const list = Array.isArray(all) ? all : all && typeof all === 'object' ? Object.values(all) : [];
      const c = list.find(x => x && x.id === id);
      const at = c && c.signature && Number(c.signature.signedAt);
      if (!c || !c.signature || !c.signature.dataUrl || !at || Date.now() - at > 30 * 60 * 1000) return json({ ok: false, why: 'not signed' }, 409);
      const who = String(c.signature.clientName || c.clientName || 'הלקוח').trim();
      const songs = Array.isArray(c.songs) && c.songs.length ? c.songs.join(' · ') : String(c.songTitle || '');
      await fetch(DB_ROOT + '/studio_diag/signed_push/' + id + '.json', { method: 'PUT', body: JSON.stringify(Date.now()) }).catch(() => {});
      const r = await sendApns(env, 'מזל טוב! ההסכם נחתם', who + ' חתם/ה על סיכום ההפקה' + (songs ? ' של "' + songs + '"' : '') + '. יוצאים לדרך.');
      return json({ ok: !!(r && r.ok), status: r ? r.status : 0 });
    }

    // ── /wa-tpl — find the WhatsApp Business Account behind the number and
    // create / check the "maestro_note" template used for scheduled
    // messages outside the 24h window. Secret-protected; returns ids and
    // statuses only, never a token. ──
    if (url.pathname === '/wa-tpl') {
      let b = null;
      try { b = await request.json(); } catch (_) { return json({ error: 'bad json' }, 400); }
      if (!env || !sendSecret(env) || !b || String(b.secret || '').trim() !== sendSecret(env)) return json({ error: 'forbidden' }, 403);
      const tok = env.WHATSAPP_TOKEN, out = { steps: [] };
      const g = async (path, init) => { try { const r = await graphFetch(path, tok, env, init); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (_) {} return { s: r.status, j, t: j ? '' : t.slice(0, 200) }; } catch (e) { return { s: -1, t: String(e && e.message).slice(0, 200) }; } };
      let waba = String(b.waba || (await fetch(FIREBASE + '/config/waba.json').then(x => x.json()).catch(() => '')) || '').replace(/\D/g, '');
      if (!waba) {
        for (const path of [PHONE_ID + '?fields=id,display_phone_number,verified_name,whatsapp_business_account', 'debug_token?input_token=' + encodeURIComponent(String(tok || '').trim()), 'me?fields=id,name,whatsapp_business_accounts']) {
          const r = await g(path); const jj = r.j || {};
          const cand = (jj.whatsapp_business_account && jj.whatsapp_business_account.id)
            || ((jj.data && jj.data.granular_scopes) || []).filter(x => /whatsapp_business_(management|messaging)/.test(x.scope)).map(x => (x.target_ids || [])[0]).find(Boolean)
            || (jj.whatsapp_business_accounts && jj.whatsapp_business_accounts.data && jj.whatsapp_business_accounts.data[0] && jj.whatsapp_business_accounts.data[0].id);
          out.steps.push({ path: path.split('?')[0].replace(/\d{6,}/, 'PHONE'), status: r.s, found: !!cand, err: (jj.error && jj.error.message || r.t || '').slice(0, 160) });
          if (cand) { waba = String(cand); break; }
        }
      }
      out.waba = waba || null;
      if (!waba) return json(out);
      const list = await g(waba + '/message_templates?name=maestro_note&fields=name,status,language,category,rejected_reason');
      out.list = { status: list.s, items: ((list.j && list.j.data) || []).map(x => ({ name: x.name, status: x.status, lang: x.language, cat: x.category, why: x.rejected_reason })), err: list.j && list.j.error && list.j.error.message };
      if (b.action === 'create' && !(out.list.items || []).some(x => x.lang === 'he')) {
        const body = { name: 'maestro_note', language: 'he', category: 'UTILITY', components: [{ type: 'BODY', text: 'היי {{1}}, הודעה מאליאור רביד:\n{{2}}\nאפשר לענות כאן לכל שאלה.', example: { body_text: [['דנה', 'מזכיר שמחר ב־11 אנחנו באולפן']] } }] };
        const c = await g(waba + '/message_templates', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        out.create = { status: c.s, id: c.j && c.j.id, state: c.j && c.j.status, cat: c.j && c.j.category, err: c.j && c.j.error && (c.j.error.error_user_msg || c.j.error.message) };
      }
      return json(out);
    }

    // ── /testpush — fire one APNs alert and return Apple's verdict,
    // so push problems are diagnosed with a curl instead of guesswork ──
    if (url.pathname === '/testpush') {
      let b = null;
      try { b = await request.json(); } catch (_) { return json({ error: 'bad json' }, 400); }
      if (!env || !sendSecret(env) || !b || String(b.secret || '').trim() !== sendSecret(env)) {
        return json({ error: 'forbidden' }, 403);
      }
      const r = await sendApns(env, '🤖 בדיקת התראות', String(b.text || 'אם אתה רואה את זה — ההתראות מהעוזר עובדות! ✅'));
      if (!r) return json({ ok: false, why: 'no APNS secrets or no device token in /whatsapp/push.json' });
      return json({ ok: r.ok, status: r.status, apple: await r.text() });
    }

    // ── /send-voice — recorded audio reply from the app ──
    if (url.pathname === '/send-voice') {
      let b = null;
      try { b = await request.json(); } catch (_) { return json({ error: 'bad json' }, 400); }
      if (!env || !sendSecret(env) || !b || String(b.secret || '').trim() !== sendSecret(env)) {
        return json({ error: 'forbidden' }, 403);
      }
      if (!env.WHATSAPP_TOKEN) return json({ error: 'WHATSAPP_TOKEN not configured' }, 500);
      const to = String(b.to || '').replace(/\D/g, '');
      const mime = String(b.mime || 'audio/mp4');
      if (!to || !b.audio) return json({ error: 'missing to/audio' }, 400);
      let bytes;
      try {
        const bin = atob(b.audio);
        bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      } catch (_) { return json({ error: 'bad audio encoding' }, 400); }
      // 1) upload the media to Meta
      const fd = new FormData();
      fd.append('messaging_product', 'whatsapp');
      fd.append('type', mime);
      fd.append('file', new Blob([bytes], { type: mime }), 'voice.m4a');
      const up = await graphFetch(PHONE_ID + '/media', env.WHATSAPP_TOKEN, env, {
        method: 'POST',
        body: fd
      });
      const uj = await up.json().catch(() => ({}));
      if (!up.ok || !uj.id) {
        return json({ error: (uj.error && uj.error.message) || ('upload ' + up.status) });
      }
      await markRead(b.readId);
      // 2) send as a REAL voice note (PTT with waveform) — voice:true
      //    is what makes WhatsApp render it like a normal recording,
      //    not an audio-file attachment. Only valid for OGG/Opus.
      const isOpus = mime.indexOf('ogg') !== -1;
      const audioObj = isOpus ? { id: uj.id, voice: true } : { id: uj.id };
      const r = await graphMsg({ messaging_product: 'whatsapp', to, type: 'audio', audio: audioObj });
      const j = await r.json().catch(() => ({}));
      if (r.ok) {
        await fetch(FIREBASE + '/msgs.json', {
          method: 'POST',
          body: JSON.stringify({ dir: 'out', phone: to, text: '[הקלטה קולית]', type: 'audio', ts: Date.now(), via: 'app' })
        });
        await fetch(FIREBASE + '/waiting/' + to + '.json', { method: 'DELETE' });
        return json({ ok: true });
      }
      return json({ error: (j.error && j.error.message) || ('graph ' + r.status), code: j.error && j.error.code });
    }

    // ══════════ GROW (משולם) — payment links from the app (25.9) ══════════
    // Secrets (GitHub → deploy syncs them): GROW_USER_ID, GROW_PAGE_CODE,
    // optional GROW_PAGE_CODE_RECURRING (dedicated הוראת-קבע page),
    // GROW_API_KEY (CreatePaymentLink header; docs' production value is
    // the default), GROW_HOST (default secure.meshulam.co.il),
    // GROW_VAT_TYPE (1 = עוסק מורשה, 3 = פטור ממע"מ).
    // ── /fx/research — research one fixed expense by name with Gemini +
    // Google Search grounding: typical price in Israel, is he overpaying,
    // cheaper alternatives. Advisory only. Needs GEMINI_KEY. (27.9) ──
    // ── /grow/read — read the amount/title from a Grow payment link the
    // user created in the Grow app and pasted, so the app auto-fills. It
    // calls the link page's own public data endpoint (page_hash). (27.9) ──
    if (url.pathname === '/grow/read') {
      let b = null;
      try { b = await request.json(); } catch (_) { return json({ error: 'bad json' }, 400); }
      if (!env || !sendSecret(env) || !b || String(b.secret || '').trim() !== sendSecret(env)) return json({ error: 'forbidden' }, 403);
      const link = String(b.url || '').trim();
      const m = link.match(/(?:pay\.grow\.link|grow\.link|meshulam\.co\.il)\/(?:[a-z_]+\?[^#]*l=)?([A-Za-z0-9~%._-]{6,})/i);
      let hash = m ? decodeURIComponent(m[1]) : '';
      if (!hash) { const seg = link.split(/[?#]/)[0].split('/').filter(Boolean).pop(); hash = seg || ''; }
      if (!hash) return json({ error: 'לא זיהיתי לינק של Grow' }, 400);
      const key = 'WqnMS3npu9IOxLc2lRfz8Ny9teEN87AACzSUma80';
      const hosts = ['https://api.grow.link/api/biz/web/1.1/DrawPaymentLinkPageData', 'https://secure.meshulam.co.il/api/biz/web/1.1/DrawPaymentLinkPageData'];
      let data = null, lastErr = '';
      for (const h of hosts) {
        try {
          const r = await fetch(h + '?page_hash=' + encodeURIComponent(hash), { headers: { 'x-api-key': key, 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1', 'Accept': 'application/json' } });
          const j = await r.json().catch(() => null);
          if (j && String(j.status) === '1' && j.data) { data = j.data; break; }
          lastErr = (j && j.err && (j.err.message || JSON.stringify(j.err))) || ('HTTP ' + r.status);
        } catch (e) { lastErr = String(e && e.message).slice(0, 100); }
      }
      if (!data) return json({ error: 'לא הצלחתי לקרוא את הלינק: ' + lastErr, hash }, 502);
      // dig out an amount + title + name from the page structure
      let amount = 0, title = '', name = '', maxPay = 1;
      try {
        const comp = data.components || {}, pf = comp.paymentForm || {}, ld = data.linkData || {};
        const cand = [pf.sum, pf.amount, pf.price, pf.total, ld.sum, ld.amount, ld.price,
          pf.closedAmount && pf.closedAmount.amount, (Array.isArray(pf.amountList) && pf.amountList[0] && (pf.amountList[0].amount || pf.amountList[0])),
          (Array.isArray(data.products) && data.products[0] && data.products[0].price),
          (data.paymentData && data.paymentData.sum)];
        for (const c of cand) { const n = Number(c); if (n > 0) { amount = n; break; } }
        // Fallback: deep-scan for a key literally named sum/amount/price/total
        // with a positive numeric value (Grow nests the fields differently
        // per link type; this catches the ones the explicit list missed).
        if (!(amount > 0)) {
          const seen = new Set(); const stack = [data]; const AMT = /^(sum|amount|price|total|paymentsum|closedamount)$/i;
          while (stack.length && !(amount > 0)) {
            const o = stack.pop(); if (!o || typeof o !== 'object' || seen.has(o)) continue; seen.add(o);
            for (const k of Object.keys(o)) {
              const v = o[k];
              if (v && typeof v === 'object') { stack.push(v); continue; }
              if (AMT.test(k)) { const n = Number(v); if (n > 0 && n < 1e7) { amount = n; break; } }
            }
          }
        }
        title = (pf.header || pf.description || (comp.logoAndName && comp.logoAndName.businessDescription) || (Array.isArray(data.products) && data.products[0] && data.products[0].name) || '').toString().slice(0, 80);
        name = ((data.client && data.client.name) || (pf.fullName && pf.fullName.value) || '').toString().slice(0, 60);
        maxPay = Number(ld.maxPayments || pf.maxPayments || (pf.payments && pf.payments.max)) || 1;
      } catch (_) {}
      // One-off diagnostic: log the real structure so field paths can be
      // verified against an actual pasted link. Safe to remove later.
      try { fetch(DB_ROOT + '/growreaddiag.json', { method: 'PUT', body: JSON.stringify({ at: Date.now(), hash, amount, title, name, keys: Object.keys(data || {}), pfKeys: Object.keys((data.components && data.components.paymentForm) || {}), ldKeys: Object.keys(data.linkData || {}), sample: JSON.stringify(data).slice(0, 3500) }) }).catch(() => {}); } catch (_) {}
      return json({ ok: true, hash, amount, title, name, maxPay });
    }
    if (url.pathname === '/fx/research') {
      const fxlog = (o) => fetch(DB_ROOT + '/fxdiag.json', { method: 'PUT', body: JSON.stringify(Object.assign({ at: Date.now() }, o)) }).catch(() => {});
      let b = null;
      try { b = await request.json(); } catch (_) { await fxlog({ stage: 'bad-json' }); return json({ error: 'bad json' }, 400); }
      if (!sendSecret(env)) { await fxlog({ stage: 'no-server-secret' }); return json({ error: 'SEND_SECRET חסר בשרת' }, 403); }
      if (!b || String(b.secret || '').trim() !== sendSecret(env)) { await fxlog({ stage: 'forbidden', got: b ? String(b.secret || '').length : 0 }); return json({ error: 'קוד השליחה לא תואם' }, 403); }
      if (!env.GEMINI_KEY) { await fxlog({ stage: 'no-gemini-key' }); return json({ error: 'GEMINI_KEY חסר בשרת' }, 500); }
      await fxlog({ stage: 'reached', name: String(b.name || '').slice(0, 40) });
      const name = String(b.name || '').slice(0, 80).trim();
      const price = Math.round(Number(b.price) || 0);
      if (!name) return json({ error: 'missing name' }, 400);
      const prompt = 'אתה יועץ פיננסי ישראלי חד וחסכן שעוזר לאולפן הקלטות ביתי בישראל לחסוך כסף.\n'
        + 'ההוצאה החודשית הקבועה: "' + name + '"' + (price ? ', שהעסק משלם עליה כיום ' + price + ' ש"ח בחודש' : '') + '.\n'
        + 'חפש בגוגל מידע עדכני על מחירים בישראל וספקים מתחרים, והחזר בדיוק את כל השבע השורות הבאות, כל שדה בשורה נפרדת, בעברית, בלי markdown ובלי טקסט נוסף. חובה למלא את כל השדות:\n'
        + 'WHAT: מה זה, משפט קצר\n'
        + 'TYPICAL: טווח מחיר טיפוסי בישראל בש"ח לחודש (מספרים)\n'
        + 'VERDICT: מילה אחת בלבד — fair או high או cheap (high אם משלם מעל הטווח)\n'
        + 'VERDICTTEXT: משפט אחד ברור — האם המחיר שהוא משלם סביר, ובכמה הוא חורג\n'
        + 'NEED: מילה אחת בלבד — essential או reducible או waste. essential=חיוני לתפעול האולפן שאי אפשר בלעדיו; reducible=נחוץ אבל אפשר להוזיל/לצמצם; waste=מותרות או כפילות שאפשר לשקול לבטל\n'
        + 'ALT: שם ספק/מסלול חלופי אמיתי בישראל | מחיר משוער בש"ח | יתרון קצר\n'
        + 'ALT: שם ספק/מסלול חלופי אמיתי בישראל | מחיר משוער בש"ח | יתרון קצר\n'
        + 'TIP: טיפ פעולה אחד קונקרטי לחיסכון (למשל: להתקשר ולבקש התאמת מחיר)\n'
        + 'דוגמה לפורמט:\n'
        + 'WHAT: חבילת סלולר\nTYPICAL: 20-40 ש"ח\nVERDICT: high\nVERDICTTEXT: אתה משלם כמעט כפול מהמקובל.\nNEED: reducible\nALT: We4G | 25 ש"ח | ללא הגבלה\nALT: 012 מובייל | 30 ש"ח | שירות טוב\nTIP: התקשר ובקש לעבור למסלול הזול, מיד יורידו.\n'
        + 'לפחות שתי שורות ALT עם ספקים אמיתיים. רק אם באמת אין שום חלופה בשוק (למשל ארנונה/שכירות), כתוב שורת ALT אחת: ALT: אין חלופה | | . אל תמציא מחירים, בסס על מה שמצאת.';
      let raw = '', lastErr = '';
      // Current Gemini models (verified live 27.9.2026): 2.0/1.5 are retired.
      // flash-latest auto-tracks the newest flash so this survives the next
      // rename too.
      const models = ['gemini-2.5-flash', 'gemini-flash-latest'];
      // 2.5 flash is a THINKING model — with a small token budget the internal
      // reasoning eats it all and the real answer gets truncated. Disable
      // thinking (thinkingBudget 0) and give plenty of output room.
      const fxGen = { temperature: 0.3, maxOutputTokens: 2048, thinkingConfig: { thinkingBudget: 0 } };
      // Try each model twice: first grounded with Google Search, then plain
      // (some API keys don't have search grounding — plain still helps).
      const bodies = [
        { contents: [{ parts: [{ text: prompt }] }], tools: [{ google_search: {} }], generationConfig: fxGen },
        { contents: [{ parts: [{ text: prompt }] }], generationConfig: fxGen }
      ];
      let quota = false;
      outer:
      for (const body of bodies) {
        for (const model of models) {
          try {
            const g = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent?key=' + env.GEMINI_KEY, {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
            });
            const gj = await g.json().catch(() => ({}));
            if (g.ok) {
              const parts = gj && gj.candidates && gj.candidates[0] && gj.candidates[0].content && gj.candidates[0].content.parts;
              raw = parts ? parts.map(p => p.text || '').join('').trim() : '';
              if (raw) break outer;
              lastErr = 'empty ' + model;
            } else {
              lastErr = model + ' ' + g.status + ' ' + ((gj && gj.error && gj.error.message) || '').slice(0, 120);
              // Google-Search grounding has a much smaller (often billing-gated)
              // free quota than plain calls. On a grounded 429, fall back to the
              // plain body (still has quota) instead of giving up. Only a 429 on
              // the plain body means we're really out.
              if (g.status === 429) { if (body.tools) break; quota = true; break outer; }
              if (g.status === 400 && body.tools) break;   // search not supported → drop to plain body
            }
          } catch (e) { lastErr = model + ' ' + String(e && e.message).slice(0, 80); }
        }
      }
      if (!raw) {
        await fetch(DB_ROOT + '/fxdiag.json', { method: 'PUT', body: JSON.stringify({ err: lastErr, name: name, at: Date.now() }) }).catch(() => {});
        if (quota) return json({ error: 'המכסה החינמית של Gemini נגמרה כרגע. נסה שוב בעוד דקה, או הפעל חיוב על מפתח ה-API (עולה גרושים) כדי להסיר את ההגבלה.', quota: true }, 429);
        return json({ error: 'לא הצלחתי לחקור כרגע: ' + (lastErr || 'שגיאת AI') }, 502);
      }
      // Line-format parser (robust vs grounded output). Falls back to JSON if the model still returned JSON.
      let out = null;
      const grab = (re) => { const m = raw.match(re); return m ? m[1].trim() : ''; };
      const what = grab(/WHAT:\s*(.+)/i);
      const typical = grab(/TYPICAL:\s*(.+)/i);
      let verdict = (grab(/VERDICT:\s*([A-Za-z]+)/i) || '').toLowerCase();
      if (!['fair','high','cheap'].includes(verdict)) verdict = 'unknown';
      const verdictText = grab(/VERDICTTEXT:\s*(.+)/i);
      let need = (grab(/NEED:\s*([A-Za-z]+)/i) || '').toLowerCase();
      if (!['essential','reducible','waste'].includes(need)) need = 'unknown';
      const tip = grab(/TIP:\s*(.+)/i);
      const alternatives = [];
      const altRe = /ALT:\s*(.+)/ig; let am;
      while ((am = altRe.exec(raw)) && alternatives.length < 3) {
        const parts = am[1].split('|').map(x => x.trim());
        if (parts[0] && !/^אין\b/.test(parts[0])) alternatives.push({ name: parts[0], price: parts[1] || '', why: parts[2] || '' });
      }
      if (what || typical || verdictText || alternatives.length) {
        out = { what, typical, verdict, verdictText, need, alternatives, tip };
      } else {
        // last resort: maybe it returned JSON after all
        const jr = raw.replace(/^```json?\s*/i, '').replace(/```\s*$/, '').trim();
        try { out = JSON.parse(jr); } catch (_) { const m = jr.match(/\{[\s\S]*\}/); if (m) { try { out = JSON.parse(m[0]); } catch (__) {} } }
      }
      if (!out) { await fetch(DB_ROOT + '/fxdiag.json', { method: 'PUT', body: JSON.stringify({ err: 'parse', raw: raw.slice(0, 400), at: Date.now() }) }).catch(() => {}); return json({ error: 'התשובה לא הובנה, נסה שוב' }, 502); }
      await fetch(DB_ROOT + '/fxdiag.json', { method: 'PUT', body: JSON.stringify({ ok: true, name, raw: raw.slice(0, 500), parsed: out, at: Date.now() }) }).catch(() => {});
      return json({ ok: true, name, price, data: out, at: Date.now() });
    }
    // ── /fx/ask — free follow-up question about one fixed expense / its tip.
    // Gets the expense + the research already shown as context, answers
    // briefly and concretely with Google-grounded Gemini. (27.9) ──
    if (url.pathname === '/fx/ask') {
      let b = null;
      try { b = await request.json(); } catch (_) { return json({ error: 'bad json' }, 400); }
      if (!env || !sendSecret(env) || !b || String(b.secret || '').trim() !== sendSecret(env)) return json({ error: 'forbidden' }, 403);
      if (!env.GEMINI_KEY) return json({ error: 'GEMINI_KEY חסר בשרת' }, 500);
      const name = String(b.name || '').slice(0, 80).trim();
      const price = Math.round(Number(b.price) || 0);
      const question = String(b.question || '').slice(0, 400).trim();
      if (!name || !question) return json({ error: 'missing name/question' }, 400);
      let ctx = '';
      try {
        const c = b.context || {};
        if (c.typical) ctx += 'מחיר טיפוסי בשוק: ' + c.typical + '. ';
        if (c.verdictText) ctx += c.verdictText + ' ';
        if (Array.isArray(c.alternatives) && c.alternatives.length) ctx += 'חלופות שהוזכרו: ' + c.alternatives.map(a => a.name + (a.price ? ' (' + a.price + ')' : '')).join(', ') + '. ';
        if (c.tip) ctx += 'טיפ קודם: ' + c.tip + '. ';
      } catch (_) {}
      const prompt = 'אתה יועץ פיננסי ישראלי חד, מעשי וישיר, שעוזר לאולפן הקלטות ביתי בישראל לחסוך.\n'
        + 'ההוצאה: "' + name + '"' + (price ? ', משלם עליה ' + price + ' ש"ח בחודש' : '') + '.\n'
        + (ctx ? 'מה שכבר ידוע: ' + ctx + '\n' : '')
        + 'השאלה של בעל העסק: "' + question + '"\n'
        + 'ענה בעברית, קצר וקונקרטי (עד 4 משפטים), עם מספרים/שמות ספקים אמיתיים אם רלוונטי, ובלי סימני markdown. אם צריך מידע עדכני חפש בגוגל. תכל\'ס — מה לעשות.';
      let ans = '', lastErr = '';
      const models = ['gemini-2.5-flash', 'gemini-flash-latest'];
      const askGen = { temperature: 0.4, maxOutputTokens: 1500, thinkingConfig: { thinkingBudget: 0 } };
      const bodies = [
        { contents: [{ parts: [{ text: prompt }] }], tools: [{ google_search: {} }], generationConfig: askGen },
        { contents: [{ parts: [{ text: prompt }] }], generationConfig: askGen }
      ];
      let quotaAsk = false;
      outerAsk:
      for (const body of bodies) {
        for (const model of models) {
          try {
            const g = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent?key=' + env.GEMINI_KEY, {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
            });
            const gj = await g.json().catch(() => ({}));
            if (g.ok) {
              const parts = gj && gj.candidates && gj.candidates[0] && gj.candidates[0].content && gj.candidates[0].content.parts;
              ans = parts ? parts.map(p => p.text || '').join('').trim() : '';
              if (ans) break outerAsk;
              lastErr = 'empty ' + model;
            } else {
              lastErr = model + ' ' + g.status + ' ' + ((gj && gj.error && gj.error.message) || '').slice(0, 100);
              if (g.status === 429) { if (body.tools) break; quotaAsk = true; break outerAsk; }
              if (g.status === 400 && body.tools) break;
            }
          } catch (e) { lastErr = model + ' ' + String(e && e.message).slice(0, 60); }
        }
      }
      if (!ans && quotaAsk) return json({ error: 'המכסה החינמית של Gemini נגמרה כרגע. נסה שוב בעוד דקה, או הפעל חיוב על המפתח.', quota: true }, 429);
      if (!ans) return json({ error: 'לא הצלחתי לענות כרגע: ' + (lastErr || 'שגיאת AI') }, 502);
      return json({ ok: true, answer: ans.slice(0, 1200), at: Date.now() });
    }
    if (url.pathname === '/grow/status') {
      let b = null; try { b = await request.json(); } catch (_) { b = {}; }
      if (!env || !sendSecret(env) || String((b && b.secret) || '').trim() !== sendSecret(env)) return json({ error: 'forbidden' }, 403);
      return json({ ok: true, configured: !!(env.GROW_USER_ID && env.GROW_PAGE_CODE), recurring: !!env.GROW_PAGE_CODE_RECURRING });
    }
    if (url.pathname === '/grow/link') {
      let b = null;
      try { b = await request.json(); } catch (_) { return json({ error: 'bad json' }, 400); }
      if (!env || !sendSecret(env) || !b || String(b.secret || '').trim() !== sendSecret(env)) return json({ error: 'forbidden' }, 403);
      if (!env.GROW_USER_ID || !env.GROW_PAGE_CODE) return json({ error: 'GROW_USER_ID / GROW_PAGE_CODE חסרים ב-GitHub Secrets' }, 500);
      const kind = String(b.kind || 'once');            // once | installments | recurring
      const sum = Math.round(Number(b.sum) * 100) / 100;
      const title = String(b.title || 'תשלום לרביד סטודיו').replace(/[<>"'&]/g, ' ').slice(0, 80);
      const fullName = String(b.fullName || '').replace(/[<>"'&]/g, ' ').trim();
      const phone = String(b.phone || '').replace(/\D/g, '').replace(/^972/, '0');
      const email = String(b.email || '').trim();
      const ref = String(b.ref || ('g' + Date.now().toString(36))).replace(/[^A-Za-z0-9_-]/g, '');
      if (!sum || sum <= 0) return json({ error: 'סכום חסר' }, 400);
      if (fullName.split(/\s+/).filter(Boolean).length < 2) return json({ error: 'Grow דורש שם מלא (שם + משפחה)' }, 400);
      if (!/^05\d{8}$/.test(phone)) return json({ error: 'Grow דורש טלפון ישראלי תקין (05X…)' }, 400);
      const host = String(env.GROW_HOST || 'https://secure.meshulam.co.il').replace(/\/$/, '');
      const pageCode = (kind === 'recurring' && env.GROW_PAGE_CODE_RECURRING) ? env.GROW_PAGE_CODE_RECURRING : env.GROW_PAGE_CODE;
      const self = url.origin;
      const notifyKey = (await sha256hex('grow|' + sendSecret(env))).slice(0, 24);
      const fd = new FormData();
      const put = (k, v) => { if (v !== undefined && v !== null && v !== '') fd.append(k, String(v)); };
      put('userId', String(env.GROW_USER_ID).trim());
      put('pageCode', String(pageCode).trim());
      put('paymentLinkType', 1);
      put('isActive', 1);
      put('chargeType', 1);
      put('title', title);
      put('successUrl', String(b.successUrl || (self + '/grow/thanks')));
      put('notifyUrl', self + '/grow/notify?k=' + notifyKey);
      put('customText[thankPageTitle]', 'תודה רבה');
      put('customText[thankPageDescription]', 'התשלום התקבל. נתראה באולפן');
      if (kind === 'recurring') {
        put('paymentTypes[0][type]', 'recurring');
        put('paymentTypes[0][recurring][recurringPaymentNum]', Math.max(1, Math.min(48, Number(b.paymentNum) || 12)));
      } else {
        put('paymentTypes[0][type]', 'payments');
        if (kind === 'installments' && Number(b.maxPaymentNum) >= 2) put('paymentTypes[0][payments][paymentsMaxPaymentNum]', Math.min(12, Number(b.maxPaymentNum)));
        else put('paymentTypes[0][payments][paymentsPaymentNum]', Math.max(1, Math.min(12, Number(b.paymentNum) || 1)));
      }
      put('pageFieldSettings[fullName][value]', fullName);
      put('pageFieldSettings[phone][value]', phone);
      put('pageFieldSettings[email][value]', email);
      put('products[data][0][name]', title);
      put('products[data][0][price]', sum);
      put('products[data][0][quantity]', 1);
      put('products[data][0][vatType]', Number(env.GROW_VAT_TYPE) || 1);
      // credit card · bit · Apple Pay · Google Pay
      put('transactionType[0]', 1); put('transactionType[1]', 6); put('transactionType[2]', 13); put('transactionType[3]', 14);
      put('cField1', ref);
      put('cField2', kind);
      // the studio look on Grow's own page
      put('backgroundColor', '#2A1810');
      put('buttonColor', '#D4A574');
      put('paymentButtonText', 'לתשלום');
      let r, j;
      try {
        r = await fetch(host + '/api/light/server/1.0/CreatePaymentLink', {
          method: 'POST', body: fd,
          headers: { 'x-api-key': String(env.GROW_API_KEY || 'WqnMS3npu9IOxLc2lRfz8Ny9teEN87AACzSUma80').trim() }
        });
        j = await r.json().catch(() => null);
      } catch (e) { return json({ error: 'Grow לא זמין: ' + (e && e.message) }, 502); }
      if (!j || String(j.status) !== '1' || !j.data || !j.data.url) {
        const msg = (j && j.err && (j.err.message || j.err)) || ('Grow HTTP ' + (r && r.status));
        await diag(env, 'grow-link-fail', { status: r && r.status, msg: String(msg).slice(0, 200), kind });
        return json({ error: String(msg).slice(0, 300) });
      }
      const rec = { id: ref, url: j.data.url, title, sum, name: fullName, kind, payments: Number(b.maxPaymentNum || b.paymentNum) || 1, created: Date.now(), paid: false };
      await fetch(DB_ROOT + '/grow_links/' + ref + '.json', { method: 'PUT', body: JSON.stringify(rec) }).catch(() => {});
      return json({ ok: true, id: ref, url: j.data.url });
    }
    // ── /morning/token — mint a Morning token server-side from the
    // account keys stored as worker secrets (MORNING_API_ID/SECRET). The
    // native app can't reach /account/token directly (CORS) and its own
    // stored keys may be stale; this makes token auth independent of the
    // app. Same account that issues the receipts. (28.9) ──
    if (url.pathname === '/morning/token') {
      let b = null;
      try { b = await request.json(); } catch (_) { return json({ error: 'bad json' }, 400); }
      if (!env || !sendSecret(env) || !b || String(b.secret || '').trim() !== sendSecret(env)) return json({ error: 'forbidden' }, 403);
      if (!env.MORNING_API_ID || !env.MORNING_API_SECRET) return json({ error: 'no_server_keys' }, 500);
      try {
        // Oct 2026: Morning moved token issuing to OAuth client-credentials on
        // api.morning.co (same key id/secret); the old /account/token is 404. Legacy kept as fallback.
        const id = String(env.MORNING_API_ID).trim(), secretK = String(env.MORNING_API_SECRET).trim();
        const o = await fetch('https://api.morning.co/idp/v1/oauth/token', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ grant_type: 'client_credentials', client_id: id, client_secret: secretK })
        });
        const oj = await o.json().catch(() => null);
        const otk = oj && (oj.accessToken || oj.access_token);
        if (otk) return json({ ok: true, token: otk, expires: Math.min(Number(oj.expiresIn || oj.expires_in) || 3600, 3600) - 300, via: 'oauth' });
        const r = await fetch('https://api.greeninvoice.co.il/api/v1/account/token', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id, secret: secretK })
        });
        const tk = await r.json().catch(() => null);
        if (!tk || !tk.token) return json({ error: 'token_failed', status: r.status, oauth: o.status, detail: (oj && (oj.error_description || oj.error || oj.message)) || (tk && (tk.errorMessage || tk.errorCode)) || '' }, 502);
        return json({ ok: true, token: tk.token, expires: tk.expires || 1800 });
      } catch (e) { return json({ error: 'network', detail: String(e && e.message).slice(0, 150) }, 502); }
    }
    // ── /morning/api — relay ONE call to Morning's API from the server
    // side. The app's direct browser calls die with "Load failed" on
    // endpoints that answer without CORS headers (25.9). The app sends
    // its own short-lived Morning token; nothing is stored here. ──
    if (url.pathname === '/morning/api') {
      let b = null;
      try { b = await request.json(); } catch (_) { return json({ error: 'bad json' }, 400); }
      if (!env || !sendSecret(env) || !b || String(b.secret || '').trim() !== sendSecret(env)) return json({ error: 'forbidden' }, 403);
      const path = String(b.path || ''); if (!/^\/[A-Za-z0-9_\/\-?=&.]+$/.test(path)) return json({ error: 'bad path' }, 400);
      const method = String(b.method || 'GET').toUpperCase();
      try {
        const r = await fetch('https://api.greeninvoice.co.il/api/v1' + path, {
          method, headers: Object.assign({ 'Content-Type': 'application/json' }, b.token ? { Authorization: 'Bearer ' + String(b.token) } : {}),
          body: method === 'GET' ? undefined : JSON.stringify(b.body || {})
        });
        const txt = await r.text(); let j = null; try { j = JSON.parse(txt); } catch (_) {}
        return json({ ok: r.ok, status: r.status, json: j, text: j ? undefined : txt.slice(0, 600) });
      } catch (e) { return json({ ok: false, status: 0, error: String(e && e.message).slice(0, 200) }); }
    }
    // Grow → us: server-to-server payment update (form-encoded, NOT json)
    // Two callers land here:
    //  a) notifyUrl of links WE created (form-encoded, carries ?k= a key
    //     derived from SEND_SECRET, has cField1 = our income ref)
    //  b) the dashboard Webhook Elior pastes into Grow's business site
    //     (JSON, carries "webhookKey" — must equal GROW_WEBHOOK_KEY)
    if (url.pathname === '/grow/notify') {
      let f = {};
      try {
        const ct = request.headers.get('content-type') || '';
        if (ct.indexOf('json') !== -1) f = await request.json();
        else { const fdIn = await request.formData(); fdIn.forEach((v, k) => { f[k] = String(v); }); }
      } catch (_) { return new Response('ok', { status: 200 }); }
      const expect = sendSecret(env) ? (await sha256hex('grow|' + sendSecret(env))).slice(0, 24) : '';
      // GROW_WEBHOOK_KEY may hold several keys separated by commas — Grow
      // issues one key per webhook (transactions / recurring runs).
      const dashKeys = String(env.GROW_WEBHOOK_KEY || '').split(',').map(x => x.trim()).filter(Boolean);
      const k = url.searchParams.get('k') || '';
      const okDerived = expect && k === expect;
      const gotKey = String(f.webhookKey || f.webhook_key || '').trim();
      const okDash = dashKeys.length > 0 && (dashKeys.indexOf(gotKey) !== -1 || dashKeys.indexOf(k) !== -1);
      if (!okDerived && !okDash) { await diag(env, 'grow-notify-forbidden', { hasKey: !!k, hasWk: !!(f.webhookKey || f.webhook_key) }); return new Response('forbidden', { status: 403 }); }
      if (f.error_message || f.regular_payment_id) {   // failed recurring charge
        await fetch(DB_ROOT + '/grow_failed/' + Date.now() + '.json', { method: 'PUT', body: JSON.stringify({ name: f.payer_name || '', sum: Number(f.sum) || 0, error: f.error_message || '', description: f.description || '', ts: Date.now() }) }).catch(() => {});
        return new Response('ok', { status: 200 });
      }
      // Morning's payment-form notification carries our ref in `custom`
      // and the amount in `amount`/`sum`/`total`; map it onto the same record.
      const ref = f.cField1 || (f['customFields[cField1]']) || f.custom || (f.payment && f.payment.custom) || '';
      if (f.amount != null && f.sum == null) f.sum = f.amount;
      if (f.total != null && f.sum == null) f.sum = f.total;
      if (!f.fullName && f.client && f.client.name) f.fullName = f.client.name;
      if (!f.fullName && f.clientName) f.fullName = f.clientName;
      const txId = String(f.transactionId || f.transactionCode || Date.now()).replace(/[^A-Za-z0-9_-]/g, '');
      const rec = { ref, sum: Number(f.sum != null ? f.sum : f.paymentSum) || 0, name: f.fullName || '', phone: f.payerPhone || '', asmachta: f.asmachta || '',
        paymentsNum: Number(f.paymentsNum) || 1, allPaymentsNum: Number(f.allPaymentsNum != null ? f.allPaymentsNum : f.allPaymentNum) || 1, paymentDate: f.paymentDate || '',
        description: f.description || f.paymentDesc || '', paymentType: f.paymentType || '', source: okDerived ? 'link' : 'webhook', ts: Date.now() };
      await fetch(DB_ROOT + '/grow_paid/' + txId + '.json', { method: 'PUT', body: JSON.stringify(rec) }).catch(() => {});
      if (ref) await fetch(DB_ROOT + '/grow_links/' + ref + '/paid.json', { method: 'PUT', body: 'true' }).catch(() => {});
      if (!f.transactionToken) { await diag(env, 'grow-paid', { ref, sum: rec.sum, source: rec.source }); return new Response('ok', { status: 200 }); }
      // ApproveTransaction — echo every field Grow sent us, plus our ids
      try {
        const host = String(env.GROW_HOST || 'https://secure.meshulam.co.il').replace(/\/$/, '');
        const fd2 = new FormData();
        Object.keys(f).forEach(k => fd2.append(k, String(f[k])));
        if (!f.pageCode) fd2.append('pageCode', String(env.GROW_PAGE_CODE || ''));
        if (!f.userId) fd2.append('userId', String(env.GROW_USER_ID || ''));
        const ar = await fetch(host + '/api/light/server/1.0/approveTransaction', { method: 'POST', body: fd2 });
        await diag(env, 'grow-paid', { ref, sum: rec.sum, approve: ar.status });
      } catch (e) { await diag(env, 'grow-approve-fail', { ref, msg: String(e && e.message).slice(0, 120) }); }
      return new Response('ok', { status: 200 });
    }

    let body = null;
    try { body = await request.json(); } catch (_) { return new Response('ok', { status: 200 }); }

    // Ack Meta IMMEDIATELY and process in the background — slow work
    // (like transcription) must never trigger webhook retries.
    if (ctx && ctx.waitUntil) {
      ctx.waitUntil(processWebhook(body, env));
      return new Response('ok', { status: 200 });
    }
    await processWebhook(body, env);
    return new Response('ok', { status: 200 });
  },

  // Cron Trigger (* * * * * — every minute): flush due scheduled
  // messages every run; the hourly "X מחכים" push fires only at the
  // top of the hour. A coarser 0 * * * * cron still works — both
  // jobs then run hourly.
  async scheduled(event, env, ctx) {
    useFbSecret(env);
    const jobs = [flushOutbox(env)];
    // v711: the hourly "X מחכים לתשובה" push is off at Elior's request (Claude Duet handles it)
    // if (new Date().getMinutes() === 0) jobs.push(hourlyPush(env));
    ctx.waitUntil(Promise.allSettled(jobs));
  }
};

// ── Scheduled messages: the app queues {to, text, at, sig} under
//    /whatsapp/outbox; each cron run sends whatever came due. The sig
//    (SHA-256 of SEND_SECRET|to|text|at) proves the item was queued by
//    the app — the DB alone can't mint a valid one. ──
async function sha256hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}
async function flushOutbox(env) {
  try {
    const box = await fetch(FIREBASE + '/outbox.json').then(r => r.json()).catch(() => null);
    if (!box) return;
    const now = Date.now();
    for (const id of Object.keys(box)) {
      const it = box[id] || {};
      // housekeeping: anything final and older than 30 days goes away
      if (it.status !== 'pending' && now - (Number(it.at) || 0) > 30 * 24 * 3600 * 1000) {
        await fetch(FIREBASE + '/outbox/' + id + '.json', { method: 'DELETE' });
        continue;
      }
      if (it.status !== 'pending' || Number(it.at) > now) continue;
      // route 'web' = sent by the linked-device sender (GitHub Actions, wa-web.yml), not here
      if (it.route === 'web') continue;
      const mark = (patch) => fetch(FIREBASE + '/outbox/' + id + '.json', {
        method: 'PATCH', body: JSON.stringify(patch)
      });
      const to = String(it.to || '').replace(/\D/g, '');
      const text = String(it.text || '').slice(0, 4000);
      if (!to || !text || !sendSecret(env) || !env.WHATSAPP_TOKEN) {
        // Name the exact missing piece — 'הגדרה חסרה' sent Elior
        // guessing. (Secrets must be added as type SECRET in the
        // dashboard; plain-text vars get wiped on every deploy.)
        const missing = !to ? 'מספר' : !text ? 'טקסט'
          : !sendSecret(env) ? 'SEND_SECRET חסר בענן'
          : 'WHATSAPP_TOKEN חסר בענן (Settings → Variables, סוג Secret)';
        await mark({ status: 'failed', err: missing, doneTs: now });
        continue;
      }
      const expect = await sha256hex(sendSecret(env) + '|' + to + '|' + text + '|' + it.at);
      if (it.sig !== expect) {
        await mark({ status: 'failed', err: 'חתימה לא תקינה', doneTs: now });
        continue;
      }
      const r = await graphFetch(PHONE_ID + '/messages', env.WHATSAPP_TOKEN, env, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body: text } })
      });
      let j = await r.json().catch(() => ({}));
      let ok = r.ok, via = 'sched';
      if (ok) {
        await mark({ status: 'sent', doneTs: now, via });
        await fetch(FIREBASE + '/msgs.json', {
          method: 'POST',
          body: JSON.stringify({ dir: 'out', phone: to, text, ts: now, via })
        });
        await fetch(FIREBASE + '/waiting/' + to + '.json', { method: 'DELETE' });
      } else {
        const err = (j.error && j.error.message) || ('graph ' + r.status);
        // Outside the 24h window: hand it to the linked-device sender if it's connected
        const code = j.error && j.error.code;
        if (code === 131047 || /24 hours|re-engagement/i.test(err)) {
          const st = await fetch(FIREBASE + '/weblink/status.json').then(x => x.json()).catch(() => null);
          if (st && st.linked) { await mark({ route: 'web' }); continue; }
        }
        await mark({ status: 'failed', err, doneTs: now });
        // The likeliest cause is Meta's 24h customer-service window —
        // tell the phone right away so it isn't a silent black hole.
        await sendApns(env, 'הודעה מתוזמנת מחכה לך', 'וואטסאפ לא אישר שליחה אוטומטית ל-' + to + ' — פתח את "הודעות מתוזמנות" ושלח בלחיצה').catch(() => {});
      }
    }
  } catch (_) {}
}

// ── Hourly "X מחכים לתשובה" push over Apple Push (APNs) ──
async function hourlyPush(env) {
  const log = { ts: Date.now(), count: 0, sent: false, err: '' };
  try {
    // Quiet hours 22:00–08:00 Israel time — same rule as in the app.
    const h = Number(new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Jerusalem', hour: 'numeric', hour12: false
    }).format(new Date())) % 24;
    if (h < 8 || h >= 22) { log.err = 'quiet hours'; return; }

    const [waiting, cls, marks, push] = await Promise.all([
      fetch(FIREBASE + '/waiting.json').then(r => r.json()).catch(() => null),
      fetch(FIREBASE + '/cls.json').then(r => r.json()).catch(() => null),
      fetch(FIREBASE + '/clients.json').then(r => r.json()).catch(() => null),
      fetch(FIREBASE + '/push.json').then(r => r.json()).catch(() => null)
    ]);
    const MONTH = 30 * 24 * 3600 * 1000;
    const phones = Object.keys(waiting || {}).filter(p => {
      const ts = Number(waiting[p]) || 0;
      if (!ts || Date.now() - ts > MONTH) return false;        // stale
      if (marks && marks[p] === false) return false;           // "לא רלוונטי"
      if (cls && cls[p] === 'skip') return false;              // friends/family
      return true;                                             // client or lead
    });
    log.count = phones.length;
    if (!phones.length) return;
    if (!push || !push.token) { log.err = 'no device token yet'; return; }
    if (!env.APNS_KEY || !env.APNS_KEY_ID || !env.APNS_TEAM_ID) { log.err = 'APNS secrets missing'; return; }

    const body = phones.length === 1
      ? 'לקוח אחד מחכה לתשובה בוואטסאפ'
      : phones.length + ' אנשים מחכים לתשובה בוואטסאפ';
    const r = await sendApns(env, '💬 מחכים לתשובה שלך', body);
    if (r && r.ok) log.sent = true;
    else log.err = 'apns ' + (r ? r.status + ' ' + (await r.text().catch(() => '')).slice(0, 200) : 'no token/secrets');
  } catch (e) {
    log.err = (e && e.message) || 'push error';
  } finally {
    // Always leave a trace — one record, overwritten each run, so a
    // silent failure is impossible to miss when debugging.
    try { await fetch(FIREBASE + '/pushlog.json', { method: 'PUT', body: JSON.stringify(log) }); } catch (_) {}
  }
}

// One APNs alert to Elior's registered iPhone. Returns the fetch
// Response, or null when the token / APNS secrets aren't set up yet.
async function sendApns(env, title, body) {
  if (!env.APNS_KEY || !env.APNS_KEY_ID || !env.APNS_TEAM_ID) return null;
  // every device's token (whatsapp/push_tokens/<device>) + the legacy single slot
  const push = await fetch(FIREBASE + '/push.json').then(r => r.json()).catch(() => null);
  const many = await fetch(FIREBASE + '/push_tokens.json').then(r => r.json()).catch(() => null);
  const targets = [];
  if (many && typeof many === 'object') Object.keys(many).forEach(k => { const t = many[k] && many[k].token; if (t && !targets.some(x => x.t === t)) targets.push({ t, dev: k }); });
  if (push && push.token && !targets.some(x => x.t === push.token)) targets.push({ t: push.token, dev: null });
  if (!targets.length) return null;
  const jwt = await apnsJwt(env);
  // Production first, then sandbox (dev builds / sandbox-scoped keys).
  let anyOk = false, last = { status: 0, txt: '' };
  for (const tg of targets) {
    let ok = false, dead = true;
    for (const host of ['api.push.apple.com', 'api.sandbox.push.apple.com']) {
      const r = await fetch('https://' + host + '/3/device/' + tg.t, {
        method: 'POST',
        headers: { 'authorization': 'bearer ' + jwt, 'apns-topic': 'com.ravidstudio.app', 'apns-push-type': 'alert', 'apns-priority': '10' },
        body: JSON.stringify({ aps: { alert: { title, body }, sound: 'default', 'thread-id': 'maestro' } })
      });
      const txt = await r.text().catch(() => '');
      await diag(env, 'apns', { host, dev: tg.dev, ok: r.ok, status: r.status, apple: txt.slice(0, 200) });
      last = { status: r.status, txt };
      if (r.ok) { ok = true; break; }
      if (!/BadDeviceToken|Unregistered|DeviceTokenNotForTopic/.test(txt)) dead = false;
    }
    if (ok) anyOk = true;
    else if (dead && tg.dev) await fetch(FIREBASE + '/push_tokens/' + tg.dev + '.json', { method: 'DELETE' }).catch(() => {});
  }
  return { ok: anyOk, status: anyOk ? 200 : last.status, text: () => Promise.resolve(anyOk ? 'sent' : last.txt) };
}

async function apnsJwt(env) {
  const b64u = (buf) => btoa(String.fromCharCode.apply(null, new Uint8Array(buf)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const enc = (obj) => b64u(new TextEncoder().encode(JSON.stringify(obj)));
  const pem = String(env.APNS_KEY).replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    'pkcs8', der.buffer, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']
  );
  const head = enc({ alg: 'ES256', kid: env.APNS_KEY_ID });
  const claims = enc({ iss: env.APNS_TEAM_ID, iat: Math.floor(Date.now() / 1000) });
  const sig = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(head + '.' + claims)
  );
  return head + '.' + claims + '.' + b64u(sig);
}

// Transcribe an incoming WhatsApp voice note with Gemini (needs the
// GEMINI_KEY secret; silently skipped without it).
// v702: media download for DualHook numbers — the lookaside URL belongs to DualHook's Meta app, so our old
// WHATSAPP_TOKEN can't fetch it. Try the DualHook key first, then the Meta token.
async function mediaFetch(mediaId, env) {
  const meta = await graphFetch(mediaId, env.WHATSAPP_TOKEN, env).then(r => r.json()).catch(() => null);
  if (!meta || !meta.url) return { meta, res: null };
  const keys = [env.DUALHOOK_KEY, env.WHATSAPP_TOKEN].map(k => String(k || '').trim()).filter(Boolean);
  for (const k of keys) { try { const r = await fetch(meta.url, { headers: { Authorization: 'Bearer ' + k } }); if (r.ok) return { meta, res: r }; } catch (_) {} }
  try { const r = await fetch(meta.url); if (r.ok) return { meta, res: r }; } catch (_) {}
  await diag(env, 'media-fetch-fail', { host: (() => { try { return new URL(meta.url).host; } catch (_) { return '?'; } })() });
  return { meta, res: null };
}
async function transcribe(mediaId, env) {
  if (!env || !(env.WHATSAPP_TOKEN || env.DUALHOOK_KEY) || (!env.AI && !env.GEMINI_KEY)) return '';
  try {
    const { meta, res: audRes } = await mediaFetch(mediaId, env);
    if (!meta || !audRes) return '';
    const buf = new Uint8Array(await audRes.arrayBuffer());
    if (!buf.length || buf.length > 6 * 1024 * 1024) return '';
    let bin = '';
    const CH = 0x8000;
    for (let i = 0; i < buf.length; i += CH) bin += String.fromCharCode.apply(null, buf.subarray(i, i + CH));
    const b64 = btoa(bin);
    // Whisper on Workers AI — free, no key to expire (Gemini died on
    // quota once already). Gemini stays as fallback when a key exists.
    if (env.AI) {
      try {
        // language pinned — auto-detect once heard Hebrew and wrote
        // back Russian. His studio speaks Hebrew.
        const w = await env.AI.run('@cf/openai/whisper-large-v3-turbo', {
          audio: b64,
          language: 'he',
          initial_prompt: 'שיחה בעברית על מוזיקה, אולפן הקלטות, פגישות ותשלומים.'
        });
        const tr = String((w && (w.text || (w.result && w.result.text))) || '').trim();
        if (tr) return tr.slice(0, 1500);
      } catch (e) {
        await diag(env, 'whisper-fail', { err: String(e && e.message).slice(0, 150) });
      }
    }
    if (!env.GEMINI_KEY) return '';
    const g = await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=' + env.GEMINI_KEY, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [
          { inline_data: { mime_type: meta.mime_type || 'audio/ogg', data: b64 } },
          { text: 'תמלל את ההקלטה במדויק, בשפה שבה דיברו. החזר את התמלול בלבד — בלי הקדמות ובלי הערות.' }
        ] }],
        generationConfig: { temperature: 0, maxOutputTokens: 2048 }
      })
    });
    const gj = await g.json().catch(() => ({}));
    const parts = gj && gj.candidates && gj.candidates[0] && gj.candidates[0].content && gj.candidates[0].content.parts;
    const tr = parts ? parts.map(p => p.text || '').join('').trim() : '';
    return tr.slice(0, 1500);
  } catch (_) { return ''; }
}

// ══════════ OWNER REMOTE CONTROL — Elior texts his own business
// number from his personal phone (env.OWNER_PHONE secret) and the
// business answers: expenses/income queued into the app, live money
// and schedule queries answered instantly. ══════════
const ROOT_DB = FIREBASE.replace(/\/whatsapp$/, '');
// Accept the owner number in ANY format he pasted it — 052…, 972…,
// +972…, with dashes — and normalize to WhatsApp's international form.
function numDigits(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('972')) return d;
  if (d.startsWith('0')) return '972' + d.slice(1);
  return d;
}
function ownerDigits(env) { return numDigits(env && env.OWNER_PHONE); }
// The worker's clock is UTC; every "today/tomorrow/what day is it"
// must be computed in HIS timezone — a 23:30 UTC answer that says
// Monday when it's already Tuesday in Tel Aviv reads as "הוא טועה".
function ilNow() { return new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Jerusalem' })); }
const IL_DAYS = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];
// A SECOND number Elior owns (cheap eSIM on the same iPhone, regular
// WhatsApp next to the Business app). Meta blocks number→itself, but
// business→personal is a normal customer chat — so with this set, the
// business number becomes an assistant that ACTUALLY ANSWERS him,
// no Meta onboarding and no assistant app needed.
function personalDigits(env) { return numDigits(env && env.OWNER_PERSONAL); }
async function handleOwnerCmd(raw, env, replyTo, freeMode, replyOverride) {
  // freeMode: a DEDICATED assistant chat — every message is for the
  // bot. false = the self-chat, which doubles as his notepad.
  // replyOverride: a channel that CAN answer directly (Telegram) —
  // replaces the WhatsApp/APNs/cmdreply fanout entirely.
  const t = String(raw || '').trim();
  const owner = String(replyTo || '').replace(/\D/g, '') || ownerDigits(env);
  // Meta hard-blocks number→itself (#100), so replies go out from the
  // ASSISTANT number (Meta's free test number, its own secrets) when
  // configured — a real WhatsApp chat named "העוזר". Falls back to the
  // business number for the day a second personal number exists.
  const viaAssistant = !!(env.ASSISTANT_PHONE_ID && env.ASSISTANT_TOKEN);
  const fromId = viaAssistant ? env.ASSISTANT_PHONE_ID : PHONE_ID;
  const fromTok = viaAssistant ? env.ASSISTANT_TOKEN : env.WHATSAPP_TOKEN;
  // Answers fan out through EVERY channel we have — whichever is
  // alive delivers:
  //   1. WhatsApp (assistant number once Meta unblocks; self-send is
  //      Meta-blocked so the main number only works to a 2nd phone)
  //   2. APNs push to his iPhone (lights up the moment the Apple
  //      checklist is done — no Meta involved)
  //   3. /whatsapp/cmdreply → the app toasts it on next open (always)
  const reply = replyOverride || (async (msg) => {
    const body = String(msg).slice(0, 3500);
    try {
      const r = await graphFetch(fromId + '/messages', fromTok, env, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', to: owner || ownerDigits(env), type: 'text', text: { body } })
      });
      const j = await r.json().catch(() => ({}));
      await diag(env, 'cmd-reply', { via: viaAssistant ? 'assistant' : 'main', ok: r.ok, status: r.status, err: j.error && j.error.message });
    } catch (e) {
      await diag(env, 'cmd-reply', { err: String(e && e.message) });
    }
    try { await sendApns(env, '🤖 העוזר של האולפן', body); } catch (_) {}
    try { await fetch(FIREBASE + '/cmdreply.json', { method: 'POST', body: JSON.stringify({ msg: body, ts: Date.now() }) }); } catch (_) {}
  });
  const getData = (p) => fetch(ROOT_DB + '/studio_data/' + p + '.json').then(r => r.json()).catch(() => null);
  const ils = (n) => (Math.round(Number(n) || 0)).toLocaleString('en-US') + ' ₪';
  try {
    let m;
    // ── ACTION COMMANDS — the assistant changes things in the app ──
    // טופל מוקי / סגור מוקי
    if ((m = t.match(/^(?:טופל|סגור)\s+(.+)$/))) {
      await fetch(FIREBASE + '/cmdqueue.json', { method: 'POST', body: JSON.stringify({ type: 'done', name: m[1].trim(), ts: Date.now() }) });
      await reply('✓ מסמן טופל את ' + m[1].trim());
      return;
    }
    // נודניק מוקי / נודניק מוקי הערב / נודניק מוקי מחר / נודניק מוקי שעה
    if ((m = t.match(/^נודניק\s+(.+?)(?:\s+(שעה|3 שעות|הערב|מחר))?$/))) {
      const when = m[2] || '3 שעות';
      await fetch(FIREBASE + '/cmdqueue.json', { method: 'POST', body: JSON.stringify({ type: 'snooze', name: m[1].trim(), when, ts: Date.now() }) });
      await reply('😴 ' + m[1].trim() + ' בנודניק (' + when + ') — יחזור עם התראה.');
      return;
    }
    // קבע מחר 16:00 פגישה עם מוקי / קבע 14.7 ב-10 מיקס לגל /
    // תוסיף ליומן היום בשעה 18:00 דרי רביד — deterministic, zero AI.
    // תוסיף/הוסף fire only with a calendar word or a time signal, so
    // notepad lines like "תוסיף חלב לרשימה" never become events.
    const evm = t.match(/^(?:קבע|תקבע|לקבוע|תוסיף|הוסף|להוסיף)(?:\s+לי)?(?:\s+(?:ליומן|ביומן|ללוז|בלוז))?(?:\s+לי)?\s+(.+)$/);
    if (evm && (/^(?:קבע|תקבע|לקבוע)/.test(t) || /ליומן|ביומן|ללוז|בלוז/.test(t) || /\d{1,2}:\d{2}|בשעה|לשעה/.test(t))) {
      const rest = evm[1];
      const now = ilNow();
      let d = new Date(now);
      if (/מחרתיים/.test(rest)) d.setDate(d.getDate() + 2);
      else if (/מחר/.test(rest)) d.setDate(d.getDate() + 1);
      const dm = rest.match(/(\d{1,2})[./](\d{1,2})/);
      if (dm) d = new Date(now.getFullYear(), +dm[2] - 1, +dm[1]);
      const tm = rest.match(/(\d{1,2}):(\d{2})/) || rest.match(/(?:בשעה|לשעה|ב-?)\s*(\d{1,2})(?![:.\d])/);
      // "6 וחצי" → :30, "ורבע" → :15; "8 בערב" → 20:00, "11 בלילה" → 23:00
      let hhNum = tm ? +tm[1] : 12;
      if (/בערב|אחר\s?הצהריים|אחה["״']?צ/.test(rest) && hhNum < 12) hhNum += 12;
      else if (/בלילה/.test(rest) && hhNum >= 7 && hhNum < 12) hhNum += 12;
      const hh = String(hhNum).padStart(2, '0');
      const mm2 = (tm && tm[2]) ? tm[2] : (/וחצי/.test(rest) ? '30' : (/ורבע/.test(rest) ? '15' : '00'));
      const title = rest
        .replace(/מחרתיים|מחר|היום|הערב/g, '')
        .replace(/ליומן|ביומן|ללוז|בלוז/g, '')
        .replace(/בבוקר|בערב|בצהריים|אחר\s?הצהריים|אחה["״']?צ|בלילה/g, '')
        .replace(/וחצי|ורבע/g, '')
        .replace(/(\d{1,2})[./](\d{1,2})/, '')
        .replace(/(\d{1,2}):(\d{2})/, '')
        .replace(/(?:בשעה|לשעה|ב-?)\s*\d{1,2}(?![:.\d])/, '')
        .replace(/בשעה|לשעה/g, '')
        // "ב22:00" leaves an orphan "ב" after the HH:MM strip — drop
        // a standalone ב token (never a word that starts with ב)
        .replace(/(^|\s)ב-?(?=\s|$)/g, ' ')
        .replace(/^\s*לי(?![א-ת])\s*/, '')
        .replace(/\s+/g, ' ').trim()
        // he often wraps the title in quotes — the quotes aren't the name
        .replace(/^["'״׳]+|["'״׳]+$/g, '').trim() || 'פגישה';
      const dateKey = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
      await addEventDirect(env, dateKey, hh + ':' + mm2, title);
      await reply('סגור אחי 📅 קבעתי: ' + title + ' — ' + String(d.getDate()) + '.' + (d.getMonth() + 1) + ' בשעה ' + hh + ':' + mm2 + '. כבר יושב לך בלוז.');
      return;
    }
    // משימה לסדר את האולפן / תזכורת להוציא חשבונית
    if ((m = t.match(/^(?:משימה|תזכורת)\s+(.+)$/))) {
      await fetch(FIREBASE + '/cmdqueue.json', { method: 'POST', body: JSON.stringify({ type: 'task', text: m[1].trim(), ts: Date.now() }) });
      await reply('✓ נוספה משימה: ' + m[1].trim());
      return;
    }
    // הוצאה 200 דלק
    if ((m = t.match(/^הוצאה\s+(\d+(?:\.\d+)?)\s*(.*)$/))) {
      await fetch(FIREBASE + '/cmdqueue.json', { method: 'POST', body: JSON.stringify({ type: 'expense', amount: +m[1], desc: (m[2] || '').trim(), ts: Date.now() }) });
      await reply('✓ נרשמה הוצאה: ' + ils(m[1]) + (m[2] ? ' — ' + m[2].trim() : ''));
      return;
    }
    // הכנסה 500 מוקי
    if ((m = t.match(/^הכנסה\s+(\d+(?:\.\d+)?)\s*(.*)$/))) {
      await fetch(FIREBASE + '/cmdqueue.json', { method: 'POST', body: JSON.stringify({ type: 'income', amount: +m[1], desc: (m[2] || '').trim(), ts: Date.now() }) });
      await reply('✓ נרשמה הכנסה פתוחה: ' + ils(m[1]) + (m[2] ? ' — ' + m[2].trim() : ''));
      return;
    }
    // כמה נכנס / כמה כסף נכנס לי החודש / מצב / מי לא שילם —
    // deterministic money answers, straight from the data, zero AI.
    // (NOTE: never use \b next to Hebrew — JS word boundaries only
    // know ASCII, so \b after א-ת never matches)
    if (/כמה\s+(?:כסף\s+)?(?:נכנס|עשיתי|הרווחתי)/.test(t)
        || /כמה\s+(?:אני\s+)?(?:כסף\s+)?(?:צריך|אמור|הולך)\s+(?:עוד\s+)?(?:לה?י?כנס|להכניס)/.test(t)
        || /כמה\s+(?:עוד\s+)?(?:יכנס|ייכנס|צריך\s+להכנס)/.test(t)
        || /^מצב(?![א-ת])/.test(t)
        || /מי\s+(?:עוד\s+)?לא\s+שילם/.test(t)) {
      const inc = (await getData('income')) || [];
      const now = ilNow();
      const mk = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0');
      const arr = Array.isArray(inc) ? inc : Object.values(inc);
      const paid = arr.filter(i => i && (i.status || 'pending') === 'paid' && String(i.date || '').slice(0, 7) === mk).reduce((s, i) => s + (Number(i.amount) || 0), 0);
      // Open-for-collection = THIS month only. Plan installments dated
      // other months aren't money he's chasing right now.
      const openArr = arr.filter(i => i && (i.status || 'pending') !== 'paid' && String(i.date || '').slice(0, 7) === mk);
      const open = openArr.reduce((s, i) => s + (Number(i.amount) || 0), 0);
      const openLines = openArr
        .sort((a, b) => (Number(b.amount) || 0) - (Number(a.amount) || 0)).slice(0, 8)
        .map(i => '· ' + ((i.client || i.desc || 'ללא שם')) + ' — ' + ils(i.amount)).join('\n');
      await reply('💰 מצב העסק:\nנכנס החודש: ' + ils(paid)
        + '\nפתוח לגבייה החודש: ' + ils(open) + (openArr.length ? ' (' + openArr.length + ' תשלומים):\n' + openLines : ''));
      return;
    }
    // לוז / לוז מחר / מה הלוז שלי מחר / מה יש לי היום — deterministic
    // schedule answers straight from the data: always Israel-time,
    // always sorted, never invented. Free-form schedule questions used
    // to fall to the AI and came back messy/wrong.
    if (/^לוז(?![א-ת])/.test(t)
        || (/לוז|ביומן|יומן/.test(t) && /^(?:מה|תן|שלח|הצג|תראה|איזה|מתי)/.test(t))
        || /מה\s+יש\s+לי\s+(?:היום|מחר|מחרתיים|השבוע)/.test(t)
        || /^(?:של\s+)?(?:כל\s+)?השבוע\s*\??$/.test(t)) {
      const sched = (await getData('schedule')) || [];
      const arr = Array.isArray(sched) ? sched : Object.values(sched);
      // junk guard: events with neither time nor title render as "— "
      const real = arr.filter(s => s && s.date && ((s.title && String(s.title).trim()) || s.time));
      const dkey2 = (x) => x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0');
      const lines = (items) => items.sort((a, b) => String(a.time).localeCompare(String(b.time)))
        .map(s => '· ' + (s.time || '--:--') + ' — ' + (String(s.title || '').trim() || 'ללא שם')).join('\n');
      const d = ilNow();
      // "מה הלוז השבוע" / "של כל השבוע" → 7 days grouped by day
      if (/שבוע/.test(t)) {
        const days = [];
        for (let i = 0; i < 7; i++) {
          const dd = new Date(d); dd.setDate(dd.getDate() + i);
          const items = real.filter(s => s.date === dkey2(dd));
          if (items.length) days.push('יום ' + IL_DAYS[dd.getDay()] + ' ' + dd.getDate() + '.' + (dd.getMonth() + 1) + ':\n' + lines(items));
        }
        await reply(days.length
          ? '📅 הלוז של השבוע:\n\n' + days.join('\n\n')
          : '📅 השבוע פנוי לגמרי 🎉');
        return;
      }
      let label = 'היום';
      if (/מחרתיים/.test(t)) { d.setDate(d.getDate() + 2); label = 'מחרתיים'; }
      else if (/מחר/.test(t)) { d.setDate(d.getDate() + 1); label = 'מחר'; }
      const items = real.filter(s => s.date === dkey2(d));
      const head = '📅 הלוז של ' + label + ' (יום ' + IL_DAYS[d.getDay()] + ' ' + d.getDate() + '.' + (d.getMonth() + 1) + ')';
      await reply(items.length ? head + ':\n' + lines(items) : head + ': פנוי — אין אירועים בלוז 🎉');
      return;
    }
    // מי מחכה
    if (/מי מחכה|ממתינים/.test(t)) {
      const [waiting, cls, marks, names] = await Promise.all([
        fetch(FIREBASE + '/waiting.json').then(r => r.json()).catch(() => null),
        fetch(FIREBASE + '/cls.json').then(r => r.json()).catch(() => null),
        fetch(FIREBASE + '/clients.json').then(r => r.json()).catch(() => null),
        fetch(FIREBASE + '/names.json').then(r => r.json()).catch(() => null)
      ]);
      const phones = Object.keys(waiting || {}).filter(p => {
        if (marks && marks[p] === false) return false;
        if (cls && cls[p] === 'skip') return false;
        return true;
      });
      await reply(phones.length
        ? '💬 ' + phones.length + ' מחכים לתשובה:\n' + phones.slice(0, 10).map(p => '· ' + ((names && names[p]) || p)).join('\n')
        : '🎉 אף אחד לא מחכה לתשובה.');
      return;
    }
    // No exact pattern matched → the AI brain reads his intent in
    // free Hebrew. The self-chat doubles as his personal notepad, so
    // there the AI only engages when clearly addressed (a question
    // mark, or starting with עוזר/a question word); on the dedicated
    // assistant number EVERYTHING goes to the AI.
    // Anything with a time/date signal, a question mark, or a request
    // verb goes to the AI. The AI itself is told to stay SILENT on
    // pure personal notes (action:"note"), so over-triggering is safe.
    const timeSignal = /(\d{1,2}:\d{2})|בשעה|לשעה|שעה\s*\d|מחר|מחרתיים|הערב|היום/.test(t);
    const addressed = freeMode === true
      || /\?\s*$/.test(t)
      || timeSignal
      || /^(עוזר|מה|כמה|מתי|מי|איך|תרשום|תוסיף|תקבע|תזכיר|רשום|קבע|הוסף|שים|תשים|להוסיף|לקבוע|לרשום|תעשה|צור|תיצור|תבטל)(?![א-ת])/.test(t);
    if (addressed && (env.AI || env.GEMINI_KEY)) {
      const done = await aiCommand(t, env, reply);
      if (done) return;
      // AI failed on a message that was CLEARLY for the assistant —
      // say so out loud instead of leaving him talking to a wall.
      const strong = freeMode === true || /\?\s*$/.test(t)
        || /^(עוזר|תרשום|תוסיף|תקבע|תזכיר|רשום|קבע|הוסף|שים|תשים|להוסיף|לקבוע|לרשום|תעשה|צור|תיצור|תבטל)(?![א-ת])/.test(t);
      if (strong) { await reply('🤖 משהו נתקע לי רגע בעיבוד — שלח שוב או נסח קצת אחרת.'); return; }
    }
    if (!addressed) { await diag(env, 'skipped', { t: t.slice(0, 40) }); return; }
    if (/^(עזרה|עוזר|פקודות|מה קורה|מה המצב|היי)(?![א-ת])/.test(t)) {
      await reply('היי אליאור 👋 אני העוזר של האולפן. דבר אליי חופשי ("תרשום 200 על דלק", "מה המצב החודש?") או בקיצורים:\n'
        + '💰 הוצאה 200 דלק · הכנסה 500 מוקי · כמה נכנס\n'
        + '📅 לוז / לוז מחר · קבע מחר 16:00 פגישה עם מוקי\n'
        + '💬 מי מחכה · טופל מוקי · נודניק מוקי הערב\n'
        + '📝 משימה להוציא חשבונית לגל');
    }
  } catch (_) {
    try { await reply('⚠️ משהו השתבש בפקודה — נסה שוב.'); } catch (__) {}
  }
}

// ══════════ THE AI BRAIN — free-Hebrew understanding ══════════
// When no exact pattern matches, Gemini reads the message WITH the
// live business snapshot and returns strict JSON: an action to
// execute and/or a Hebrew reply. Costs ~nothing at his volume.
async function aiCommand(t, env, reply) {
  try {
    const now = ilNow();
    const dow = IL_DAYS[now.getDay()];
    const dkey = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    // live snapshot
    // The assistant sees EVERY dataset the app holds — any question
    // the app can answer, he can answer.
    const gd = (k) => fetch(ROOT_DB + '/studio_data/' + k + '.json').then(r => r.json()).catch(() => null);
    const [incRaw, schRaw, expRaw, taskRaw, cliRaw, planRaw, waiting, names] = await Promise.all([
      gd('income'), gd('schedule'), gd('expenses'), gd('daily_tasks'), gd('clients'), gd('plans'),
      fetch(FIREBASE + '/waiting.json').then(r => r.json()).catch(() => null),
      fetch(FIREBASE + '/names.json').then(r => r.json()).catch(() => null)
    ]);
    const asArr = (v) => Array.isArray(v) ? v : Object.values(v || {});
    const inc = asArr(incRaw);
    const sch = asArr(schRaw);
    const exp = asArr(expRaw);
    const tasks = asArr(taskRaw);
    const clients = asArr(cliRaw);
    const plans = asArr(planRaw);
    const mk = dkey(now).slice(0, 7);
    const paid = inc.filter(i => i && (i.status || 'pending') === 'paid' && String(i.date || '').slice(0, 7) === mk).reduce((s, i) => s + (Number(i.amount) || 0), 0);
    // THIS month's open payments only — same rule as the deterministic
    // answer, per Elior: other months' installments don't count.
    const open = inc.filter(i => i && (i.status || 'pending') !== 'paid' && String(i.date || '').slice(0, 7) === mk);
    const openSum = open.reduce((s, i) => s + (Number(i.amount) || 0), 0);
    const tomorrow = new Date(now.getTime() + 864e5);
    const schReal = sch.filter(s => s && s.date && ((s.title && String(s.title).trim()) || s.time));
    const dayList = (key) => schReal.filter(s => s.date === key)
      .sort((a, b) => String(a.time).localeCompare(String(b.time)))
      .map(s => '· ' + s.time + ' — ' + s.title).join('\n') || 'ריק';
    const next7 = sch.filter(s => s && s.date > dkey(tomorrow) && s.date <= dkey(new Date(now.getTime() + 7 * 864e5)))
      .sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time)).slice(0, 15)
      .map(s => s.date + ' ' + s.time + ' ' + s.title).join(' | ');
    const waitNames = Object.keys(waiting || {}).map(p => (names && names[p]) || p).slice(0, 8).join(', ');
    const hhmm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
    // expenses this month
    const expMonth = exp.filter(e => e && String(e.date || '').slice(0, 7) === mk);
    const expSum = expMonth.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const expLast = expMonth.slice(-6).map(e => (e.desc || e.cat || '') + ' ' + Math.round(Number(e.amount) || 0) + '₪').join(', ');
    // open tasks
    const openTasks = tasks.filter(x => x && !x.done).slice(-10).map(x => x.text).filter(Boolean);
    // active payment plans: paid-of-total per client
    const planLines = plans.map(p => {
      if (!p) return null;
      const pays = Array.isArray(p.payments) ? p.payments : [];
      if (!pays.length) return null;
      const tot = pays.reduce((s, x) => s + (Number(x.amount) || 0), 0);
      const pd = pays.filter(x => x && x.paid).reduce((s, x) => s + (Number(x.amount) || 0), 0);
      if (pd >= tot) return null;   // finished plan — noise
      return (p.client || p.name || 'ללא שם') + ': שולם ' + Math.round(pd) + '₪ מתוך ' + Math.round(tot) + '₪';
    }).filter(Boolean).slice(0, 8).join(' | ');
    const cliNames = clients.map(c => c && c.name).filter(Boolean).slice(-15).join(', ');
    // humanized dates — the model regurgitates whatever format it's
    // fed, and 2026-07-16 in a WhatsApp reply reads like a robot
    const humanDate = (iso) => {
      const p = String(iso).split('-');
      const dd = new Date(+p[0], +p[1] - 1, +p[2]);
      return 'יום ' + IL_DAYS[dd.getDay()] + ' ' + dd.getDate() + '.' + (dd.getMonth() + 1);
    };
    const next14 = schReal.filter(s => s.date > dkey(tomorrow) && s.date <= dkey(new Date(now.getTime() + 14 * 864e5)))
      .sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time)).slice(0, 20)
      .map(s => humanDate(s.date) + ' ' + s.time + ' ' + s.title).join(' | ');
    const sys = 'אתה העוזר האישי של אליאור רביד, מפיק מוזיקלי (אולפן רביד). אתה מחובר לאפליקציית ניהול האולפן שלו ורואה את כל הנתונים שלה.\n'
      + 'עכשיו בישראל: יום ' + dow + ' ' + dkey(now) + ', השעה ' + hhmm + '. מחר = יום ' + IL_DAYS[tomorrow.getDay()] + ' ' + dkey(tomorrow) + '.\n'
      + 'נתוני אמת מהאפליקציה (אל תמציא שום דבר מעבר להם):\n'
      + '— כספים: נכנס החודש ' + Math.round(paid) + '₪. פתוחים לגבייה החודש: ' + open.length + ' תשלומים בסך ' + Math.round(openSum) + '₪'
      + (open.length ? ' (' + open.slice(0, 6).map(i => (i.client || i.desc || '') + ' ' + Math.round(Number(i.amount) || 0) + '₪').join(', ') + ')' : '') + '\n'
      + '— הוצאות החודש: ' + Math.round(expSum) + '₪ ב-' + expMonth.length + ' הוצאות' + (expLast ? ' (אחרונות: ' + expLast + ')' : '') + '\n'
      + '— תוכניות תשלום פעילות: ' + (planLines || 'אין') + '\n'
      + '— הלוז של היום (' + dkey(now) + '):\n' + dayList(dkey(now)) + '\n'
      + '— הלוז של מחר (' + dkey(tomorrow) + '):\n' + dayList(dkey(tomorrow)) + '\n'
      + '— שבועיים קדימה: ' + (next14 || 'ריק') + '\n'
      + '— משימות פתוחות: ' + (openTasks.length ? openTasks.join(' | ') : 'אין') + '\n'
      + '— לקוחות (' + clients.length + '): ' + (cliNames || '—') + '\n'
      + '— מחכים לתשובה בוואטסאפ: ' + (waitNames || 'אף אחד') + '\n'
      + 'קרא את ההודעה של אליאור והחזר JSON בלבד (בלי טקסט מסביב, בלי ```):\n'
      + '{"action":"expense|income|event|task|done|snooze|answer","amount":מספר,"desc":"","date":"YYYY-MM-DD","time":"HH:MM","title":"","name":"","when":"שעה|הערב|מחר","reply":"תשובה בעברית"}\n'
      + 'השתמש ב-action מתאים רק אם הוא ביקש פעולה; לשאלות מידע החזר action="answer" עם reply מהנתונים בלבד. '
      + 'כללי reply: קצר וחברי, בשורות מסודרות; כל אירוע בשורה נפרדת בפורמט "· HH:MM — שם" ממוין לפי שעה; תאריכים תמיד "יום שלישי 14.7" ולעולם לא YYYY-MM-DD; סכומים במספרים מדויקים מהנתונים; אם אין נתון — כתוב שאין, אל תנחש ואל תמציא. '
      + 'שים לב להבדל: "כמה נכנס" = מה ששולם; "כמה עוד אמור להיכנס / כמה צריך להכניס" = הפתוחים לגבייה. '
      + 'אם זה סתם פתק אישי שלא מבקש ממך כלום (רשימת קניות, מחשבה) — החזר action="note" בלי reply. שדות לא רלוונטיים השמט.';
    // Two independent brains, either one is enough:
    //   1. Workers AI — lives INSIDE Cloudflare, free allocation, no
    //      API key to expire (his Gemini key came back "limit: 0").
    //   2. Gemini — tried when a key exists; each model has its own
    //      free-tier quota pool, so 429 on one may spare the next.
    let raw = '';
    if (env.AI) {
      try {
        const a = await env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
          messages: [
            { role: 'system', content: sys },
            { role: 'user', content: 'ההודעה: "' + t + '"' }
          ],
          max_tokens: 600,
          temperature: 0.15
        });
        // Workers AI sometimes hands back the model's JSON already
        // parsed (an object) instead of text — stringify it back so
        // the shared JSON-extract below handles both shapes.
        let out0 = a && (a.response !== undefined ? a.response : a.result);
        raw = (out0 && typeof out0 === 'object') ? JSON.stringify(out0) : String(out0 || '').trim();
        await diag(env, 'ai-cf', { len: raw.length, shape: typeof out0 });
      } catch (e) {
        await diag(env, 'ai-fail', { model: 'workers-ai', err: String(e && e.message).slice(0, 200) });
      }
    }
    if (!raw && env.GEMINI_KEY) {
      const models = ['gemini-2.5-flash', 'gemini-flash-latest'];
      for (const model of models) {
        const g = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent?key=' + env.GEMINI_KEY, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: sys + '\n\nההודעה: "' + t + '"' }] }],
            generationConfig: { temperature: 0.2, maxOutputTokens: 500 }
          })
        });
        const gj = await g.json().catch(() => ({}));
        if (g.ok) {
          const parts = gj && gj.candidates && gj.candidates[0] && gj.candidates[0].content && gj.candidates[0].content.parts;
          raw = parts ? parts.map(p => p.text || '').join('').trim() : '';
          break;
        }
        // Never fail SILENTLY again — trace it and tell him.
        await diag(env, 'ai-fail', { model, status: g.status, err: gj && gj.error && gj.error.message });
        if (![429, 404, 503].includes(g.status)) break;   // key/req broken — retrying models won't help
      }
    }
    if (!raw) return false;
    raw = raw.replace(/^```json?\s*/i, '').replace(/```\s*$/, '').trim();
    let out = null;
    try { out = JSON.parse(raw); } catch (_) {
      const mjs = raw.match(/\{[\s\S]*\}/);
      if (mjs) { try { out = JSON.parse(mjs[0]); } catch (__) {} }
    }
    if (!out) { await diag(env, 'ai-fail', { parse: raw.slice(0, 200) }); return false; }
    await diag(env, 'ai-ok', { action: out.action, date: out.date, time: out.time });
    if (out.action === 'note') return true;   // his notepad — stay silent
    // execute the action through the same queue the exact commands use
    const post = (obj) => fetch(FIREBASE + '/cmdqueue.json', { method: 'POST', body: JSON.stringify(Object.assign({ ts: Date.now() }, obj)) });
    if (out.action === 'expense' && out.amount) await post({ type: 'expense', amount: +out.amount, desc: out.desc || '' });
    else if (out.action === 'income' && out.amount) await post({ type: 'income', amount: +out.amount, desc: out.desc || out.name || '' });
    else if (out.action === 'event' && out.date) await addEventDirect(env, out.date, out.time || '12:00', out.title || 'פגישה');
    else if (out.action === 'task' && (out.desc || out.title)) await post({ type: 'task', text: out.desc || out.title });
    else if (out.action === 'done' && out.name) await post({ type: 'done', name: out.name });
    else if (out.action === 'snooze' && out.name) await post({ type: 'snooze', name: out.name, when: out.when || '3 שעות' });
    await reply(out.reply || '✓ בוצע');
    return true;
  } catch (_) { return false; }
}

// ── Google Calendar mirroring from the worker ──
async function gcalCryptKey(env) {
  const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('gcal|' + sendSecret(env)));
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}
async function gcalWorkerToken(env) {
  try {
    const rec = await fetch(FIREBASE + '/gcaltok.json').then(r => r.json());
    if (!rec || !rec.ct || !rec.iv || (Number(rec.exp) || 0) < Date.now() + 60e3) return null;
    const key = await gcalCryptKey(env);
    const un64 = (s) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: un64(rec.iv) }, key, un64(rec.ct));
    return new TextDecoder().decode(pt);
  } catch (_) { return null; }
}
// Insert straight into his primary Google Calendar. Returns the new
// event id, or null (token missing/expired → the app's on-open
// EventKit mirror still covers it, as before).
async function gcalWorkerInsert(env, dateKey, time, title) {
  const tok = await gcalWorkerToken(env);
  if (!tok) { await diag(env, 'gcal-mirror', { ok: false, why: 'no fresh token' }); return null; }
  try {
    const p = dateKey.split('-').map(Number);
    const tp = String(time).split(':').map(Number);
    const start = new Date(p[0], p[1] - 1, p[2], tp[0] || 12, tp[1] || 0);
    const end = new Date(start.getTime() + 3600e3);
    const fmt = (x) => x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0')
      + 'T' + String(x.getHours()).padStart(2, '0') + ':' + String(x.getMinutes()).padStart(2, '0') + ':00';
    const r = await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + tok, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        summary: title,
        start: { dateTime: fmt(start), timeZone: 'Asia/Jerusalem' },
        end: { dateTime: fmt(end), timeZone: 'Asia/Jerusalem' },
        description: 'נקבע מרחוק דרך העוזר של האולפן 🤖'
      })
    });
    const j = await r.json().catch(() => ({}));
    await diag(env, 'gcal-mirror', { ok: r.ok, status: r.status, id: j.id });
    return r.ok ? (j.id || null) : null;
  } catch (e) {
    await diag(env, 'gcal-mirror', { ok: false, err: String(e && e.message).slice(0, 120) });
    return null;
  }
}

// Add a schedule event DIRECTLY into the app's cloud data — so 'קבע'
// exists the moment the command lands, even with the app closed. The
// cmdqueue entry (same id → app upserts, no duplicate) only handles
// what the cloud can't: mirroring to the iOS/Google calendar.
async function addEventDirect(env, dateKey, time, title) {
  const id = 'ev' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  // Mirror into Google Calendar RIGHT NOW (app's published token) —
  // the event carries gcalEventId so the app never double-creates it.
  let gcalEventId = null;
  try { gcalEventId = await gcalWorkerInsert(env, dateKey, time, title); } catch (_) {}
  try {
    const arr = await fetch(ROOT_DB + '/studio_data/schedule.json').then(r => r.json()).catch(() => null);
    const list = Array.isArray(arr) ? arr.slice() : (arr ? Object.values(arr) : []);
    const item = { id, date: dateKey, time, title, notes: 'נקבע מרחוק דרך וואטסאפ', createdAt: new Date().toISOString() };
    if (gcalEventId) item.gcalEventId = gcalEventId;
    list.push(item);
    await fetch(ROOT_DB + '/studio_data/schedule.json', { method: 'PUT', body: JSON.stringify(list) });
    await fetch(ROOT_DB + '/studio_meta/schedule.json', { method: 'PUT', body: JSON.stringify(Date.now()) });
  } catch (_) {}
  try {
    const q = { type: 'event', id, date: dateKey, time, title, ts: Date.now() };
    if (gcalEventId) q.gcalEventId = gcalEventId;
    await fetch(FIREBASE + '/cmdqueue.json', { method: 'POST', body: JSON.stringify(q) });
  } catch (_) {}
  return id;
}

// Compact diagnostic trace — answers "what shape does a self-chat
// message actually arrive in?" without dumping full payloads.
async function diag(env, tag, data) {
  try {
    await fetch(FIREBASE + '/diag.json', {
      method: 'POST',
      body: JSON.stringify({ ts: Date.now(), tag, data: JSON.stringify(data).slice(0, 900) })
    });
  } catch (_) {}
}
async function processWebhook(body, env) {
    let stored = 0;
    const names = {};   // phone → name, PATCHed once at the end
    const nowWaiting = {};   // phone → ts — set when a customer writes
    const answered = {};     // phone → true — cleared when Elior replies
    // DIAG: one-line shape summary per webhook
    try {
      for (const e0 of (body && body.entry) || []) for (const ch of e0.changes || []) {
        const v0 = ch.value || {};
        await diag(env, 'shape', {
          field: ch.field,
          meta: v0.metadata && v0.metadata.display_phone_number,
          msgs: (v0.messages || []).map(m => ({ from: m.from, type: m.type, txt: (m.text && m.text.body || '').slice(0, 30) })),
          echoes: (v0.message_echoes || v0.smb_message_echoes || []).map(m => ({ to: m.to || m.recipient_id, from: m.from, type: m.type, txt: (m.text && m.text.body || '').slice(0, 30) })),
          statuses: (v0.statuses || []).length,
          otherKeys: Object.keys(v0).filter(k => !['metadata','contacts','messages','message_echoes','smb_message_echoes','statuses','messaging_product'].includes(k))
        });
      }
    } catch (_) {}
    try {
      for (const entry of (body && body.entry) || []) {
        // v673: the business account id rides on every webhook — keep it for templates
        try { if (entry && entry.id && /^\d{6,}$/.test(String(entry.id)) && (entry.changes || []).some(c => String((c.value && c.value.metadata && c.value.metadata.phone_number_id) || '') === PHONE_ID)) await fetch(FIREBASE + '/config/waba.json', { method: 'PUT', body: JSON.stringify(String(entry.id)) }); } catch (_) {}
        for (const change of entry.changes || []) {
          const v = change.value || {};
          // ── ASSISTANT NUMBER: its own app posts to this same worker.
          // Anything Elior writes to the assistant chat is a command;
          // anyone else gets a polite brush-off. Never mixes with the
          // business inbox. ──
          const metaId = String((v.metadata && v.metadata.phone_number_id) || '');
          if (env.ASSISTANT_PHONE_ID && metaId === String(env.ASSISTANT_PHONE_ID)) {
            for (const m of v.messages || []) {
              const fromPh = String(m.from || '').replace(/\D/g, '');
              stored++;
              if (fromPh === ownerDigits(env)) {
                await handleOwnerCmd((m.text && m.text.body) || '', env, fromPh, true);
              }
            }
            stored++;   // statuses etc. on the assistant line are noise
            continue;
          }
          // Contact-directory sync (coexistence app-state/history):
          // these carry HIS address-book names — keep them all.
          if (Array.isArray(v.contacts)) {
            for (const c of v.contacts) {
              const ph = String(c.phone_number || c.wa_id || '').replace(/\D/g, '');
              const nm = c.full_name || (c.profile && c.profile.name) || c.first_name || '';
              if (ph && nm) { names[ph] = nm; stored++; }
            }
          }
          // Incoming customer messages
          for (const m of v.messages || []) {
            // Emoji reactions aren't a message that needs answering —
            // recording them would mark the chat as waiting falsely.
            if (m.type === 'reaction') { stored++; continue; }
            const ph = String(m.from || '').replace(/\D/g, '');
            // Edited messages arrive as a NEW webhook that references the
            // original — treat the edited body as the message text.
            let text = (m.text && m.text.body)
              || (m.edited && m.edited.text && m.edited.text.body)
              || (m.text_edited && m.text_edited.body)
              || '';
            let mediaId = '';
            if (!text) {
              const t = m.type;
              if (t === 'text')           text = '✏️ ' + ((m.text && m.text.body) || '(עריכה)');
              else if (t === 'sticker')   text = '🧩 סטיקר';
              else if (t === 'image') {
                mediaId = (m.image && m.image.id) || '';
                text = '📷 תמונה' + (m.image && m.image.caption ? ' — ' + m.image.caption : '');
              }
              else if (t === 'video') {
                mediaId = (m.video && m.video.id) || '';
                text = '🎬 סרטון' + (m.video && m.video.caption ? ' — ' + m.video.caption : '');
              }
              else if (t === 'audio') {
                // Voice note → keep the media id so the app can PLAY it
                // (streamed through /media), plus automatic transcription.
                mediaId = (m.audio && m.audio.id) || '';
                const tr = mediaId ? await transcribe(mediaId, env) : '';
                text = tr ? ('🎤 תמלול: ' + tr) : '🎤 הודעה קולית';
              }
              else if (t === 'document')  text = '📄 קובץ' + (m.document && m.document.filename ? ' — ' + m.document.filename : '');
              else if (t === 'location')  text = '📍 מיקום';
              else if (t === 'contacts')  text = '👤 איש קשר';
              // Button / interactive replies carry their label elsewhere.
              else if (t === 'button')    text = (m.button && m.button.text) || '🔘 כפתור';
              else if (t === 'interactive') text = (m.interactive && ((m.interactive.button_reply && m.interactive.button_reply.title) || (m.interactive.list_reply && m.interactive.list_reply.title))) || '🔘 בחירה';
              else {
                // Truly unknown — label with the type so it's not a
                // mystery, and capture the raw shape once for diagnosis.
                text = '📩 הודעה (' + (t || 'לא ידוע') + ')';
                try {
                  await fetch(FIREBASE + '/debug.json', {
                    method: 'POST',
                    body: JSON.stringify({ raw: JSON.stringify(m).slice(0, 2000), ts: Date.now() })
                  });
                } catch (_) {}
              }
            }
            // Owner remote control: a message from HIS personal number
            // is a command, not a customer conversation.
            // OWNER_PERSONAL (second eSIM) is a DEDICATED assistant chat
            // → freeMode, and the reply goes back to that number — a
            // real WhatsApp answer, since it isn't a self-send.
            const personalPh = personalDigits(env);
            if (personalPh && ph === personalPh) {
              stored++;
              await handleOwnerCmd((m.text && m.text.body) || text, env, ph, true);
              continue;
            }
            const ownerPh = ownerDigits(env);
            if (ownerPh && ph === ownerPh) {
              stored++;
              await handleOwnerCmd((m.text && m.text.body) || text, env);
              continue;
            }
            const rec = {
              dir: 'in',
              phone: ph,
              id: m.id || '',   // wamid — needed to mark-as-read on reply
              name: (v.contacts && v.contacts[0] && v.contacts[0].profile && v.contacts[0].profile.name) || '',
              type: m.type || '',
              text,
              ts: (Number(m.timestamp || 0) * 1000) || Date.now()
            };
            if (mediaId) rec.mediaId = mediaId;
            if (rec.name && ph) names[ph] = names[ph] || rec.name;
            await fetch(FIREBASE + '/msgs.json', { method: 'POST', body: JSON.stringify(rec) });
            if (ph) { nowWaiting[ph] = rec.ts; delete answered[ph]; }
            stored++;
          }
          // Echoes of messages sent from the WhatsApp Business app
          // (field name differs across doc versions — accept both)
          for (const m of v.message_echoes || v.smb_message_echoes || []) {
            const toPh = String(m.to || m.recipient_id || '').replace(/\D/g, '');
            // ONE-PHONE remote control: he has no second number, so
            // commands are typed in WhatsApp's message-yourself chat.
            // A self-chat message arrives as an ECHO whose `to` equals
            // his own number (the business display number / OWNER_PHONE).
            const selfNum = String((v.metadata && v.metadata.display_phone_number) || '').replace(/\D/g, '');
            const ownEcho = ownerDigits(env);
            if (toPh && ((ownEcho && toPh === ownEcho) || (selfNum && toPh === selfNum))) {
              stored++;
              await handleOwnerCmd((m.text && m.text.body) || '', env, toPh);
              continue;
            }
            // The assistant chat with his personal eSIM number is not a
            // customer conversation — keep it out of the inbox.
            if (toPh && toPh === personalDigits(env)) { stored++; continue; }
            const rec = {
              dir: 'out',
              phone: toPh,
              type: m.type || '',
              text: (m.text && m.text.body) || '',
              ts: (Number(m.timestamp || 0) * 1000) || Date.now()
            };
            // v702: voice notes he sends from the WhatsApp Business app — transcribe them too
            if (m.type === 'audio' && m.audio && m.audio.id) {
              rec.mediaId = m.audio.id;
              const tr = await transcribe(m.audio.id, env).catch(() => '');
              rec.text = tr ? ('🎤 תמלול: ' + tr) : '🎤 הודעה קולית';
            }
            await fetch(FIREBASE + '/msgs.json', { method: 'POST', body: JSON.stringify(rec) });
            if (rec.phone) { answered[rec.phone] = true; delete nowWaiting[rec.phone]; }
            stored++;
          }
          // Delivery/read receipts — mostly noise, but FAILURES are
          // gold: Meta accepts a message with 200 and can reject it
          // asynchronously (e.g. unsupported audio codec). Surface it.
          if (Array.isArray(v.statuses) && v.statuses.length) {
            stored++;
            for (const st of v.statuses) {
              if (st.status === 'failed') {
                const e0 = (st.errors && st.errors[0]) || {};
                await fetch(FIREBASE + '/fails.json', {
                  method: 'POST',
                  body: JSON.stringify({
                    to: String(st.recipient_id || '').replace(/\D/g, ''),
                    err: e0.message || e0.title || 'נכשל',
                    code: e0.code || 0,
                    ts: Date.now()
                  })
                });
              }
            }
          }
        }
      }
      if (Object.keys(names).length) {
        await fetch(FIREBASE + '/names.json', { method: 'PATCH', body: JSON.stringify(names) });
      }
      // The waiting map is what the hourly cron push counts — customer
      // message sets the phone, any reply from Elior (app OR phone,
      // via the echo) clears it.
      if (Object.keys(nowWaiting).length) {
        await fetch(FIREBASE + '/waiting.json', { method: 'PATCH', body: JSON.stringify(nowWaiting) });
      }
      for (const ph of Object.keys(answered)) {
        await fetch(FIREBASE + '/waiting/' + ph + '.json', { method: 'DELETE' });
      }
      // Nothing parsed? Keep a trimmed raw copy so the payload shape
      // can be inspected and the parser adapted.
      if (!stored) {
        const raw = JSON.stringify(body).slice(0, 4000);
        await fetch(FIREBASE + '/debug.json', {
          method: 'POST',
          body: JSON.stringify({ raw, ts: Date.now() })
        });
      }
    } catch (_) {}
}


// ════════════════════════════════════════════════════════════════
// MCP (Model Context Protocol) — Streamable HTTP, JSON responses, READ ONLY.
// Lets Elior's Claude read clients, schedule, productions, payments and
// WhatsApp messages. Auth: the path key must equal sha256(SEND_SECRET|mcp).
// ════════════════════════════════════════════════════════════════
const DBR = 'https://elior-studio-default-rtdb.firebaseio.com';
// "יתרה בחשבון ... 12,345.67" / "-1,234.50" / "יתרה: מינוס 300" → number (ILS), or null
function parseBalance(t) {
  t = String(t || '').replace(/[‎‏‪-‮]/g, '');
  if (/^\s*-?[\d,]+(\.\d+)?\s*$/.test(t)) return Number(t.replace(/,/g, ''));
  const i = t.search(/יתרה|יתרת/); const seg = i >= 0 ? t.slice(i) : t;
  const NUM = '(\\d{1,3}(?:,\\d{3})+(?:\\.\\d{1,2})?|\\d+(?:\\.\\d{1,2})?)';
  const toN = (pre, num, post) => { let n = Number(num.replace(/,/g, '')); if (/-|מינוס/.test(pre || '') || post === '-') n = -n; return isFinite(n) ? n : null; };
  // 1) the amount that carries a currency mark (ש"ח / ₪ / שח / ILS) — skips account and date numbers
  const cur = [...seg.matchAll(new RegExp('(-\\s*|מינוס\\s*)?' + NUM + '\\s*(-)?\\s*(?:ש"ח|ש״ח|שח|₪|ILS|NIS)', 'g'))];
  if (cur.length) { const m = cur[cur.length - 1]; return toN(m[1], m[2], m[3]); }
  const cur2 = [...seg.matchAll(new RegExp('(?:₪|ILS|NIS)\\s*(-\\s*)?' + NUM, 'g'))];
  if (cur2.length) { const m = cur2[cur2.length - 1]; return toN(m[1], m[2]); }
  // 2) otherwise the amount right after "היא" / ":" (with decimals or thousands separators)
  const m = seg.match(new RegExp('(?:היא|הינה|:)\\s*(-\\s*|מינוס\\s*)?' + NUM + '\\s*(-)?'));
  return m ? toN(m[1], m[2], m[3]) : null;
}
async function mcpKey(env) { const s = sendSecret(env); return s ? (await sha256hex(s + '|mcp')) : ''; }
const MCP_TOOLS = [
  { name: 'list_clients', description: 'All clients of the studio (name, phone, status, notes).', inputSchema: { type: 'object', properties: { search: { type: 'string', description: 'Optional text to filter by name or phone' } } } },
  { name: 'list_schedule', description: 'Schedule / sessions between two dates (YYYY-MM-DD). Includes app events and the phone calendar snapshot.', inputSchema: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } } } },
  { name: 'list_productions', description: 'Music productions (title, client, status, stage).', inputSchema: { type: 'object', properties: { status: { type: 'string', description: 'Optional status filter, e.g. active' } } } },
  { name: 'list_payments', description: 'Income / payments between two dates (YYYY-MM-DD), with status paid/pending/overdue.', inputSchema: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' }, status: { type: 'string' } } } },
  { name: 'list_expenses', description: 'Expenses between two dates (YYYY-MM-DD).', inputSchema: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } } } },
  { name: 'whatsapp_messages', description: 'Recent WhatsApp messages the app received/sent. Optional phone filter (digits, e.g. 9725...).', inputSchema: { type: 'object', properties: { phone: { type: 'string' }, limit: { type: 'number', description: 'Max messages (default 50, max 300)' } } } },
  { name: 'whatsapp_waiting', description: 'Who is waiting for a reply on WhatsApp right now.', inputSchema: { type: 'object', properties: {} } },
  // ── write tools (each change is logged in studio_audit/mcp and syncs to the phone and computer) ──
  { name: 'add_payment', description: 'WRITE: add an income/payment record (amount in ILS). status pending (expected) or paid (received). Does NOT issue a receipt.', inputSchema: { type: 'object', required: ['client', 'amount', 'date'], properties: { client: { type: 'string' }, amount: { type: 'number' }, date: { type: 'string', description: 'YYYY-MM-DD' }, status: { type: 'string', enum: ['pending', 'paid'] }, category: { type: 'string' }, description: { type: 'string' } } } },
  { name: 'set_payment_status', description: 'WRITE: mark an existing payment (by id from list_payments) as paid or pending.', inputSchema: { type: 'object', required: ['id', 'status'], properties: { id: { type: 'string' }, status: { type: 'string', enum: ['paid', 'pending'] } } } },
  { name: 'add_expense', description: 'WRITE: add an expense (amount in ILS).', inputSchema: { type: 'object', required: ['description', 'amount', 'date'], properties: { description: { type: 'string' }, amount: { type: 'number' }, date: { type: 'string' }, category: { type: 'string' } } } },
  { name: 'add_event', description: 'WRITE: add an event to the schedule (also goes into the phone calendar when the phone opens).', inputSchema: { type: 'object', required: ['title', 'date', 'time'], properties: { title: { type: 'string' }, date: { type: 'string' }, time: { type: 'string', description: 'HH:MM' }, end: { type: 'string', description: 'HH:MM' }, notes: { type: 'string' } } } },
  { name: 'update_event', description: 'WRITE: change an app schedule event (id from list_schedule, source app): title / date / time / end / notes.', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, title: { type: 'string' }, date: { type: 'string' }, time: { type: 'string' }, end: { type: 'string' }, notes: { type: 'string' } } } },
  { name: 'add_client', description: 'WRITE: add a client.', inputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, phone: { type: 'string' }, notes: { type: 'string' } } } },
  { name: 'update_client', description: 'WRITE: change a client (id from list_clients): name / phone / notes / status.', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, name: { type: 'string' }, phone: { type: 'string' }, notes: { type: 'string' }, status: { type: 'string' } } } },
  { name: 'add_task', description: 'WRITE: add a task for today or a given day.', inputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string' }, date: { type: 'string' } } } },
  { name: 'update_production', description: 'WRITE: edit a production (id from list_productions): title, client, status, stage, lane, notes, price.', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, title: { type: 'string' }, client: { type: 'string' }, status: { type: 'string' }, stage: { type: 'string' }, lane: { type: 'string' }, notes: { type: 'string' }, price: { type: 'number' } } } },
  { name: 'list_tasks', description: 'Daily tasks (open and done) between two dates (YYYY-MM-DD).', inputSchema: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' }, open_only: { type: 'boolean' } } } },
  { name: 'update_payment', description: 'WRITE: edit a payment (id from list_payments): date, amount, description, client, category, status.', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, date: { type: 'string' }, amount: { type: 'number' }, description: { type: 'string' }, client: { type: 'string' }, category: { type: 'string' }, status: { type: 'string', enum: ['pending', 'paid', 'overdue'] } } } },
  { name: 'update_expense', description: 'WRITE: edit an expense (id from list_expenses): description, amount, date, category, paid.', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, description: { type: 'string' }, amount: { type: 'number' }, date: { type: 'string' }, category: { type: 'string' }, paid: { type: 'boolean' } } } },
  { name: 'add_production', description: 'WRITE: add a production.', inputSchema: { type: 'object', required: ['title'], properties: { title: { type: 'string' }, client: { type: 'string' }, status: { type: 'string' }, price: { type: 'number' }, notes: { type: 'string' } } } },
  { name: 'set_task_done', description: 'WRITE: mark a task (id from list_tasks) done or not done.', inputSchema: { type: 'object', required: ['id', 'done'], properties: { id: { type: 'string' }, done: { type: 'boolean' } } } },
  { name: 'delete_item', description: 'WRITE / DESTRUCTIVE: delete one record by id. kind = payment | expense | event | client | task | production. Requires confirm: true. Ask Elior first. A copy of the deleted record is kept in the audit log.', inputSchema: { type: 'object', required: ['kind', 'id', 'confirm'], properties: { kind: { type: 'string', enum: ['payment', 'expense', 'event', 'client', 'task', 'production'] }, id: { type: 'string' }, confirm: { type: 'boolean' } } } },
  { name: 'transcribe_voice', description: 'Transcribe one WhatsApp voice note (key from whatsapp_messages) and save the transcript in the app. Works while WhatsApp still keeps the audio (about 30 days).', inputSchema: { type: 'object', required: ['key'], properties: { key: { type: 'string' } } } },
  { name: 'backfill_voice', description: 'Transcribe older voice notes that have no transcript yet, a few per call (call again until remaining is 0). Returns counts.', inputSchema: { type: 'object', properties: { limit: { type: 'number', description: 'how many in this call (default 6, max 8)' } } } },
  { name: 'list_steps', description: "Elior's daily step count from Apple Health (synced by the Maestro iPhone app) between two dates (YYYY-MM-DD), with when each day was last updated.", inputSchema: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } } } },
  { name: 'get_bank_balance', description: "Elior's latest Discount bank account balance (ILS) from the bank's daily SMS, with when it arrived, plus recent history.", inputSchema: { type: 'object', properties: { history_days: { type: 'number', description: 'how many days of history (default 14)' } } } },
  { name: 'issue_receipt', description: 'WRITE / OFFICIAL DOCUMENT: issue a Morning tax invoice-receipt (doc_type 320, amount includes VAT) or a plain receipt (400, for money received before 10.11.2026) for one payment (id from list_payments). Saves the document number and PDF link on the payment and marks it paid. Never issues twice for the same payment. Requires confirm: true — confirm the client, amount and description with Elior first.', inputSchema: { type: 'object', required: ['payment_id', 'confirm'], properties: { payment_id: { type: 'string' }, doc_type: { type: 'number', enum: [320, 400] }, description: { type: 'string' }, confirm: { type: 'boolean' } } } },
  { name: 'add_contract', description: 'WRITE: create a production agreement (draft, not sent) for a production. Elior reviews, signs and sends it himself from the app (סיכומי הפקה). price is before VAT; payment_note empty leaves the payment split open.', inputSchema: { type: 'object', required: ['production_id', 'price'], properties: { production_id: { type: 'string' }, price: { type: 'number' }, vat_rate: { type: 'number', description: 'e.g. 18; 0 = no VAT line' }, client_name: { type: 'string' }, songs: { type: 'array', items: { type: 'string' } }, musicians_paid_separately: { type: 'boolean' }, extra_clauses: { type: 'array', items: { type: 'string' } }, producer_details: { type: 'string' }, payment_note: { type: 'string' } } } },
  { name: 'send_whatsapp', description: 'WRITE / OUTWARD: send a WhatsApp text from the studio number. Works only if the person wrote in the last 24h (WhatsApp rule).', inputSchema: { type: 'object', required: ['phone', 'text'], properties: { phone: { type: 'string', description: 'digits, e.g. 9725...' }, text: { type: 'string' } } } }
];
// ids returned by the read tools so Claude can refer to items

const asList = v => Array.isArray(v) ? v.filter(Boolean) : v && typeof v === 'object' ? Object.values(v).filter(Boolean) : [];
const inRange = (d, a, b) => { d = String(d || '').slice(0, 10); return (!a || d >= a) && (!b || d <= b); };
async function dbGet(path) { const r = await fetch(DBR + path); return r.ok ? r.json() : null; }
const nid = () => 'mc' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const isDate = d => /^\d{4}-\d{2}-\d{2}$/.test(String(d || '')), isTime = t => /^\d{2}:\d{2}$/.test(String(t || ''));
// Write one list the same way the app does: the whole list + a newer timestamp, item stamped with _u so the
// app's per-item merge keeps it even if a device saves at the same moment.
async function dbEditList(key, fn, label) {
  const cur = asList(await dbGet('/studio_data/' + key + '.json'));
  const out = fn(cur); if (!out) throw new Error('not found');
  const now = Date.now();
  const r = await fetch(DBR + '/.json', { method: 'PATCH', body: JSON.stringify({ ['studio_data/' + key]: out.list, ['studio_meta/' + key]: now }) });
  if (!r.ok) throw new Error('save failed ' + r.status);
  await fetch(DBR + '/studio_audit/mcp.json', { method: 'POST', body: JSON.stringify({ at: now, key, what: label, id: out.id }) }).catch(() => {});
  return { ok: true, id: out.id };
}
async function mcpTool(name, a) {
  a = a || {};
  if (name === 'list_clients') {
    const q = String(a.search || '').toLowerCase();
    return asList(await dbGet('/studio_data/clients.json')).filter(c => !c.deleted && (!q || (String(c.name || '') + ' ' + String(c.phone || '')).toLowerCase().includes(q)))
      .map(c => ({ id: c.id, name: c.name, phone: c.phone, status: c.status, notes: c.notes }));
  }
  if (name === 'list_schedule') {
    const [m, snap] = await Promise.all([dbGet('/studio_data/schedule.json'), dbGet('/studio_cal/snapshot.json')]);
    const app = asList(m).filter(x => !x.deleted && inRange(x.date, a.from, a.to)).map(x => ({ id: x.id, source: 'app', date: x.date, time: x.time, end: x.endTime || '', title: x.title, notes: x.notes || '' }));
    const cal = asList(snap && snap.events).filter(x => inRange(x.date, a.from, a.to)).map(x => ({ id: 'gcal_ek_' + x.id, source: 'calendar', date: x.date, time: x.allDay ? '' : x.time, end: x.endTime || '', title: x.title }));
    return app.concat(cal).sort((x, y) => (x.date + x.time).localeCompare(y.date + y.time));
  }
  if (name === 'list_productions') {
    const st = String(a.status || '');
    return asList(await dbGet('/studio_data/productions.json')).filter(p => !p.deleted && (!st || p.status === st))
      .map(p => ({ id: p.id, title: p.title || p.name, client: p.client || p.clientName, status: p.status, lane: p.lane, stage: p.stage, notes: p.notes, price: p.price }));
  }
  if (name === 'list_payments') {
    return asList(await dbGet('/studio_data/income.json')).filter(i => !i.deleted && inRange(i.date, a.from, a.to) && (!a.status || (i.status || 'pending') === a.status))
      .map(i => ({ id: i.id, date: i.date, client: i.clientName || i.client, amount: i.amount, status: i.status || 'pending', category: i.category, description: i.description || i.note || '', receipt: i.morningDocNumber || i.receiptNumber || '' }));
  }
  if (name === 'list_expenses') {
    return asList(await dbGet('/studio_data/expenses.json')).filter(e => !e.deleted && inRange(e.date, a.from, a.to))
      .map(e => ({ id: e.id, date: e.date, description: e.description, amount: e.amount, category: e.category, paid: e.paid }));
  }
  if (name === 'whatsapp_messages') {
    const lim = Math.min(300, Math.max(1, Number(a.limit) || 50)), ph = String(a.phone || '').replace(/\D/g, '');
    const [msgs, names0, disp] = await Promise.all([dbGet('/whatsapp/msgs.json?orderBy=%22$key%22&limitToLast=' + (ph ? 1500 : lim)), dbGet('/whatsapp/names.json'), dbGet('/whatsapp/display_names.json')]);
    const names = Object.assign({}, names0 || {}, disp || {});   // his own names for people win over WhatsApp profile names
    Object.keys(msgs || {}).forEach(k => { if (msgs[k]) msgs[k]._k = k; });
    return asList(msgs).filter(m => !ph || String(m.phone || '').includes(ph)).slice(-lim)
      .map(m => ({ key: m._k, voice: m.type === 'audio' || /^🎤/.test(m.text || ''), at: m.ts ? new Date(m.ts).toISOString() : '', direction: m.dir === 'out' ? 'sent' : 'received', phone: m.phone, name: (names && names[m.phone]) || '', text: m.text || (m.type ? '[' + m.type + ']' : '') }));
  }
  if (name === 'whatsapp_waiting') {
    const [w, names0, disp] = await Promise.all([dbGet('/whatsapp/waiting.json'), dbGet('/whatsapp/names.json'), dbGet('/whatsapp/display_names.json')]);
    const names = Object.assign({}, names0 || {}, disp || {});
    return Object.keys(w || {}).map(ph => ({ phone: ph, name: (names && names[ph]) || '', since: w[ph] && w[ph].ts ? new Date(w[ph].ts).toISOString() : '', last: (w[ph] && w[ph].text) || '' }));
  }
  const now = Date.now(), today = new Date(now + 2 * 3600e3).toISOString().slice(0, 10);
  if (name === 'add_payment') {
    const amt = Number(a.amount); if (!(amt > 0) || !isDate(a.date) || !String(a.client || '').trim()) throw new Error('need client, amount > 0, date YYYY-MM-DD');
    return dbEditList('income', L => { const id = nid(); L.push({ id, client: a.client, clientName: a.client, amount: amt, date: a.date, status: a.status === 'paid' ? 'paid' : 'pending', category: a.category || '', description: a.description || '', createdAt: new Date(now).toISOString(), via: 'claude', _u: now }); return { list: L, id }; }, 'add_payment');
  }
  if (name === 'set_payment_status') {
    return dbEditList('income', L => { const x = L.find(i => i.id === a.id); if (!x) return null; x.status = a.status === 'paid' ? 'paid' : 'pending'; if (x.status === 'paid') x.paidAt = new Date(now).toISOString(); x._u = now; return { list: L, id: x.id }; }, 'set_payment_status ' + a.status);
  }
  if (name === 'add_expense') {
    const amt = Number(a.amount); if (!(amt > 0) || !isDate(a.date) || !String(a.description || '').trim()) throw new Error('need description, amount > 0, date');
    return dbEditList('expenses', L => { const id = nid(); L.push({ id, description: a.description, amount: amt, date: a.date, category: a.category || '', paid: true, via: 'claude', _u: now }); return { list: L, id }; }, 'add_expense');
  }
  if (name === 'add_event') {
    if (!isDate(a.date) || !isTime(a.time) || !String(a.title || '').trim()) throw new Error('need title, date YYYY-MM-DD, time HH:MM');
    return dbEditList('schedule', L => { const id = nid(); L.push({ id, title: a.title, date: a.date, time: a.time, endTime: isTime(a.end) ? a.end : '', notes: a.notes || '', needsCal: true, via: 'claude', _u: now }); return { list: L, id }; }, 'add_event');
  }
  if (name === 'update_event') {
    return dbEditList('schedule', L => { const x = L.find(i => i.id === a.id); if (!x) return null;
      if (a.title) x.title = a.title; if (isDate(a.date)) x.date = a.date; if (isTime(a.time)) x.time = a.time; if (isTime(a.end)) x.endTime = a.end; if (a.notes !== undefined) x.notes = a.notes; x._u = now; return { list: L, id: x.id }; }, 'update_event');
  }
  if (name === 'add_client') {
    if (!String(a.name || '').trim()) throw new Error('need name');
    return dbEditList('clients', L => { const id = nid(); L.push({ id, name: a.name, phone: a.phone || '', notes: a.notes || '', status: 'active', createdAt: new Date(now).toISOString(), via: 'claude', _u: now }); return { list: L, id }; }, 'add_client');
  }
  if (name === 'update_client') {
    return dbEditList('clients', L => { const x = L.find(i => i.id === a.id); if (!x) return null;
      ['name', 'phone', 'notes', 'status'].forEach(k => { if (a[k] !== undefined) x[k] = a[k]; }); x._u = now; return { list: L, id: x.id }; }, 'update_client');
  }
  if (name === 'add_task') {
    if (!String(a.text || '').trim()) throw new Error('need text');
    return dbEditList('daily_tasks', L => { const id = nid(); L.push({ id, date: isDate(a.date) ? a.date : today, text: a.text, done: false, createdAt: new Date(now).toISOString(), via: 'claude', _u: now }); return { list: L, id }; }, 'add_task');
  }
  if (name === 'update_production') {
    return dbEditList('productions', L => { const x = L.find(i => i.id === a.id); if (!x) return null;
      ['status', 'stage', 'lane', 'notes', 'price'].forEach(k => { if (a[k] !== undefined) x[k] = a[k]; });
      if (a.title !== undefined) { x.title = a.title; x.name = a.title; } if (a.client !== undefined) { x.client = a.client; x.clientName = a.client; }
      x._u = now; return { list: L, id: x.id }; }, 'update_production');
  }
  if (name === 'get_bank_balance') {
    const [latest, hist] = await Promise.all([dbGet('/studio_bank/latest.json'), dbGet('/studio_bank/history.json?orderBy=%22$key%22&limitToLast=60')]);
    const since = Date.now() - (Number(a.history_days) || 14) * 864e5;
    return { latest: latest ? { balance: latest.balance, received: new Date(latest.at).toISOString() } : null,
      history: Object.values(hist || {}).filter(h => h.at >= since).sort((x, y) => x.at - y.at).map(h => ({ date: h.date, balance: h.balance })) };
  }
  if (name === 'list_steps') {
    const all = await dbGet('/studio_health/steps.json') || {};
    try { const mp = await dbGet('/studio_data/my_path.json'); const h = (mp && mp.health) || {};   // the fitness page's own copy
      Object.keys(h).forEach(d => { if (!all[d] && h[d] && h[d].steps) all[d] = { steps: h[d].steps }; }); } catch (_) {}
    return Object.keys(all).filter(d => inRange(d, a.from, a.to)).sort().map(d => ({ date: d, steps: all[d].steps, updated: all[d].at ? new Date(all[d].at).toISOString() : '' }));
  }
  if (name === 'add_contract') {
    const prods = asList(await dbGet('/studio_data/productions.json')), pr = prods.find(x => x.id === a.production_id);
    if (!pr) throw new Error('production not found'); if (!(Number(a.price) > 0)) throw new Error('need price > 0');
    const client = String(a.client_name || pr.clientName || pr.client || pr.title || '').trim();
    const songs = Array.isArray(a.songs) && a.songs.length ? a.songs : (pr.title && pr.title !== client ? [pr.title] : []);
    return dbEditList('contracts', L => { const id = 'ctr_' + nid(); L.push({ id, createdAt: now, updatedAt: now, status: 'draft', productionId: pr.id,
      producerName: 'אליאור רביד', producerSignature: null, producerSignedAt: null, signature: null,
      clientName: client, songs, songTitle: songs.join(' · '), projectKind: songs.length > 1 ? 'multi' : 'single',
      basePrice: Number(a.price), vatRate: Number(a.vat_rate) || 0, extras: [], discount: null,
      payment: { plan: 'custom', note: String(a.payment_note || '') }, rightsMode: 'solo', splitShares: [],
      musiciansSeparate: !!a.musicians_paid_separately, extraClauses: (a.extra_clauses || []).map(String).slice(0, 10),
      producerDetails: String(a.producer_details || ''), via: 'claude', _u: now });
      return { list: L, id }; }, 'add_contract');
  }
  if (name === 'list_tasks') {
    return asList(await dbGet('/studio_data/daily_tasks.json')).filter(t => !t.deleted && inRange(t.date, a.from, a.to) && (!a.open_only || !t.done))
      .map(t => ({ id: t.id, date: t.date, text: t.text, done: !!t.done }));
  }
  if (name === 'update_payment') {
    if (a.date !== undefined && !isDate(a.date)) throw new Error('date must be YYYY-MM-DD');
    if (a.amount !== undefined && !(Number(a.amount) > 0)) throw new Error('amount must be > 0');
    return dbEditList('income', L => { const x = L.find(i => i.id === a.id); if (!x) return null;
      const before = { date: x.date, amount: x.amount, status: x.status };
      if (a.date !== undefined) x.date = a.date; if (a.amount !== undefined) x.amount = Number(a.amount);
      if (a.description !== undefined) x.description = a.description; if (a.category !== undefined) x.category = a.category;
      if (a.client !== undefined) { x.client = a.client; x.clientName = a.client; }
      if (a.status !== undefined) { x.status = a.status; if (a.status === 'paid' && !x.paidAt) x.paidAt = new Date(now).toISOString(); }
      x._u = now; return { list: L, id: x.id, before }; }, 'update_payment');
  }
  if (name === 'update_expense') {
    if (a.date !== undefined && !isDate(a.date)) throw new Error('date must be YYYY-MM-DD');
    if (a.amount !== undefined && !(Number(a.amount) > 0)) throw new Error('amount must be > 0');
    return dbEditList('expenses', L => { const x = L.find(i => i.id === a.id); if (!x) return null;
      ['description', 'date', 'category', 'paid'].forEach(k => { if (a[k] !== undefined) x[k] = a[k]; }); if (a.amount !== undefined) x.amount = Number(a.amount);
      x._u = now; return { list: L, id: x.id }; }, 'update_expense');
  }
  if (name === 'add_production') {
    if (!String(a.title || '').trim()) throw new Error('need title');
    return dbEditList('productions', L => { const id = nid(); L.push({ id, title: a.title, name: a.title, client: a.client || '', clientName: a.client || '', status: a.status || 'active', price: Number(a.price) || 0, notes: a.notes || '', createdAt: new Date(now).toISOString(), via: 'claude', _u: now }); return { list: L, id }; }, 'add_production');
  }
  if (name === 'set_task_done') {
    return dbEditList('daily_tasks', L => { const x = L.find(i => i.id === a.id); if (!x) return null; x.done = !!a.done; x._u = now; return { list: L, id: x.id }; }, 'set_task_done');
  }
  if (name === 'delete_item') {
    if (a.confirm !== true) throw new Error('confirm must be true — ask Elior first');
    const KEY = { payment: 'income', expense: 'expenses', event: 'schedule', client: 'clients', task: 'daily_tasks', production: 'productions' }[a.kind];
    if (!KEY) throw new Error('unknown kind');
    if (a.kind === 'event' && String(a.id).startsWith('gcal_ek_')) {   // a phone-calendar event: the phone deletes it when it opens
      const ek = String(a.id).slice(8), k = ek.replace(/[.#$\[\]\/%:]/g, '_').slice(0, 200);
      await fetch(DBR + '/studio_cal/cmd/' + k + '.json', { method: 'PUT', body: JSON.stringify({ op: 'del', ekId: ek, at: now }) });
      await fetch(DBR + '/studio_audit/mcp.json', { method: 'POST', body: JSON.stringify({ at: now, key: 'calendar', what: 'delete_item calendar', id: ek }) }).catch(() => {});
      return { ok: true, note: 'will be removed from the phone calendar when the phone app opens' };
    }
    let gone = null;
    const res = await dbEditList(KEY, L => { const i = L.findIndex(x => x.id === a.id); if (i < 0) return null; gone = L[i]; L.splice(i, 1); return { list: L, id: a.id }; }, 'delete_item ' + a.kind);
    await fetch(DBR + '/studio_audit/mcp_deleted.json', { method: 'POST', body: JSON.stringify({ at: now, key: KEY, item: gone }) }).catch(() => {});
    await fetch(DBR + '/studio_deleted/' + KEY + '/' + String(a.id).replace(/[.#$\[\]\/]/g, '_') + '.json', { method: 'PUT', body: String(now) }).catch(() => {});
    return res;
  }
  throw new Error('unknown tool');
}
// one-time history pass: voice notes stored with a mediaId but no transcript; each note is tried once
async function mcpBackfill(env, a) {
  const lim = Math.min(8, Math.max(1, Number(a.limit) || 6));
  const msgs = await dbGet('/whatsapp/msgs.json?orderBy=%22$key%22&limitToLast=4000') || {};
  const todo = Object.keys(msgs).filter(k => { const m = msgs[k]; return m && m.mediaId && !m.trTried && (m.type === 'audio' || /^🎤 הודעה קולית/.test(m.text || '')) && !/^🎤 תמלול/.test(m.text || ''); });
  const noMedia = Object.keys(msgs).filter(k => { const m = msgs[k]; return m && !m.mediaId && (m.type === 'audio' || /^🎤 הודעה קולית|^\[audio\]/.test(m.text || '')); }).length;
  let done = 0, failed = 0;
  for (const k of todo.slice(-lim).reverse()) {   // newest first: those are the ones WhatsApp still keeps
    const tr = await transcribe(msgs[k].mediaId, env).catch(() => '');
    await fetch(FIREBASE + '/msgs/' + k + '.json', { method: 'PATCH', body: JSON.stringify(tr ? { text: '🎤 תמלול: ' + tr, trTried: Date.now() } : { trTried: Date.now() }) });
    tr ? done++ : failed++;
  }
  const left = todo.length - done - failed;
  const oldest = done ? null : null;
  return { done, failed, remaining: Math.max(0, left), without_audio_saved: noMedia };
}
// ── Morning (server-side keys only: MORNING_API_ID / MORNING_API_SECRET worker secrets) ──
async function morningTokenSrv(env) {
  const id = String(env.MORNING_API_ID || '').trim(), sec = String(env.MORNING_API_SECRET || '').trim();
  if (!id || !sec) throw new Error('Morning keys are not set on the server');
  const o = await fetch('https://api.morning.co/idp/v1/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grant_type: 'client_credentials', client_id: id, client_secret: sec }) });
  const oj = await o.json().catch(() => null); const t = oj && (oj.accessToken || oj.access_token); if (t) return t;
  const r = await fetch('https://api.greeninvoice.co.il/api/v1/account/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, secret: sec }) });
  const j = await r.json().catch(() => null); if (j && j.token) return j.token;
  throw new Error('Morning did not give a token');
}
async function mcpReceipt(env, a) {
  if (a.confirm !== true) throw new Error('confirm must be true — confirm client, amount and description with Elior first');
  const T = Number(a.doc_type) === 400 ? 400 : 320;
  const list = asList(await dbGet('/studio_data/income.json'));
  const it = list.find(x => x.id === a.payment_id); if (!it) throw new Error('payment not found');
  if (it.morningDocId) return { already: true, number: it.morningDocNumber || '', url: it.morningDocUrl || '' };
  if (it.morningIssuing && Date.now() - it.morningIssuing < 10 * 60e3) throw new Error('a document for this payment is being issued right now — check Morning before trying again');
  const amount = Number(it.amount); if (!(amount > 0)) throw new Error('payment has no amount');
  const desc = String(a.description || it.description || 'שירותי אולפן').slice(0, 200);
  await dbEditList('income', L => { const x = L.find(i => i.id === it.id); if (!x) return null; x.morningIssuing = Date.now(); x._u = Date.now(); return { list: L, id: x.id }; }, 'issue_receipt start');
  const client = { name: String(it.clientName || it.client || 'לקוח').slice(0, 100) };
  if (it.clientTaxId) client.taxId = String(it.clientTaxId).trim(); if (it.clientAddress) client.address = String(it.clientAddress).trim(); if (it.clientCity) client.city = String(it.clientCity).trim();
  const payDate = it.receiptDate || (it.paidAt && String(it.paidAt).slice(0, 10)) || it.date || new Date().toISOString().slice(0, 10);
  const body = { type: T, description: desc, lang: 'he', currency: 'ILS', client,
    payment: [{ date: payDate, type: 4, price: amount, currency: 'ILS' }] };
  if (T === 320) body.income = [{ description: desc, quantity: 1, price: amount, currency: 'ILS', vatType: 1 }];
  if (it.morningPrId) { body.linkedDocumentIds = [it.morningPrId]; body.linkType = 1; }
  let res = null, err = '';
  try {
    const tok = await morningTokenSrv(env);
    const r = await fetch('https://api.greeninvoice.co.il/api/v1/documents', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok }, body: JSON.stringify(body) });
    res = await r.json().catch(() => null);
    if (!r.ok || !res || !res.id) err = (res && (res.errorMessage || res.message)) || ('Morning ' + r.status);
  } catch (e) { err = String(e && e.message || e); }
  if (err) {
    await dbEditList('income', L => { const x = L.find(i => i.id === it.id); if (!x) return null; delete x.morningIssuing; x.morningError = err.slice(0, 120); x._u = Date.now(); return { list: L, id: x.id }; }, 'issue_receipt failed');
    throw new Error('Morning refused: ' + err.slice(0, 200));
  }
  const url = (res.url && (res.url.he || res.url.origin || res.url.en)) || (typeof res.url === 'string' ? res.url : '');
  await dbEditList('income', L => { const x = L.find(i => i.id === it.id); if (!x) return null;
    delete x.morningIssuing; delete x.morningError; x.morningDocId = res.id; x.morningDocNumber = res.number; x.morningDocType = T; x.morningDocUrl = url;
    if (x.status !== 'paid') { x.status = 'paid'; x.paidAt = x.paidAt || new Date().toISOString(); } x._u = Date.now(); return { list: L, id: x.id }; }, 'issue_receipt ' + T);
  return { ok: true, number: res.number, url, type: T === 320 ? 'חשבונית מס קבלה' : 'קבלה' };
}
async function mcpTranscribe(env, a) {
  const k = String(a.key || '').replace(/[^\w-]/g, ''); if (!k) throw new Error('need key');
  const rec = await dbGet('/whatsapp/msgs/' + k + '.json'); if (!rec) throw new Error('message not found');
  if (!rec.mediaId) throw new Error('no audio saved for this message');
  const tr = await transcribe(rec.mediaId, env);
  if (!tr) throw new Error('could not transcribe (audio expired or unreadable)');
  await fetch(FIREBASE + '/msgs/' + k + '.json', { method: 'PATCH', body: JSON.stringify({ text: '🎤 תמלול: ' + tr }) });
  return { ok: true, transcript: tr };
}
async function mcpSend(env, a) {
  const to = String(a.phone || '').replace(/\D/g, ''), text = String(a.text || '').slice(0, 4000);
  if (!to || !text) throw new Error('need phone and text');
  const r = await graphFetch(PHONE_ID + '/messages', env.WHATSAPP_TOKEN, env, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body: text } }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || ('graph ' + r.status));
  await fetch(FIREBASE + '/msgs.json', { method: 'POST', body: JSON.stringify({ dir: 'out', phone: to, text, ts: Date.now(), via: 'claude' }) });
  await fetch(FIREBASE + '/waiting/' + to + '.json', { method: 'DELETE' });
  await fetch(DBR + '/studio_audit/mcp.json', { method: 'POST', body: JSON.stringify({ at: Date.now(), what: 'send_whatsapp', to }) }).catch(() => {});
  return { ok: true };
}
async function mcpHandle(request, env, url) {
  const H = { 'Content-Type': 'application/json', ...CORS };
  let key = url.pathname.slice(5).replace(/\/+$/, ''); const want = await mcpKey(env);
  // v703: <mcp address>/steps — the iPhone Shortcut posts the day's step count here
  const steps = key.endsWith('/steps'); if (steps) key = key.slice(0, -6);
  // v708: <mcp address>/bank — an iPhone automation forwards Discount's daily "יתרה בחשבון" SMS.
  // Only the balance number and the time are kept; the SMS text itself is never stored.
  const bank = key.endsWith('/bank'); if (bank) key = key.slice(0, -5);
  // v709: <mcp address>/health — a separate, steps-only MCP server (for the Claude Duet assistant)
  const healthOnly = key.endsWith('/health'); if (healthOnly) key = key.slice(0, -7);
  if (!want || key !== want) return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: H });
  if (bank) {
    if (request.method !== 'POST') return new Response(JSON.stringify({ error: 'POST only' }), { status: 405, headers: H });
    let b = {}; try { b = await request.json(); } catch (_) {}
    const bal = parseBalance(String(b.text || b.balance || ''));
    if (bal === null) return new Response(JSON.stringify({ error: 'no balance found in the message' }), { status: 400, headers: H });
    const now = Date.now(), rec = { balance: bal, at: now, date: new Date(now + 2 * 3600e3).toISOString().slice(0, 10) };
    await fetch(DBR + '/studio_bank/latest.json', { method: 'PUT', body: JSON.stringify(rec) });
    await fetch(DBR + '/studio_bank/history/' + now + '.json', { method: 'PUT', body: JSON.stringify(rec) });
    return new Response(JSON.stringify({ ok: true, balance: bal }), { headers: H });
  }
  if (steps) {
    if (request.method !== 'POST') return new Response(JSON.stringify({ error: 'POST only' }), { status: 405, headers: H });
    let b = {}; try { b = await request.json(); } catch (_) {}
    const d = String(b.date || '').trim().slice(0, 10), n = Math.round(Number(String(b.steps || '').replace(/[^\d.]/g, '')));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !(n >= 0 && n < 200000)) return new Response(JSON.stringify({ error: 'need date YYYY-MM-DD and steps number' }), { status: 400, headers: H });
    await fetch(DBR + '/studio_health/steps/' + d + '.json', { method: 'PUT', body: JSON.stringify({ steps: n, at: Date.now() }) });
    return new Response(JSON.stringify({ ok: true, date: d, steps: n }), { headers: H });
  }
  if (request.method === 'GET') return new Response('', { status: 405, headers: { Allow: 'POST', ...CORS } });
  if (request.method === 'DELETE') return new Response(null, { status: 204, headers: CORS });
  if (request.method !== 'POST') return new Response('', { status: 405, headers: CORS });
  let body; try { body = await request.json(); } catch (_) { return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }), { status: 400, headers: H }); }
  const one = async m => {
    if (!m || m.id === undefined || m.id === null) return null;   // notifications get no reply
    const ok = result => ({ jsonrpc: '2.0', id: m.id, result }), err = (code, message) => ({ jsonrpc: '2.0', id: m.id, error: { code, message } });
    if (m.method === 'initialize' && healthOnly) return ok({ protocolVersion: (m.params && m.params.protocolVersion) || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'elior-steps', version: '1.0.0' },
      instructions: "Elior's daily step counts from Apple Health (read only). Use list_steps with a date range (YYYY-MM-DD). Today's number updates each time the Maestro app is opened on his iPhone." });
    if (m.method === 'initialize') return ok({ protocolVersion: (m.params && m.params.protocolVersion) || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'studiopro', version: '1.0.0' },
      instructions: 'Elior Ravid studio data (StudioPro / Maestro): clients, schedule, productions, payments, expenses, WhatsApp. Amounts in ILS. Tools marked WRITE change the app; confirm with Elior before any WRITE, and always before send_whatsapp. Deleting and issuing Morning documents (issue_receipt) need confirm: true — always confirm with Elior first.' });
    if (m.method === 'ping') return ok({});
    if (m.method === 'tools/list') return ok({ tools: healthOnly ? MCP_TOOLS.filter(t => t.name === 'list_steps') : MCP_TOOLS });
    if (m.method === 'tools/call') {
      const p = m.params || {};
      if (healthOnly && p.name !== 'list_steps') return ok({ isError: true, content: [{ type: 'text', text: 'this server only has list_steps' }] });
      try { const data = p.name === 'issue_receipt' ? await mcpReceipt(env, p.arguments || {}) : p.name === 'backfill_voice' ? await mcpBackfill(env, p.arguments || {}) : p.name === 'send_whatsapp' ? await mcpSend(env, p.arguments || {}) : p.name === 'transcribe_voice' ? await mcpTranscribe(env, p.arguments || {}) : await mcpTool(p.name, p.arguments); return ok({ content: [{ type: 'text', text: JSON.stringify(data) }] }); }
      catch (e) { return ok({ isError: true, content: [{ type: 'text', text: 'error: ' + String(e && e.message || e) }] }); }
    }
    if (m.method === 'resources/list') return ok({ resources: [] });
    if (m.method === 'prompts/list') return ok({ prompts: [] });
    return err(-32601, 'method not found');
  };
  if (Array.isArray(body)) { const out = (await Promise.all(body.map(one))).filter(Boolean); return out.length ? new Response(JSON.stringify(out), { headers: H }) : new Response(null, { status: 202, headers: CORS }); }
  const r = await one(body);
  return r ? new Response(JSON.stringify(r), { headers: H }) : new Response(null, { status: 202, headers: CORS });
}


// ════════════════════════════════════════════════════════════════
// /relay/push — Elior Projects notifications (topic com.ravidstudio.projects, production APNs)
//   POST, headers X-Elior-Timestamp: <unix s> + X-Elior-Signature: ed25519=<b64 sig over "<ts>."+raw body>
//   (legacy: X-Relay-Signature: b64 sig over the raw body, ts in ms)
//   body {tokens:[hex…] (1–20), title, body, url, ts (ms since epoch, within 5 minutes)}
//   → {ok, sent, results:[{token:'…last8', status, reason}], invalid:[full tokens Apple rejected for good]}
// The public key: RELAY_PUBKEY (worker secret/var) or the constant below — base64 of the 32-byte raw key
// or of the SPKI DER. Until one is set the endpoint answers 503.
// ════════════════════════════════════════════════════════════════
const RELAY_PUBKEY_B64 = 'eILsiY/qi5BB5z5BCmMfo6GG89CntxLEHtwv0e8WE8k=';   // platform public key (not secret)
const PROJECTS_TOPIC = 'com.ravidstudio.projects';
async function relayPush(request, env) {
  const raw = new Uint8Array(await request.arrayBuffer());
  const pub = String((env && env.RELAY_PUBKEY) || RELAY_PUBKEY_B64 || '').trim();
  if (!pub) return json({ error: 'relay not configured' }, 503);
  // Platform format: X-Elior-Timestamp: <unix seconds>, X-Elior-Signature: ed25519=<base64> over "<ts>.<raw body>"
  // Legacy format: X-Relay-Signature: <base64> over the raw body
  const eSig = String(request.headers.get('X-Elior-Signature') || '').trim();
  const eTs = String(request.headers.get('X-Elior-Timestamp') || '').trim();
  const lSig = String(request.headers.get('X-Relay-Signature') || '').trim();
  if (!eSig && !lSig) return json({ error: 'unsigned' }, 401);
  if (eSig && !/^\d{9,11}$/.test(eTs)) return json({ error: 'bad timestamp' }, 401);
  const b64 = x => Uint8Array.from(atob(x.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
  let ok = false;
  try {
    const kb = b64(pub);
    const key = kb.length === 32
      ? await crypto.subtle.importKey('raw', kb, { name: 'Ed25519' }, false, ['verify'])
      : await crypto.subtle.importKey('spki', kb, { name: 'Ed25519' }, false, ['verify']);
    if (eSig) {
      const pre = new TextEncoder().encode(eTs + '.'), msg = new Uint8Array(pre.length + raw.length);
      msg.set(pre, 0); msg.set(raw, pre.length);
      ok = await crypto.subtle.verify({ name: 'Ed25519' }, key, b64(eSig.replace(/^ed25519=/i, '')), msg);
    } else ok = await crypto.subtle.verify({ name: 'Ed25519' }, key, b64(lSig), raw);
  } catch (_) { ok = false; }
  if (!ok) return json({ error: 'bad signature' }, 401);
  let b; try { b = JSON.parse(new TextDecoder().decode(raw)); } catch (_) { return json({ error: 'bad json' }, 400); }
  const ts = Number(b.ts) || 0;
  if (eSig) {
    if (String(ts) !== eTs) return json({ error: 'timestamp mismatch' }, 401);
    if (Math.abs(Date.now() / 1000 - ts) > 300) return json({ error: 'stale' }, 401);
  } else if (!ts || Math.abs(Date.now() - ts) > 5 * 60e3) return json({ error: 'stale' }, 401);
  const tokens = (Array.isArray(b.tokens) ? b.tokens : []).map(t => String(t || '').replace(/[^0-9a-fA-F]/g, '')).filter(t => t.length >= 32);
  if (!tokens.length || tokens.length > 20) return json({ error: 'need 1–20 tokens' }, 400);
  if (!(env.PROJECTS_APNS_KEY || env.APNS_KEY) || !(env.PROJECTS_APNS_KEY_ID || env.APNS_KEY_ID) || !env.APNS_TEAM_ID) return json({ error: 'apns not configured' }, 503);
  // An alert with an empty title AND body is delivered but never shown — accept the common field names and
  // fall back to a visible default.
  let aTitle = String(b.title || (b.alert && b.alert.title) || b.subject || '').slice(0, 120);
  let aBody = String(b.body || (b.alert && b.alert.body) || b.message || b.text || '').slice(0, 400);
  const emptyIn = !aTitle && !aBody;
  if (emptyIn) { aTitle = 'Elior Projects'; aBody = 'עדכון חדש'; }
  const payload = JSON.stringify({ aps: { alert: { title: aTitle, body: aBody }, sound: 'default' }, url: String(b.url || '').slice(0, 500) });
  // Elior Projects may use its own APNs key (PROJECTS_APNS_KEY / PROJECTS_APNS_KEY_ID, same team) — the Maestro key
  // is sandbox-only for production tokens (Apple: BadEnvironmentKeyInToken). Maestro itself keeps APNS_KEY untouched.
  const ownKey = !!(env.PROJECTS_APNS_KEY && env.PROJECTS_APNS_KEY_ID);
  const jwt = await apnsJwt(ownKey ? { APNS_KEY: env.PROJECTS_APNS_KEY, APNS_KEY_ID: env.PROJECTS_APNS_KEY_ID, APNS_TEAM_ID: env.PROJECTS_APNS_TEAM_ID || env.APNS_TEAM_ID } : env);
  const results = [], invalid = [];
  for (const t of tokens) {
    let status = 0, reason = '', apnsId = '';
    try {
      const r = await fetch('https://api.push.apple.com/3/device/' + t, { method: 'POST',
        headers: { authorization: 'bearer ' + jwt, 'apns-topic': PROJECTS_TOPIC, 'apns-push-type': 'alert', 'apns-priority': '10', 'apns-expiration': String(Math.floor(Date.now() / 1000) + 86400) }, body: payload });
      status = r.status; apnsId = r.headers.get('apns-id') || '';
      if (!r.ok) { const txt = await r.text().catch(() => ''); try { reason = JSON.parse(txt).reason || txt.slice(0, 80); } catch (_) { reason = txt.slice(0, 80) || 'HTTP ' + r.status; } }
    } catch (e) { reason = 'network: ' + String(e && e.message || e).slice(0, 60); }
    if (/BadDeviceToken|Unregistered|DeviceTokenNotForTopic/.test(reason)) invalid.push(t);
    results.push({ token: '…' + t.slice(-8), status, reason, apns_id: apnsId });
  }
  const sent = results.filter(r => r.status === 200).length;
  // diagnostics: Apple's status codes and reasons only (no tokens, no message text)
  await diag(env, 'relay-push', { n: tokens.length, sent, invalid: invalid.length, apple: results.map(r => r.status + (r.reason ? ':' + r.reason : '')), ownKey, titleLen: aTitle.length, bodyLen: aBody.length, emptyIn, keys: Object.keys(b).join(','), tok: tokens.map(t => t.length + '…' + t.slice(-4)), push: 'alert/10/24h/' + PROJECTS_TOPIC, apnsId: results.map(r => r.apns_id), team: String(env.APNS_TEAM_ID || '').length > 0 }).catch(() => {});
  // HTTP 200 only when Apple accepted at least one; otherwise 502 with Apple's real answers
  return json({ ok: sent > 0, sent, results, invalid, invalid_tokens: invalid }, sent > 0 ? 200 : 502);
}


// ════════════════════════════════════════════════════════════════
// /public/* — what the client pages are allowed to see and do (lockdown step 1).
//   GET  /public/item?kind=proposal|workshop|contract&id=…   → {item}   (that one item only)
//   POST /public/contract-sign {id, name, dataUrl}            → updates ONLY that contract (+ studio_meta nudge)
//   GET  /public/paylink?id=…                                 → {link}
//   GET  /public/booking?token=…                              → {booking}
//   POST /public/booking-pick {token, date, time, name}       → first one wins (conditional write)
// The links clients already have keep working: the pages call these and fall back to the old direct read.
// ════════════════════════════════════════════════════════════════
const PUBLIC_KINDS = { proposal: 'proposals', workshop: 'workshops', contract: 'contracts' };
const okId = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(v);
async function pubDbGet(path) {
  const r = await fetch(FB_HOST + '/' + path + '.json');
  if (!r.ok) throw new Error('db ' + r.status);
  return r.json();
}
function findById(data, id) {
  if (!data) return { idx: -1, key: null, item: null };
  if (Array.isArray(data)) { const i = data.findIndex(x => x && x.id === id); return { idx: i, key: i >= 0 ? String(i) : null, item: i >= 0 ? data[i] : null }; }
  const k = Object.keys(data).find(k => data[k] && data[k].id === id);
  return { idx: k ? 0 : -1, key: k || null, item: k ? data[k] : null };
}
async function publicApi(request, env, url) {
  const p = url.pathname.slice('/public/'.length);
  const nostore = obj => new Response(JSON.stringify(obj), { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS } });
  try {
    if (p === 'item' && request.method === 'GET') {
      const kind = PUBLIC_KINDS[url.searchParams.get('kind')]; const id = url.searchParams.get('id');
      if (!kind || !okId(id)) return json({ error: 'bad request' }, 400);
      const f = findById(await pubDbGet('studio_data/' + kind), id);
      if (!f.item) return json({ error: 'not found' }, 404);
      return nostore({ item: f.item });
    }
    if (p === 'contract-sign' && request.method === 'POST') {
      let b; try { b = await request.json(); } catch (_) { return json({ error: 'bad json' }, 400); }
      const id = b && b.id, name = String((b && b.name) || '').trim().slice(0, 120), dataUrl = String((b && b.dataUrl) || '');
      if (!okId(id) || !name || !/^data:image\/(png|jpeg);base64,/.test(dataUrl) || dataUrl.length > 1500000) return json({ error: 'bad request' }, 400);
      const f = findById(await pubDbGet('studio_data/contracts'), id);
      if (!f.item) return json({ error: 'not found' }, 404);
      const now = Date.now();
      const patch = { signature: { dataUrl, clientName: name, signedAt: now }, status: 'signed', updatedAt: now };
      const r = await fetch(FB_HOST + '/studio_data/contracts/' + f.key + '.json', { method: 'PATCH', body: JSON.stringify(patch) });
      if (!r.ok) return json({ error: 'save failed' }, 502);
      await fetch(FB_HOST + '/studio_meta/contracts.json', { method: 'PUT', body: JSON.stringify(now) }).catch(() => {});
      return nostore({ ok: true, item: Object.assign({}, f.item, patch) });
    }
    if (p === 'paylink' && request.method === 'GET') {
      const id = url.searchParams.get('id'); if (!okId(id)) return json({ error: 'bad request' }, 400);
      const link = await pubDbGet('grow_links/' + id);
      if (!link) return json({ error: 'not found' }, 404);
      return nostore({ link });
    }
    if (p === 'booking' && request.method === 'GET') {
      const t = url.searchParams.get('token'); if (!okId(t)) return json({ error: 'bad request' }, 400);
      const booking = await pubDbGet('booking/' + t);
      if (!booking) return json({ error: 'not found' }, 404);
      return nostore({ booking });
    }
    if (p === 'booking-pick' && request.method === 'POST') {
      let b; try { b = await request.json(); } catch (_) { return json({ error: 'bad json' }, 400); }
      const t = b && b.token, name = String((b && b.name) || '').trim().slice(0, 80), date = String((b && b.date) || ''), time = String((b && b.time) || '');
      if (!okId(t) || !name || !/^[\w:./ -]{1,24}$/.test(date) || !/^[\w:./ -]{1,12}$/.test(time)) return json({ error: 'bad request' }, 400);
      const booking = await pubDbGet('booking/' + t);
      if (!booking) return json({ error: 'not found' }, 404);
      if (booking.expires && booking.expires < Date.now()) return json({ error: 'expired' }, 410);
      // first one wins: write only if "picked" is still empty (ETag condition)
      const cur = await fetch(FB_HOST + '/booking/' + t + '/picked.json', { headers: { 'X-Firebase-ETag': 'true' } });
      const etag = cur.headers.get('ETag'); const val = await cur.json().catch(() => null);
      if (val) return nostore({ ok: false, taken: true });
      const w = await fetch(FB_HOST + '/booking/' + t + '/picked.json', { method: 'PUT', headers: etag ? { 'if-match': etag } : {}, body: JSON.stringify({ date, time, name, ts: Date.now() }) });
      if (w.status === 412) return nostore({ ok: false, taken: true });
      if (!w.ok) return json({ error: 'save failed' }, 502);
      return nostore({ ok: true });
    }
    return json({ error: 'not found' }, 404);
  } catch (e) {
    return json({ error: 'server error' }, 500);
  }
}
