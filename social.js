'use strict';
// Round 160 (the owner: "make a Google Gmail and or Facebook sign in"): signing in with Google or Facebook.
//
// Works the same on phones and computers without any Google or Facebook code in the game:
//   1. the game makes a long random code (the "nonce") and opens the player's web browser at
//        /auth/google/start?nonce=...   (or /auth/facebook/start)
//      (the game first shows "I agree to the Terms and Privacy Policy and I'm 13 or older" - the start link carries agree=1)
//   2. the player signs in on Google's / Facebook's own page (the game never sees their password);
//   3. Google / Facebook send them back to /auth/google/callback here; the server checks who they are, finds their account
//      (same verified email = same account) or makes one, and keeps a sign-in key for that nonce for 10 minutes;
//   4. the game asks /auth/poll?nonce=... every couple of seconds and gets the key once (then it's gone).
// Only the game that made the nonce knows it, so only it can collect the key.
//
// Needs these set in Render (Environment): GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, FACEBOOK_APP_ID, FACEBOOK_APP_SECRET.
// PUBLIC_URL (default https://nmsd.onrender.com) is where Google / Facebook send people back to.
// A provider whose keys aren't set answers "not set up yet" instead of starting.

const crypto = require('crypto');

const PUBLIC_URL = (process.env.PUBLIC_URL || 'https://nmsd.onrender.com').replace(/\/+$/, '');
const NONCE_RE = /^[a-f0-9]{32,64}$/;
const WAIT_MS = 10 * 60 * 1000;          // a started sign-in may take this long
const KEEP_MS = 10 * 60 * 1000;          // a finished one waits this long for the game to collect it
const MAX_WAITING = 20000;

/** nonce -> {at, provider, agree, device, done: reply-or-null, error} */
const waiting = new Map();

function sweep() {
  const now = Date.now();
  for (const [n, w] of waiting) if (now - w.at > WAIT_MS + KEEP_MS) waiting.delete(n);
}

function stateSecret() {
  return process.env.AUTH_STATE_SECRET || process.env.BOARD_SECRET || process.env.BACKUP_KEY || 'nmsd-auth-state';
}

/** The "state" sent to Google / Facebook: the nonce plus a signature, so a forged callback can't claim someone's nonce. */
function signState(nonce) {
  const mac = crypto.createHmac('sha256', stateSecret()).update('auth|' + nonce).digest('hex').slice(0, 32);
  return nonce + '.' + mac;
}

function readState(s) {
  const [nonce, mac] = String(s || '').split('.');
  if (!NONCE_RE.test(nonce || '') || !mac) return '';
  const want = signState(nonce).split('.')[1];
  if (mac.length !== want.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(want))) return '';
  return nonce;
}

const PROVIDERS = {
  google: {
    name: 'Google',
    ready: () => !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
    authUrl: (state, redirect) => 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID, redirect_uri: redirect, response_type: 'code',
      scope: 'openid email profile', state, prompt: 'select_account'
    }),
    async who(code, redirect) {
      const r = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ code, client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, redirect_uri: redirect, grant_type: 'authorization_code' })
      });
      const t = await r.json();
      if (!r.ok || !t.access_token) throw new Error('google token ' + r.status);
      const u = await (await fetch('https://openidconnect.googleapis.com/v1/userinfo', { headers: { authorization: 'Bearer ' + t.access_token } })).json();
      if (!u || !u.sub) throw new Error('google userinfo');
      return { id: String(u.sub), email: u.email_verified ? String(u.email || '') : '', name: String(u.given_name || u.name || '') };
    }
  },
  facebook: {
    name: 'Facebook',
    ready: () => !!(process.env.FACEBOOK_APP_ID && process.env.FACEBOOK_APP_SECRET),
    authUrl: (state, redirect) => 'https://www.facebook.com/v19.0/dialog/oauth?' + new URLSearchParams({
      client_id: process.env.FACEBOOK_APP_ID, redirect_uri: redirect, state, scope: 'email,public_profile', response_type: 'code'
    }),
    async who(code, redirect) {
      const r = await fetch('https://graph.facebook.com/v19.0/oauth/access_token?' + new URLSearchParams({
        client_id: process.env.FACEBOOK_APP_ID, client_secret: process.env.FACEBOOK_APP_SECRET, redirect_uri: redirect, code
      }));
      const t = await r.json();
      if (!r.ok || !t.access_token) throw new Error('facebook token ' + r.status + ' ' + JSON.stringify((t && t.error) || t).slice(0, 300));
      // appsecret_proof: Facebook's own check that the call comes from this server
      const proof = crypto.createHmac('sha256', process.env.FACEBOOK_APP_SECRET).update(t.access_token).digest('hex');
      const u = await (await fetch('https://graph.facebook.com/v19.0/me?' + new URLSearchParams({ fields: 'id,first_name,email', access_token: t.access_token, appsecret_proof: proof }))).json();
      if (!u || !u.id) throw new Error('facebook me ' + JSON.stringify((u && u.error) || u).slice(0, 300));
      return { id: String(u.id), email: String(u.email || ''), name: String(u.first_name || '') };
    }
  }
};

