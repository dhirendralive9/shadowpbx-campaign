#!/usr/bin/env node
'use strict';
/**
 * ShadowPBX Campaign Module — web UI.
 * Login uses ARI_USER / ARI_PASS from .env.
 */
require('dotenv').config();
const path = require('path');
const os = require('os');
const express = require('express');
const session = require('express-session');
const multer = require('multer');
const { exec } = require('child_process');

const store = require('./services/settings');
const asterisk = require('./services/asterisk');
const audio = require('./services/audio');
const leads = require('./services/leads');
const campaigns = require('./services/campaigns');
const testcall = require('./services/testcall');
const ivr = require('./services/ivr');
const dialer = require('./services/dialer');
const calls = require('./services/calls');
const agents = require('./services/agents');
const inbound = require('./services/inbound');
const voicemail = require('./services/voicemail');
const firewall = require('./services/firewall');

// swagger-client (inside ari-client) throws from a callback when ARI cannot be
// read, which no promise can catch. Losing the whole UI -- and every login
// session with it -- over a diagnosable ARI problem is the wrong trade, so log
// that one specific failure and keep serving. Anything else still kills the
// process, so real bugs are not hidden.
process.on('uncaughtException', (err) => {
  const msg = String((err && err.message) || err);
  if (/Can't read swagger JSON/i.test(msg)) {
    console.error(`[ari] ${msg} -- ARI is not reachable; the test call will report it.`);
    return;
  }
  console.error(err);
  process.exit(1);
});

const PORT = parseInt(process.env.PORT, 10) || 3000;
const ARI_USER = process.env.ARI_USER || 'campaign';
const ARI_PASS = process.env.ARI_PASS;

if (!ARI_PASS || ARI_PASS === 'CHANGE_ME_long_random') {
  console.error('ARI_PASS is not set in .env — it is also the UI login password. Refusing to start.');
  process.exit(1);
}

const crypto = require('crypto');
const fs = require('fs');

/**
 * The key that signs session cookies.
 *
 * It fell back to ARI_PASS, which is also the UI login password: one value
 * protecting the login, the cookie signature and ARI at once, so anyone who
 * ever learned the password could mint sessions offline and rotating it meant
 * rotating everything. Now it is SESSION_SECRET if set, otherwise a random
 * key generated once and kept on disk with owner-only permissions.
 */
function sessionSecret() {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 32) {
    return process.env.SESSION_SECRET;
  }
  const file = path.join(__dirname, '../data/.session-secret');
  try {
    const v = fs.readFileSync(file, 'utf8').trim();
    if (v.length >= 32) return v;
  } catch (e) { /* first run */ }
  const v = crypto.randomBytes(48).toString('hex');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, v, { mode: 0o600 });
  return v;
}

const app = express();
app.disable('x-powered-by');
// Behind a TLS-terminating proxy, set TRUST_PROXY=1 so secure cookies and
// client IPs (used by the login limiter) are read correctly.
if (process.env.TRUST_PROXY) app.set('trust proxy', 1);

app.use((req, res, next) => {
  // Clickjacking: nothing here should ever be framed.
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});

/**
 * Refuse state-changing requests that come from another site.
 *
 * SameSite=Lax already withholds the cookie from cross-site POSTs, but it is
 * one setting and browsers have differed on it; this is a second, independent
 * check. A browser always sends Origin on a POST, and Referer when Origin is
 * absent; if either is present it must be this host.
 */
app.use((req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const src = req.get('origin') || req.get('referer');
  if (!src) return next();                       // curl, scripts, older clients
  let host;
  try { host = new URL(src).host; } catch (e) { host = ''; }
  if (host && host === req.get('host')) return next();
  res.status(403).send('Cross-site request refused');
});

app.set('view engine', 'ejs');

/**
 * JSON for embedding inside a <script> block.
 *
 * Views did `<%- JSON.stringify(x) %>` in a dozen places. JSON.stringify does
 * not escape `</script>`, so any value containing it closes the block and
 * whatever follows runs as page script. In /leads/:id that value was the
 * search box -- straight from the query string -- which made it a link that
 * ran script as the logged-in admin. Escaping <, > and & (and the two line
 * separators JavaScript treats as newlines) keeps the JSON identical in
 * meaning and inert as markup.
 */
app.locals.safeJson = (v) => JSON.stringify(v === undefined ? null : v)
  .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
  .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
app.set('views', path.join(__dirname, 'views'));
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use('/css', express.static(path.join(__dirname, 'public/css')));
const sessionMw = session({
  secret: sessionSecret(),
  name: 'spc.sid',
  resave: false,
  saveUninitialized: false,
  // COOKIE_SECURE=1 once this is served over HTTPS. It cannot be on by
  // default: on plain HTTP the browser would drop the cookie and nobody could
  // log in.
  cookie: { httpOnly: true, sameSite: 'lax', secure: !!process.env.COOKIE_SECURE,
            maxAge: 12 * 3600 * 1000 },
});
app.use(sessionMw);

// Login captcha (off unless LOGIN_CAPTCHA=on). Mounted before every
// auth-protected route: the login page needs it before anyone is signed in.
const captcha = require('./services/captcha');
app.locals.captchaOn = captcha.mount(app);
if (app.locals.captchaOn) console.log('Login captcha: on (Cap, proof-of-work, served locally)');

const upload = multer({
  dest: os.tmpdir(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

const auth = (req, res, next) =>
  req.session && req.session.user ? next() : res.redirect('/login');

// Shared template vars so every page renders the same chrome.
function base(req, extra = {}) {
  const s = store.load();
  return {
    user: req.session.user, role: 'admin',
    settings: s, missing: store.validate(s),
    flash: req.query.msg || null, flashErr: req.query.err || null,
    providers: require('./services/providers').PROVIDERS,
    ...extra,
  };
}
const back = (to, r) =>
  `${to}?${r.ok ? 'msg' : 'err'}=${encodeURIComponent(r.message || r.error || '')}`;

/**
 * Where a campaign action should land: back on the page it was pressed on.
 * The form says which page by NAME, never by URL, so this cannot be turned
 * into an open redirect; the id comes from the route, which already matched.
 */
const CAMPAIGN_RETURN = { live: (id) => `/campaigns/${encodeURIComponent(id)}/live` };
const campaignReturn = (req) => {
  const to = CAMPAIGN_RETURN[(req.body && req.body.return) || ''];
  return to ? to(req.params.id) : '/campaigns';
};

// ---------------------------------------------------------------- auth
app.get('/login', (req, res) => res.render('login', { error: null }));
/**
 * Login.
 *
 * - Compared in constant time, so response timing does not leak how much of
 *   a guess was right.
 * - Rate limited per client IP. The UI listens on a public address and the
 *   old 400ms delay only slowed one request at a time; a client firing
 *   requests in parallel was not slowed at all.
 * - The session id is regenerated on success, so an id planted before login
 *   (session fixation) is worthless afterwards.
 */
const loginFails = new Map();                    // ip -> { n, until }
const LOGIN_MAX = 8, LOGIN_WINDOW_MS = 15 * 60 * 1000;
function sameSecret(a, b) {
  const x = crypto.createHash('sha256').update(String(a || '')).digest();
  const y = crypto.createHash('sha256').update(String(b || '')).digest();
  return crypto.timingSafeEqual(x, y);
}
function noteLoginFailure(ip) {
  const now = Date.now();
  const rec = loginFails.get(ip);
  const n = rec && rec.until > now ? rec.n + 1 : 1;
  loginFails.set(ip, { n, until: now + LOGIN_WINDOW_MS });
  if (loginFails.size > 10000) loginFails.clear();  // bounded under a flood
}
app.post('/login', async (req, res) => {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  const rec = loginFails.get(ip);
  if (rec && rec.until > now && rec.n >= LOGIN_MAX) {
    const mins = Math.ceil((rec.until - now) / 60000);
    return res.status(429).render('login',
      { error: `Too many failed attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}.` });
  }
  // The captcha is checked before the password, so a client that has not done
  // the work never gets a password guess at all. A failed check counts toward
  // the lockout too: a bot replaying junk tokens is locked out like any other.
  const human = await captcha.verify(req.body['cap-token']);
  if (!human.ok) {
    noteLoginFailure(ip);
    return res.status(401).render('login', { error: human.error });
  }
  const okUser = sameSecret(req.body.username, ARI_USER);
  const okPass = sameSecret(req.body.password, ARI_PASS);
  if (okUser && okPass) {
    loginFails.delete(ip);
    return req.session.regenerate((err) => {
      if (err) return res.status(500).render('login', { error: 'Could not start a session' });
      req.session.user = ARI_USER;
      res.redirect('/');
    });
  }
  noteLoginFailure(ip);
  setTimeout(() => res.status(401).render('login', { error: 'Invalid credentials' }), 400);
});
app.post('/logout', (req, res) => req.session.destroy(() => res.redirect('/login')));
app.get('/logout', (req, res) => req.session.destroy(() => res.redirect('/login')));

// ---------------------------------------------------------------- pages
app.get('/', auth, (req, res) =>
  res.render('dashboard', base(req, { active: 'dashboard' })));

app.get('/trunks', auth, (req, res) =>
  res.render('trunks', base(req, { active: 'trunks', sub: 'trunks', sounds: audio.list() })));

app.get('/servers', auth, (req, res) =>
  res.render('servers', base(req, { active: 'servers', sub: 'servers', sounds: audio.list() })));

app.get('/audio', auth, async (req, res) =>
  res.render('audio', base(req, {
    active: 'audio', sub: 'audio',
    files: audio.list(), hasSox: await audio.haveSox(),
    // A sound referenced anywhere in any IVR flow is in use; the old check
    // only knew about one default greeting.
    inUse: new Set(ivr.list().flatMap((f) => [
      f.greetingAudio, f.invalidAudio, f.noInputAudio, f.exitAudio, f.voicemailAudio,
      ...f.keys.flatMap((k) => [k.audio, k.holdAudio]),
    ]).concat(inbound.list().flatMap((r) => [r.holdAudio, r.voicemailAudio, r.closedAudio]))
      .filter(Boolean)),
  })));

app.get('/ivr', auth, (req, res) =>
  res.render('ivr', base(req, {
    active: 'ivr', sub: 'ivr',
    files: audio.list(), flows: ivr.list(), actions: ivr.ACTIONS,
    editing: req.query.edit ? ivr.get(req.query.edit) : null,
  })));

app.get('/leads', auth, (req, res) =>
  res.render('leads', base(req, { active: 'leads', lists: leads.list(), countries: leads.COUNTRIES })));

app.get('/leads/:id', auth, (req, res) => {
  const l = leads.get(req.params.id);
  if (!l) return res.redirect('/leads?err=' + encodeURIComponent('List not found'));
  const p = leads.page(l.id, {
    page: req.query.page, per: req.query.per,
    status: req.query.status || '', q: req.query.q || '',
  });
  res.render('lead-detail', base(req, {
    active: 'leads', list: l, pager: p, rows: p.rows,
    stats: leads.stats(l.id), counts: leads.statusCounts(l.id),
    countries: leads.COUNTRIES,
    filter: { status: req.query.status || '', q: req.query.q || '' },
  }));
});

/**
 * Download a lead list with its live status.
 *
 * Streamed, because a list here already runs to 200,000 rows. `?status=` can
 * narrow it, so pulling just the transferred or opted-out numbers back out is
 * one click rather than a filter-then-export dance.
 */
app.get('/leads/:id/export.csv', auth, (req, res) => {
  const l = leads.get(req.params.id);
  if (!l) return res.status(404).send('No such list');
  const status = req.query.status || '';
  const slug = String(l.name || 'leads').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '');
  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition',
    `attachment; filename="${slug}${status ? '-' + status : ''}-${stamp}.csv"`);
  try {
    leads.writeCsv(l.id, res, { status });
    res.end();
  } catch (e) {
    // Headers are already out by this point, so there is no status code left
    // to send; end the file rather than leaving the download hanging.
    console.error(`[export ${l.id}] ${e.message}`);
    res.end();
  }
});

/**
 * The same page as JSON, so the table can refresh itself while a campaign
 * runs. Without it the statuses on screen are whatever they were when the
 * page was opened, which is actively misleading during a live run.
 */
app.get('/api/leads/:id/rows', auth, (req, res) => {
  const l = leads.get(req.params.id);
  if (!l) return res.status(404).json({ ok: false, error: 'No such list' });
  try {
    const p = leads.page(l.id, {
      page: req.query.page, per: req.query.per,
      status: req.query.status || '', q: req.query.q || '',
    });
    res.json({ ok: true, ...p, stats: leads.stats(l.id), counts: leads.statusCounts(l.id) });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/campaigns', auth, (req, res) =>
  res.render('campaigns', base(req, {
    active: 'campaigns', campaigns: campaigns.list(),
    lists: leads.list(), files: audio.list(),
    notes: Object.fromEntries(campaigns.list().map((c) => [c.id, dialer.note(c.id)])),
  })));

app.get('/campaigns/new', auth, (req, res) =>
  res.render('campaign-edit', base(req, {
    active: 'campaigns', campaign: null,
    lists: leads.list(), files: audio.list(), flows: ivr.list(), actions: ivr.ACTIONS,
    defaults: { ivr: campaigns.DEFAULT_IVR, pacing: campaigns.DEFAULT_PACING },
  })));

app.get('/campaigns/:id', auth, (req, res) => {
  const c = campaigns.get(req.params.id);
  if (!c) return res.redirect('/campaigns?err=' + encodeURIComponent('Campaign not found'));
  res.render('campaign-edit', base(req, {
    active: 'campaigns', campaign: c,
    lists: leads.list(), files: audio.list(), flows: ivr.list(), actions: ivr.ACTIONS,
    defaults: { ivr: campaigns.DEFAULT_IVR, pacing: campaigns.DEFAULT_PACING },
  }));
});

// ---------------------------------------------------------------- leads
app.post('/leads/create', auth, (req, res) => {
  const cc = (req.body.country || '').split('|');
  const rec = leads.create({ name: req.body.name, country: cc[1] || '', dialCode: cc[0] || '' });
  res.redirect('/leads/' + rec.id + '?msg=' + encodeURIComponent('List created — now upload a CSV.'));
});

app.post('/leads/:id/upload', auth, upload.single('file'), (req, res) => {
  const l = leads.get(req.params.id);
  if (!l) return res.redirect('/leads?err=' + encodeURIComponent('List not found'));
  if (!req.file) return res.redirect('/leads/' + l.id + '?err=' + encodeURIComponent('No file selected'));
  let text = '';
  try { text = require('fs').readFileSync(req.file.path, 'utf8'); }
  catch (e) { return res.redirect('/leads/' + l.id + '?err=' + encodeURIComponent(e.message)); }
  finally { try { require('fs').unlinkSync(req.file.path); } catch (e) {} }

  const r = leads.importCSV(l.id, text, { dialCode: l.dialCode });
  if (!r.ok) return res.redirect('/leads/' + l.id + '?err=' + encodeURIComponent(r.error));
  const d = r.detected;
  // Same four counts for both formats, so an import can be reconciled against
  // whatever produced the file: lines read in, and where each one went.
  const counts = `Read ${r.read} line${r.read === 1 ? '' : 's'} — `
    + `imported ${r.imported}, ${r.dupes} duplicate${r.dupes === 1 ? '' : 's'}, `
    + `${r.invalid} invalid. List now holds ${r.total}.`;
  const how = d.format === 'numbers'
    ? ` Plain number list: one number per line, country code ${l.dialCode} applied where missing.`
    : ` CSV: phone column "${d.phone}"${d.name ? `, name "${d.name}"` : ''}`
      + `${d.prefix ? `, prefix "${d.prefix}"` : `, country code ${l.dialCode} applied`}.`;
  res.redirect('/leads/' + l.id + '?msg=' + encodeURIComponent(counts + how));
});

app.post('/leads/:id/update', auth, (req, res) => {
  const cc = (req.body.country || '').split('|');
  leads.update(req.params.id, { name: req.body.name, country: cc[1], dialCode: cc[0] });
  res.redirect('/leads/' + req.params.id + '?msg=' + encodeURIComponent('List updated.'));
});

app.post('/leads/:id/delete', auth, (req, res) => {
  leads.remove(req.params.id);
  res.redirect('/leads?msg=' + encodeURIComponent('List deleted.'));
});

// ---------------------------------------------------------------- campaigns
app.post('/campaigns/save', auth, (req, res) => {
  campaigns.save(req.body);
  res.redirect('/campaigns?msg=' + encodeURIComponent('Campaign saved.'));
});

app.post('/campaigns/:id/start', auth, async (req, res) => {
  const r = dialer.start(req.params.id);
  if (!r.ok) return res.redirect(back(campaignReturn(req), r));
  // The first calls fail (or not) within moments. Look before answering, so
  // the page never says "running" over a campaign that has already paused.
  await new Promise((done) => setTimeout(done, 1500));
  const now = campaigns.get(req.params.id);
  if (now && now.status !== 'running') {
    return res.redirect(back(campaignReturn(req),
      { ok: false, error: dialer.note(req.params.id) || `Campaign is ${now.status}.` }));
  }
  res.redirect(back(campaignReturn(req), { ok: true, message: r.message }));
});
app.post('/campaigns/:id/pause', auth, (req, res) => {
  const r = dialer.pause(req.params.id);
  res.redirect(back(campaignReturn(req), r));
});
app.post('/campaigns/:id/stop', auth, async (req, res) => {
  const r = await dialer.stop(req.params.id);
  res.redirect(back(campaignReturn(req), r));
});

/** Live counters for the campaign dashboard. */
app.get('/api/campaigns/:id/live', auth, (req, res) => {
  const c = campaigns.get(req.params.id);
  if (!c) return res.status(404).json({ ok: false, error: 'No such campaign' });
  // Polled every two seconds while a campaign runs. A throw here leaves every
  // counter on the dashboard showing a dash with no explanation, which looks
  // exactly like a campaign that has silently stopped dialling.
  try {
    res.json({
      ok: true,
      ...dialer.status(req.params.id),
      // A rolling tail of what just happened. Live counters say how many calls
      // are up; this says which numbers and how they ended, which is what
      // someone watching a campaign actually wants to see.
      recent: calls.recent(req.params.id, 15).map((r) => ({
        phone: r.phone, outcome: r.outcome, label: r.outcomeLabel,
        at: r.at, seconds: r.talkSeconds, result: r.result,
      })),
    });
  } catch (e) {
    console.error(`[live ${req.params.id}] ${e.stack || e.message}`);
    res.status(500).json({ ok: false, error: e.message });
  }
});

/**
 * Live dashboard for ONE campaign.
 *
 * The list page used to stack a full live panel per campaign, which stopped
 * being readable at two and polled every one of them whether or not anyone
 * was looking. Watching a campaign is its own screen.
 */
app.get('/campaigns/:id/live', auth, (req, res) => {
  const c = campaigns.get(req.params.id);
  if (!c) return res.redirect('/campaigns?err=' + encodeURIComponent('Campaign not found'));
  const s = store.load();
  res.render('campaign-live', base(req, {
    active: 'campaigns', campaign: c,
    trunk: (s.trunks || []).find((t) => t.id === c.trunkId) || null,
    server: (s.servers || []).find((v) => v.id === c.serverId) || null,
    list: leads.list().find((l) => l.id === c.leadListId) || null,
  }));
});

/**
 * Per-call report for one campaign.
 *
 * Defaults to today. The date inputs are the whole filter -- a campaign that
 * ran for three weeks should not dump three weeks into the browser because
 * someone clicked "Report".
 */
app.get('/campaigns/:id/report', auth, (req, res) => {
  const c = campaigns.get(req.params.id);
  if (!c) return res.redirect('/campaigns?err=' + encodeURIComponent('Campaign not found'));
  const available = calls.days(c.id);
  const from = req.query.from || available[0] || calls.todayStr();
  const to = req.query.to || from;
  const rows = calls.read(c.id, {
    from, to, outcome: req.query.outcome || '', phone: req.query.phone || '', limit: 2000,
  });
  res.render('campaign-report', base(req, {
    active: 'campaigns', campaign: c, rows, available,
    summary: calls.summary(rows), outcomes: calls.OUTCOMES,
    filter: { from, to, outcome: req.query.outcome || '', phone: req.query.phone || '' },
    // The table is capped so a huge day cannot hang the browser; the CSV is
    // not, so there is always a way to get everything.
    capped: rows.length >= 2000,
  }));
});

app.get('/campaigns/:id/report.csv', auth, (req, res) => {
  const c = campaigns.get(req.params.id);
  if (!c) return res.status(404).send('No such campaign');
  const from = req.query.from || '';
  const to = req.query.to || '';
  const rows = calls.read(c.id, {
    from, to, outcome: req.query.outcome || '', phone: req.query.phone || '',
  });
  const slug = String(c.name || 'campaign').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '');
  const span = from === to ? (from || 'all') : `${from || 'start'}_${to || 'end'}`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${slug}-${span}.csv"`);
  res.send(calls.toCsv(rows));
});

app.post('/campaigns/:id/delete', auth, (req, res) => {
  campaigns.remove(req.params.id);
  res.redirect('/campaigns?msg=' + encodeURIComponent('Campaign deleted.'));
});

// ---------------------------------------------------------------- trunks
/**
 * Flag trunk settings that cannot work, rather than writing a config that
 * fails silently. "Register" with no password is the one that cost real time:
 * Asterisk refuses the registration object, `pjsip show registrations` reports
 * nothing at all, and the UI shows an empty status forever with no error
 * anywhere. An IP-authenticated trunk with no caller ID is the other: From
 * falls back to the account name and the provider answers 403 on the INVITE,
 * long after the trunk itself looks healthy.
 */
function trunkWarnings(t) {
  if (!t) return [];
  const w = [];
  if (t.register && !t.pass) {
    w.push('registration needs a password — if this provider authenticates by IP, untick "Register with the provider"');
  }
  if (!t.register && !t.callerId) {
    w.push('no caller ID, so calls will present the account name in From; IP-authenticated providers usually reject that with a 403');
  }
  return w;
}

app.post('/trunks/save', auth, async (req, res) => {
  const s = store.saveTrunk(req.body);
  if (s && s.ok === false) return res.redirect(back('/trunks', s));
  const r = await asterisk.applySettings(s);
  if (!r.ok) return res.redirect(back('/trunks', r));
  const saved = (s.trunks || []).find((t) => t.name === (req.body.name || '').trim())
    || (s.trunks || [])[s.trunks.length - 1];
  const warn = trunkWarnings(saved);
  // Keep the provider's SIP sources open, if that was asked for.
  let fw = '';
  if (s.firewall && s.firewall.autoTrunks) {
    const f = await firewall.applySuggestions(s, fwCtx(req), 'SIP').catch((e) => ({ error: e.message }));
    if (f.added && f.added.length) fw = ` Firewall: ${f.message}`;
    if (f.error) fw += ` Firewall: ${f.error}`;
  }
  res.redirect(back('/trunks', {
    ok: true,
    message: 'Trunk saved. PJSIP reloaded.' + (warn.length ? ` Check: ${warn.join('; ')}.` : '') + fw,
  }));
});
app.post('/trunks/:id/activate', auth, async (req, res) => {
  const s = store.setActiveTrunk(req.params.id);
  await asterisk.applySettings(s);
  res.redirect('/trunks?msg=' + encodeURIComponent('Active trunk switched.'));
});
app.post('/trunks/:id/delete', auth, async (req, res) => {
  const s = store.deleteTrunk(req.params.id);
  await asterisk.applySettings(s);
  res.redirect('/trunks?msg=' + encodeURIComponent('Trunk deleted.'));
});

// ---------------------------------------------------------------- servers
app.post('/servers/save', auth, async (req, res) => {
  const s = store.saveServer(req.body);
  if (s && s.ok === false) return res.redirect(back('/servers', s));
  agents.sync(s);
  const r = await asterisk.applySettings(s);
  if (!r.ok) return res.redirect(back('/servers', r));
  const sv = (s.servers || []).find((x) => x.name === (req.body.name || '').trim())
    || (s.servers || [])[s.servers.length - 1];
  res.redirect(back('/servers', {
    ok: true,
    message: `Server saved. Add ${sv && sv.routeNumber} as an inbound route on `
      + 'this PBX, pointing at the ring group or queue that serves this campaign.',
  }));
});

app.post('/servers/:id/regenerate-route', auth, async (req, res) => {
  const s = store.regenerateRoute(req.params.id);
  const sv = (s.servers || []).find((x) => x.id === req.params.id);
  await asterisk.applySettings(s);
  res.redirect(back('/servers', {
    ok: true,
    message: `New route number ${sv && sv.routeNumber}. The old one stops working `
      + 'as soon as you repoint the inbound route on the PBX.',
  }));
});
app.post('/servers/:id/activate', auth, async (req, res) => {
  const s = store.setActiveServer(req.params.id);
  agents.sync(s);
  await asterisk.applySettings(s);
  res.redirect('/servers?msg=' + encodeURIComponent('Active server switched.'));
});
app.post('/servers/:id/delete', auth, async (req, res) => {
  const s = store.deleteServer(req.params.id);
  agents.sync(s);
  await asterisk.applySettings(s);
  res.redirect('/servers?msg=' + encodeURIComponent('Server deleted.'));
});

// ---------------------------------------------------------------- audio
app.post('/audio/upload', auth, upload.single('file'), async (req, res) => {
  if (!req.file) return res.redirect('/audio?err=' + encodeURIComponent('No file selected'));
  const name = (req.body.name || '').trim() || req.file.originalname.replace(/\.[^.]+$/, '');
  const r = await audio.convert(req.file.path, name);
  res.redirect(back('/audio', r.ok
    ? { ok: true, message: `Uploaded and converted to 8kHz mono: ${r.name}` } : r));
});
app.post('/audio/rename', auth, (req, res) =>
  res.redirect(back('/audio', (() => {
    const r = audio.rename(req.body.file, req.body.name);
    return r.ok ? { ok: true, message: `Renamed to ${r.name}` } : r;
  })())));
app.post('/audio/:file/delete', auth, (req, res) =>
  res.redirect(back('/audio', (() => {
    const r = audio.remove(req.params.file);
    return r.ok ? { ok: true, message: 'Deleted.' } : r;
  })())));
app.get('/audio/:file/play', auth, (req, res) => {
  const p = audio.filePath(req.params.file);
  if (!p) return res.status(404).send('not found');
  res.type('audio/wav').sendFile(p);
});

// ------------------------------------------------------------ inbound
/**
 * The address a provider should send this server's numbers to.
 *
 * SIP needs the real public IP, not the web UI's hostname (which may sit
 * behind Cloudflare and never carry a SIP packet). PUBLIC_IP wins when set;
 * otherwise the first public IPv4 on the box, which on a VPS is the one.
 */
function publicIp() {
  if (process.env.PUBLIC_IP) return process.env.PUBLIC_IP;
  const priv = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal && !priv.test(a.address)) return a.address;
    }
  }
  return '';
}