function page(res, status, title, text) {
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
  res.end(`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>${esc(title)}</title>` +
    `<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#141022;color:#f3eefc;font:17px/1.5 system-ui,sans-serif;text-align:center">` +
    `<div style="max-width:420px;padding:24px"><div style="font-size:44px">&#127769;</div><h1 style="font-size:22px">${esc(title)}</h1><p>${esc(text)}</p></div></body>`);
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
  res.end(JSON.stringify(body));
}

/**
 * Routes: /auth/{google|facebook}/start, /auth/{google|facebook}/callback, /auth/poll, /auth/providers.
 * api (from players.js): socialSignIn({provider, id, email, name, device, agree}) -> reply {ok, username, email, uid, token, ...}
 * or {ok:false, message}; limited(key, max, ms); ipOf(req); isReady().
 */
function handle(req, res, api) {
  const url = new URL(req.url, 'http://x');
  const parts = url.pathname.split('/').filter(Boolean);   // ['auth', 'google', 'start']
  const ip = api.ipOf(req);

  if (parts[1] === 'providers') {
    return json(res, 200, { ok: true, google: PROVIDERS.google.ready(), facebook: PROVIDERS.facebook.ready() });
  }

  if (parts[1] === 'poll') {
    if (api.limited('authpoll|' + ip, 240, 60000)) return json(res, 429, { ok: false, message: 'Slow down a little.' });
    const nonce = url.searchParams.get('nonce') || '';
    const w = NONCE_RE.test(nonce) ? waiting.get(nonce) : null;
    if (!w) return json(res, 404, { ok: false, gone: true, message: 'That sign-in ran out - try again.' });
    if (w.error) { waiting.delete(nonce); return json(res, 200, { ok: false, done: true, message: w.error }); }
    if (!w.done) return json(res, 200, { ok: false, pending: true });
    waiting.delete(nonce);   // collected once, then gone
    return json(res, 200, Object.assign({ done: true }, w.done));
  }

  const provider = PROVIDERS[parts[1]];
  if (!provider) return json(res, 404, { ok: false });
  const redirect = `${PUBLIC_URL}/auth/${parts[1]}/callback`;

  if (parts[2] === 'start') {
    if (!provider.ready()) return page(res, 503, `${provider.name} sign-in isn't set up yet`, 'Please go back to the game and use your username and password for now.');
    if (api.limited('authstart|' + ip, 60, 3600000)) return page(res, 429, 'Too many tries', 'Wait a little while and try again.');
    const nonce = url.searchParams.get('nonce') || '';
    if (!NONCE_RE.test(nonce)) return page(res, 400, 'Something went wrong', 'Please go back to the game and tap the button again.');
    sweep();
    if (waiting.size >= MAX_WAITING) return page(res, 503, 'Busy right now', 'Please try again in a minute.');
    if (!waiting.has(nonce)) {
      waiting.set(nonce, { at: Date.now(), provider: parts[1], agree: url.searchParams.get('agree') === '1',
        device: String(url.searchParams.get('device') || '').slice(0, 80), done: null, error: '' });
    }
    res.writeHead(302, { location: provider.authUrl(signState(nonce), redirect), 'cache-control': 'no-store' });
    return res.end();
  }

  if (parts[2] === 'callback') {
    const nonce = readState(url.searchParams.get('state'));
    const w = nonce ? waiting.get(nonce) : null;
    if (!w || w.provider !== parts[1] || Date.now() - w.at > WAIT_MS) return page(res, 400, 'That sign-in ran out', 'Please go back to the game and tap the button again.');
    if (url.searchParams.get('error') || !url.searchParams.get('code')) {
      w.error = `${provider.name} sign-in was cancelled.`;
      return page(res, 200, 'Sign-in cancelled', 'You can close this page and go back to the game.');
    }
    if (!api.isReady()) return page(res, 503, 'The server is starting up', 'Please wait a few seconds and refresh this page.');
    provider.who(url.searchParams.get('code'), redirect)
      .then(person => api.socialSignIn({ provider: parts[1], id: person.id, email: person.email, name: person.name, device: w.device, agree: w.agree }))
      .then(reply => {
        if (!reply || !reply.ok) {
          w.error = (reply && reply.message) || "Couldn't sign you in - try again.";
          return page(res, 200, "Couldn't sign you in", w.error);
        }
        w.done = reply;
        w.at = Date.now();
        if (reply.needsUsername) return page(res, 200, 'Almost there!', 'Go back to the game to pick your username. You can close this page.');
        return page(res, 200, `You're signed in, ${reply.username}!`, 'Go back to the game - it carries on by itself. You can close this page.');
      })
      .catch(err => {
        console.error('social', parts[1], err && err.message);
        w.error = `${provider.name} didn't answer - try again in a minute.`;
        page(res, 502, 'Something went wrong', w.error);
      });
    return;
  }

  return json(res, 404, { ok: false });
}

module.exports = { handle, _test: { signState, readState, waiting, PROVIDERS } };