/** Filters for the CDR, from the query string, shapes checked. */
function cdrFilters(q) {
  const periods = ['today', 'yesterday', 'this-week', 'last-week', 'this-month', 'last-month', 'date', 'range', 'all'];
  const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '');
  return {
    period: periods.includes(q.period) ? q.period : 'today',
    from: day(q.from), to: day(q.to),
    route: q.route === 'unmatched' || inbound.get(String(q.route || '')) ? String(q.route) : '',
    status: inbound.STATUS[q.status] ? q.status : '',
    server: (store.load().servers || []).some((v) => v.id === q.server) ? String(q.server) : '',
    q: String(q.q || '').replace(/[^\d]/g, '').slice(0, 20),
  };
}
/** cdr() also needs the server's name, for records made before serverId was stored. */
function cdrQuery(f) {
  const sv = (store.load().servers || []).find((v) => v.id === f.server);
  return { ...f, serverName: sv ? sv.name : '' };
}

/** Everything the dashboard shows, also served as JSON for its refresh. */
async function inboundLive() {
  const today = inbound.cdr({ period: 'today' }).rows;
  return {
    at: new Date().toISOString(),
    calls: inbound.liveCalls(),
    today: inbound.summarize(today),
    routes: inbound.routesLive(today),
    asterisk: await asterisk.liveInfo().catch(() => ({ running: false })),
    // Tail-read of each route's newest log file: cheap enough to poll.
    recent: inbound.recentCalls(15).map((r) => ({ ...r, status: inbound.statusOf(r.outcome) })),
    unheard: voicemail.unheard(),
  };
}

app.get('/inbound', auth, async (req, res) => {
  // Links from before the sub-tabs existed.
  if (req.query.edit) return res.redirect(`/inbound/routes?edit=${encodeURIComponent(req.query.edit)}#form`);
  if (req.query.rule) return res.redirect(`/inbound/cdr?route=${encodeURIComponent(req.query.rule)}&period=this-month`);
  res.render('inbound-dashboard', base(req, { active: 'inbound', sub: 'dashboard', live: await inboundLive() }));
});
app.get('/api/inbound/live', auth, async (req, res) => {
  try { res.json({ ok: true, ...(await inboundLive()) }); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.get('/inbound/cdr', auth, (req, res) => {
  const f = cdrFilters(req.query);
  const { rows, from, to } = inbound.cdr(cdrQuery(f));
  const per = 100;
  const pages = Math.max(1, Math.ceil(rows.length / per));
  const page = Math.min(pages, Math.max(1, parseInt(req.query.page, 10) || 1));
  res.render('inbound-cdr', base(req, {
    active: 'inbound', sub: 'cdr', f, from, to,
    rows: rows.slice((page - 1) * per, page * per), total: rows.length, page, pages,
    summary: inbound.summarize(rows), rules: inbound.list(), statuses: inbound.STATUS,
    query: new URLSearchParams(Object.entries(f).filter(([, v]) => v)).toString(),
  }));
});
app.get('/inbound/cdr.csv', auth, (req, res) => {
  const f = cdrFilters(req.query);
  const { rows, from, to } = inbound.cdr(cdrQuery(f));
  const span = from ? (from === to ? from : `${from}_${to}`) : 'all';
  res.type('text/csv').attachment(`inbound-calls-${span}.csv`).send(calls.toCsv(rows));
});

app.get('/inbound/routes', auth, (req, res) => {
  const rules = inbound.list();
  res.render('inbound', base(req, {
    active: 'inbound', sub: 'routes',
    rules, flows: ivr.list(), files: audio.list(),
    editing: req.query.edit ? inbound.get(req.query.edit) : null,
    live: inbound.liveCounts(), sipIp: publicIp(),
    open: Object.fromEntries(rules.map((r) => [r.id, inbound.isOpen(r)])),
    usage: (() => {
      const s = store.load(), servers = {};
      for (const sv of s.servers || []) { const i = inbound.serverInfo(s, sv.id); if (i) servers[sv.id] = i; }
      return Object.fromEntries(rules.filter((r) => r.action === 'fastlane')
        .map((r) => [r.id, inbound.fastlaneUsage(r, servers)]));
    })(),
  }));
});
app.post('/inbound/save', auth, async (req, res) => {
  const r = inbound.save(req.body);
  if (!r.ok && req.body.id) {
    return res.redirect(`/inbound/routes?edit=${encodeURIComponent(req.body.id)}&err=${encodeURIComponent(r.error)}`);
  }
  if (!r.ok) return res.redirect(back('/inbound/routes', r));
  // The provider IPs on this number become Asterisk's to accept...
  const a = await asterisk.applySettings(store.load());
  let msg = r.message + (a.ok ? ' Asterisk will accept calls from its provider IPs.' : ` ${a.message}`);
  // ...and the firewall's to let through, when it is on.
  if (r.sources && r.sources.length) {
    const f = await firewall.openSources(r.sources, (req.body.name || 'inbound').trim(), fwCtx(req))
      .catch((e) => ({ added: [], failed: [e.message] }));
    if (f.added.length) msg += ` Firewall opened for ${f.added.join(', ')}.`;
    if (f.failed.length) msg += ` Firewall could not open: ${f.failed.join('; ')}.`;
  }
  res.redirect(back('/inbound/routes', { ok: true, message: msg }));
});
app.post('/inbound/:id/enable', auth, (req, res) =>
  res.redirect(back('/inbound/routes', inbound.setEnabled(req.params.id, true))));
app.post('/inbound/:id/disable', auth, (req, res) =>
  res.redirect(back('/inbound/routes', inbound.setEnabled(req.params.id, false))));
app.post('/inbound/:id/delete', auth, async (req, res) => {
  const r = inbound.remove(req.params.id);
  // Its IPs leave Asterisk's accept list (unless another number uses them).
  // Firewall rules are left alone: another number or trunk may rely on them.
  if (r.ok) await asterisk.applySettings(store.load()).catch(() => {});
  res.redirect(back('/inbound/routes', r));
});
app.get('/inbound/:id/calls.csv', auth, (req, res) => {
  const id = req.params.id === 'unmatched' ? null : req.params.id;
  if (id && !inbound.get(id)) return res.status(404).send('not found');
  const rows = calls.read(inbound.logId(id), {});
  res.type('text/csv').attachment(`inbound-${req.params.id}.csv`).send(calls.toCsv(rows));
});

// ---------------------------------------------------------- voicemail
app.get('/voicemail', auth, (req, res) =>
  res.render('voicemail', base(req, { active: 'voicemail', messages: voicemail.list() })));
app.get('/voicemail/:id/audio', auth, (req, res) => {
  let p;
  try { p = voicemail.audioPath(req.params.id); } catch (e) { return res.status(404).send('not found'); }
  if (!fs.existsSync(p)) return res.status(404).send('The recording file is missing.');
  voicemail.markHeard(req.params.id);
  res.type('audio/wav').sendFile(p);
});
app.post('/voicemail/:id/delete', auth, (req, res) =>
  res.redirect(back('/voicemail', voicemail.remove(req.params.id)
    ? { ok: true, message: 'Voicemail deleted.' } : { ok: false, error: 'No such voicemail.' })));

// --------------------------------------------------------- recordings
/** Call recordings. Day and id are matched exactly: these name a file. */
app.get('/recordings/:day/:id', auth, (req, res) => {
  const { day, id } = req.params;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^[a-f0-9]{6,32}$/.test(id)) {
    return res.status(404).send('not found');
  }
  const p = path.join(testcall.REC_DIR, day, `${id}.wav`);
  if (!fs.existsSync(p)) return res.status(404).send('The recording file is missing (deleted, or the call was not recorded).');
  res.type('audio/wav');
  if (req.query.download) res.attachment(`call-${day}-${id}.wav`);
  res.sendFile(p);
});

// ----------------------------------------------------------- settings
/**
 * What the firewall must never close for the person using this page: SSH, and
 * the port their browser came in on -- 443/80 behind nginx, the app port when
 * the UI is reached directly. req.ip is the real client address once
 * TRUST_PROXY is set (it is, behind nginx), which lets a deny rule aimed at
 * your own address be caught too.
 */
function fwCtx(req) {
  const viaProxy = !!process.env.TRUST_PROXY || /^127\./.test(process.env.HOST || '');
  return { adminIp: req ? String(req.ip || '').replace(/^::ffff:/, '') : '', viaProxy, appPort: PORT };
}

app.get('/settings', auth, (req, res) => res.redirect('/settings/firewall'));

app.get('/settings/firewall', auth, async (req, res) => {
  const ctx = fwCtx(req);
  const st = await firewall.status();
  const s = store.load();
  res.render('settings-firewall', base(req, {
    active: 'settings', sub: 'firewall',
    fw: st, ctx,
    protectedPorts: firewall.protectedPorts(ctx),
    suggested: st.installed ? await firewall.suggestions(s, ctx, st.rules) : [],
    autoTrunks: !!(s.firewall && s.firewall.autoTrunks),
  }));
});
app.post('/settings/firewall/rules', auth, async (req, res) =>
  res.redirect(back('/settings/firewall', await firewall.addRule(req.body, fwCtx(req)))));
app.post('/settings/firewall/rules/delete', auth, async (req, res) =>
  res.redirect(back('/settings/firewall', await firewall.deleteRule(req.body.num, req.body.text, fwCtx(req)))));
app.post('/settings/firewall/enable', auth, async (req, res) =>
  res.redirect(back('/settings/firewall', await firewall.enable(fwCtx(req)))));
app.post('/settings/firewall/disable', auth, async (req, res) =>
  res.redirect(back('/settings/firewall', await firewall.disable())));
app.post('/settings/firewall/apply-suggested', auth, async (req, res) => {
  const group = ['SIP', 'Audio', 'Access'].includes(req.body.group) ? req.body.group : '';
  const r = await firewall.applySuggestions(store.load(), fwCtx(req), group);
  res.redirect(back('/settings/firewall', r.failed && r.failed.length && !r.added.length
    ? { ok: false, error: r.error } : { ok: true, message: r.message + (r.error ? ' ' + r.error : '') }));
});
app.post('/settings/firewall/auto', auth, (req, res) => {
  const s = store.saveFirewallPrefs(req.body);
  res.redirect(back('/settings/firewall', { ok: true, message: s.firewall.autoTrunks
    ? 'Trunk SIP sources will be kept open automatically.' : 'Automatic trunk rules turned off.' }));
});

// ---------------------------------------------------------------- ivr
app.post('/ivr/save', auth, (req, res) => {
  const all = ivr.save(req.body);
  const saved = all.find((f) => f.id === req.body.id)
    || all[all.length - 1];
  // Say what is still missing rather than letting it fail on a live call.
  const gaps = ivr.validate(saved, store.load().servers || []);
  res.redirect('/ivr?msg=' + encodeURIComponent(
    `Saved "${saved.name}".` + (gaps.length ? ` Still needs: ${gaps.join('; ')}.` : '')));
});

app.post('/ivr/:id/duplicate', auth, (req, res) => {
  ivr.duplicate(req.params.id);
  res.redirect('/ivr?msg=' + encodeURIComponent('Copied — edit the copy below.'));
});

app.post('/ivr/:id/delete', auth, (req, res) => {
  const used = campaigns.list().filter((c) => c.ivrFlowId === req.params.id);
  if (used.length) {
    return res.redirect('/ivr?err=' + encodeURIComponent(
      `In use by ${used.map((c) => c.name).join(', ')} — point those at another flow first.`));
  }
  ivr.remove(req.params.id);
  res.redirect('/ivr?msg=' + encodeURIComponent('IVR flow deleted.'));
});

// ---------------------------------------------------------------- api
app.get('/api/status', auth, async (req, res) => {
  try {
    const s = store.load();
    res.json({ ok: true, status: await asterisk.status(), missing: store.validate(s) });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/trunks/:id/reregister', auth, async (req, res) => {
  if (!trunkExists(req.params.id)) return res.status(404).json({ ok: false, error: 'No such trunk' });
  try { res.json({ ok: true, ...(await asterisk.reRegister(req.params.id)) }); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// POST, not GET: it sends a REGISTER and toggles the SIP logger. A GET with
// side effects is reachable by any top-level navigation, which is exactly
// how this route was a one-click root shell before the CLI stopped using sh.
// The trunk must also exist, so the id can only ever name one of ours.
const trunkExists = (id) => (store.load().trunks || []).some((t) => t.id === id);
app.post('/api/trunks/:id/diagnose', auth, async (req, res) => {
  if (!trunkExists(req.params.id)) return res.status(404).json({ ok: false, error: 'No such trunk' });
  try { res.json({ ok: true, ...(await asterisk.diagnoseTrunk(req.params.id)) }); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/api/reload', auth, async (req, res) => {
  const r = await asterisk.applySettings(store.load());
  res.json(r);
});

/**
 * Place a test call down one specific trunk with one specific sound file.
 *
 * Deliberately independent of campaign config: a trunk has to be provable on
 * its own, before there is a server, a lead list or anything else to go wrong.
 */
app.post('/api/trunks/:id/test-call', auth, (req, res) => {
  const s = store.load();
  const trunk = (s.trunks || []).find((t) => t.id === req.params.id);
  if (!trunk) return res.status(404).json({ ok: false, error: 'No such trunk' });

  const number = String(req.body.number || '').replace(/[^\d]/g, '');
  if (number.length < 7) {
    return res.status(400).json({ ok: false, error: 'Enter the full number including country code, digits only.' });
  }
  const sound = String(req.body.sound || '').trim();
  if (!sound) return res.status(400).json({ ok: false, error: 'Pick an audio file to play.' });

  console.log(`[test] request: trunk=${trunk.id} number=${number} sound=${sound}`);
  try {
    const job = testcall.start({
      number,
      trunkName: trunk.name,
      endpoint: `PJSIP/trunk-${trunk.id}`,
      numberFormat: trunk.numberFormat,
      sound,
      callerId: (trunk.callerId || '').replace(/[^\d]/g, ''),
      confirmKey: req.body.confirmKey || s.ivr.confirmKey,
      optOutKey: s.ivr.optOutKey,
      maxGreetings: req.body.maxGreetings || s.ivr.maxGreetings,
      waitSeconds: req.body.waitSeconds || s.ivr.waitSeconds,
    });
    res.json({ ok: true, jobId: job.id });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

/** Ask the PBX now, instead of waiting for the next poll. */
app.post('/api/servers/:id/agents/refresh', auth, async (req, res) => {
  const s = store.load();
  const sv = (s.servers || []).find((x) => x.id === req.params.id);
  if (!sv) return res.status(404).json({ ok: false, error: 'No such server' });
  res.json(await agents.refresh(sv.id));
});

/** Counters accumulate across runs; this is how you start a clean test. */
app.post('/campaigns/:id/reset-stats', auth, (req, res) => {
  campaigns.saveStats(req.params.id, {
    dialed: 0, answered: 0, heardPrompt: 0, confirmed: 0,
    noKeypress: 0, optedOut: 0, failed: 0, lastFailure: '',
  });
  res.redirect('/campaigns?msg=' + encodeURIComponent('Counters reset.'));
});

/** Live agent availability for one server — what pacing will read. */
app.get('/api/servers/:id/agents', auth, (req, res) => {
  const s = store.load();
  const sv = (s.servers || []).find((x) => x.id === req.params.id);
  if (!sv) return res.status(404).json({ ok: false, error: 'No such server' });
  res.json({ ok: true, routeNumber: sv.routeNumber || '', ...agents.status(sv.id) });
});

/**
 * Prove the hand-off path, the mirror of the per-trunk test.
 *
 * Dials this module's own route number at the PBX, which means it exercises the
 * SIP leg, the inbound route you added there, and the queue behind it. If an
 * agent's phone rings, a confirmed press-1 will reach them the same way.
 */
app.post('/api/servers/:id/test-call', auth, (req, res) => {
  const s = store.load();
  const sv = (s.servers || []).find((x) => x.id === req.params.id);
  if (!sv) return res.status(404).json({ ok: false, error: 'No such server' });
  if (!sv.routeNumber) {
    return res.status(400).json({ ok: false, error: 'This server has no route number — save it again.' });
  }
  const sound = String(req.body.sound || '').trim() || s.ivr.greeting || 'campaign/test';
  // 'echo' proves audio in both directions; 'answer' only proves it arrives.
  const mode = req.body.mode === 'echo' ? 'echo' : 'answer';
  try {
    const job = testcall.start({
      number: sv.routeNumber,
      endpoint: `PJSIP/server-${sv.id}`,
      e164: false,
      mode,
      label: `${sv.name} → ${sv.routeNumber}`,
      sound,
      maxGreetings: 1,
      waitSeconds: 5,
    });
    res.json({ ok: true, jobId: job.id });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

/**
 * Run a whole IVR flow against one number, over the active trunk.
 *
 * The same code path a campaign will use: greeting, keypress, the action on
 * that key, the invalid and no-input counters, and a real transfer to the PBX
 * route. Testing a menu by reading it back to yourself finds nothing; dialling
 * it finds the prompt that was never uploaded and the key that does nothing.
 */
app.post('/api/ivr/:id/test-call', auth, (req, res) => {
  const s = store.load();
  const flow = ivr.get(req.params.id);
  if (!flow) return res.status(404).json({ ok: false, error: 'No such IVR flow' });

  const gaps = ivr.validate(flow);
  if (gaps.length) {
    return res.status(400).json({ ok: false,
      error: `This flow still needs: ${gaps.join('; ')}.` });
  }

  const trunk = store.activeTrunk(s);
  if (!trunk) return res.status(400).json({ ok: false, error: 'No active trunk — set one on the Trunks tab.' });
  const server = store.activeServer(s);

  const number = String(req.body.number || '').replace(/[^\d]/g, '');
  if (number.length < 7) {
    return res.status(400).json({ ok: false, error: 'Enter the full number including country code, digits only.' });
  }

  try {
    const job = testcall.start({
      number,
      endpoint: `PJSIP/trunk-${trunk.id}`,
      numberFormat: trunk.numberFormat,
      callerId: (trunk.callerId || '').replace(/[^\d]/g, ''),
      mode: 'flow',
      flow,
      label: flow.name,
      serverEndpoint: server ? `PJSIP/server-${server.id}` : '',
      routeNumber: server ? server.routeNumber : '',
      serverName: server ? server.name : '',
      // So a flow test exercises the real department routing rather than
      // sending every key to whichever server the test happened to pick.
      servers: (s.servers || []).reduce((m, sv) => {
        if (sv.routeNumber) {
          m[sv.id] = { endpoint: `PJSIP/server-${sv.id}`, routeNumber: sv.routeNumber, name: sv.name || '' };
        }
        return m;
      }, {}),
      agentRingSeconds: req.body.agentRingSeconds,
      sound: flow.greetingAudio,
    });
    res.json({ ok: true, jobId: job.id, trunk: trunk.name,
      server: server ? server.name : null });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/api/test-call/:jobId', auth, (req, res) => {
  const job = testcall.get(req.params.jobId);
  if (!job) return res.status(404).json({ ok: false, error: 'Unknown or expired test' });
  res.json({
    ok: true,
    state: job.state, finished: job.finished, passed: job.ok, result: job.result,
    number: job.number, sound: job.sound, digits: job.digits,
    path: job.path || [], events: job.events,
  });
});

app.post('/api/test-call', auth, (req, res) => {
  const number = String(req.body.number || '').replace(/[^\d+]/g, '');
  if (!number) return res.status(400).json({ ok: false, error: 'number required' });
  const s = store.load();
  const missing = store.validate(s);
  if (missing.length) return res.json({ ok: false, result: `Not configured: ${missing.join(', ')}` });

  const ep = asterisk.activeEndpoints(s);
  const env = {
    ...process.env,
    TRUNK_ENDPOINT: ep.trunk, PBX_ENDPOINT: ep.server,
    AGENT_EXTEN: ep.routeNumber, CALLER_ID: ep.callerId || process.env.CALLER_ID || '',
    GREETING: `sound:${s.ivr.greeting}`,
    CONFIRM_KEY: s.ivr.confirmKey, OPTOUT_KEY: s.ivr.optOutKey,
    MAX_GREETINGS: String(s.ivr.maxGreetings), WAIT_SECONDS: String(s.ivr.waitSeconds),
  };
  exec(`node ${JSON.stringify(path.join(__dirname, 'press1-test.js'))} ${JSON.stringify(number)}`,
    { timeout: 150000, cwd: path.join(__dirname, '..'), env },
    (err, stdout, stderr) => {
      const out = `${stdout || ''}${stderr || ''}`.trim();
      const result = (out.match(/RESULT:.*/) || ['no RESULT line — see output'])[0];
      res.json({ ok: /RESULT:/.test(out), result, output: out.slice(-4000) });
    });
});

if (audio.seedBundled()) console.log('Installed the bundled test tone as campaign/test.');

// Start watching agent availability straight away: the dialler reads it, and a
// socket that only connects on first use connects during the first campaign.
agents.sync(store.load());

// Nothing resumes by itself after a restart: a dialler that starts calling on
// its own after a deploy is a dialler nobody trusts.
dialer.haltAll();

// Inbound calls need the ARI app registered BEFORE they arrive.
testcall.keepConnected();

/**
 * Rewrite pjsip.conf from settings at boot, and again every six hours while
 * any trunk names its inbound sources by hostname.
 *
 * At boot: the generated config is the source of truth, so a deploy that
 * changes the generator (the from-trunk context for inbound calls, say) takes
 * effect without someone having to open and re-save a trunk.
 *
 * Periodically: Asterisk resolves a hostname in an identify match only when
 * the config loads. Carriers that publish a hostname instead of IPs
 * (SignalWire) change the addresses behind it, and a stale list silently
 * rejects their calls.
 */
setTimeout(() => {
  asterisk.applySettings(store.load())
    .then((r) => console.log(`pjsip.conf: ${r.ok ? 'rewritten from settings' : r.message}`))
    .catch(() => {});
}, 5000).unref();
setInterval(() => {
  const s = store.load();
  const named = (s.trunks || []).map((t) => t.matchIps).concat(inbound.allSources())
    .some((v) => store.sourcesOf(v).some((x) => /[a-z]/i.test(x) && !x.includes(':')));
  if (named) asterisk.applySettings(s).catch(() => {});
  // A hostname's addresses change (that is why it was re-resolved above); keep
  // the firewall in step, if asked. Adds only -- nothing is ever removed here.
  if (s.firewall && s.firewall.autoTrunks) {
    firewall.applySuggestions(s, fwCtx(null), 'SIP')
      .then((r) => { if (r.added.length) console.log(`firewall: ${r.message}`); })
      .catch(() => {});
  }
}, 6 * 60 * 60 * 1000).unref();

// HOST=127.0.0.1 keeps the UI off the public interface entirely, for when it
// sits behind a TLS proxy or is reached over a VPN or SSH tunnel.
const httpServer = app.listen(PORT, process.env.HOST || '0.0.0.0', () => {
  console.log(`ShadowPBX Campaign UI on http://${process.env.HOST || "0.0.0.0"}:${PORT}  (login: ${ARI_USER})`);
  console.log(`Settings: ${store.FILE}`);
  console.log(`Audio:    ${audio.DIR}`);
});

// ------------------------------------------------------ live push (WebSocket)
/**
 * /ws/inbound: the Inbound dashboard's live feed.
 *
 * Pushed the moment a call arrives, changes step or ends (debounced to 250ms
 * so a burst of changes is one message), and every 5 seconds regardless, so
 * the day's totals keep moving. The page falls back to polling
 * /api/inbound/live if the socket cannot connect.
 *
 * An upgrade request bypasses every Express middleware, so both checks are
 * repeated here: the Origin must be this host (a browser always sends it on a
 * WebSocket, and without the check any site the admin visits could open one
 * with their cookie), and the session must be logged in.
 */
try {
  const { WebSocketServer } = require('ws');
  const bus = require('./services/bus');
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  httpServer.on('upgrade', (req, socket, head) => {
    const refuse = (code, msg) => { socket.write(`HTTP/1.1 ${code} ${msg}\r\n\r\n`); socket.destroy(); };
    if (new URL(req.url, 'http://x').pathname !== '/ws/inbound') return refuse(404, 'Not Found');
    let originHost = '';
    try { originHost = new URL(req.headers.origin || '').host; } catch (e) { originHost = ''; }
    if (!originHost || originHost !== req.headers.host) return refuse(403, 'Forbidden');
    sessionMw(req, {}, () => {
      if (!req.session || !req.session.user) return refuse(401, 'Unauthorized');
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
    });
  });

  let pending = null;
  const send = async (only) => {
    const targets = only ? [only] : [...wss.clients];
    if (!targets.length) return;
    let msg;
    try { msg = JSON.stringify({ ok: true, ...(await inboundLive()) }); } catch (e) { return; }
    for (const ws of targets) if (ws.readyState === 1) ws.send(msg);
  };
  bus.on('inbound', () => {
    if (pending || !wss.clients.size) return;
    pending = setTimeout(() => { pending = null; send(); }, 250);
  });
  setInterval(() => { if (wss.clients.size) send(); }, 5000).unref();
  wss.on('connection', (ws) => {
    send(ws);
    ws.on('message', () => {});                 // nothing is accepted from the page
  });
} catch (e) {
  console.error(`Live push disabled (${e.message}); dashboards will poll instead.`);
}
