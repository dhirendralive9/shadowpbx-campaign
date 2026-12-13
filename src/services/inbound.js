'use strict';
/**
 * Inbound numbers (DIDs): what happens when someone calls one of our numbers.
 *
 * Carrier-independent by construction. A number can come from any provider
 * (Twilio, Telnyx, SignalWire, Bird, Vonage...): the provider points the
 * number at this server, PJSIP recognises the provider by its trunk's inbound
 * sources, and the dialplan hands the call here with every place a carrier
 * might have put the dialled number. A rule then decides:
 *
 *   ivr      -- run an IVR flow, exactly as on a campaign call
 *   forward  -- ring a PBX straight away (ringback or hold audio while it
 *               rings), with an optional backup server and voicemail
 *
 * plus optional open hours, a simultaneous-call limit and call recording.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns').promises;

const DIR = process.env.CAMPAIGNS_DIR || path.join(__dirname, '../../data');
const FILE = path.join(DIR, 'inbound.json');
const newId = () => crypto.randomBytes(6).toString('hex');

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const SOUND = /^campaign\/[A-Za-z0-9 _-]{1,64}$/;
const sound = (v) => (SOUND.test(String(v || '').trim()) ? String(v).trim() : '');
const digits = (v) => String(v || '').replace(/[^\d]/g, '');
const clamp = (v, lo, hi, d) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};
const truthy = (v) => {
  const x = Array.isArray(v) ? v[v.length - 1] : v;
  return x === true || ['true', 'on', '1', 'yes'].includes(String(x));
};

function readAll() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { return []; }
}
function writeAll(list) {
  fs.mkdirSync(DIR, { recursive: true });
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
  fs.renameSync(tmp, FILE);
  return list;
}

const list = () => readAll();
const get = (id) => readAll().find((r) => r.id === id) || null;

/** The call-log id for a rule (and for calls that matched nothing). */
const logId = (ruleId) => `inbound-${ruleId || 'unmatched'}`;

/**
 * Fastlane rows arrive as parallel arrays from the form, one row per server.
 * Every limit is a whole number with 0 meaning "no limit"; priority starts at
 * 1 (tried first).
 */
function parseFastlane(data) {
  const arr = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
  const n = (v, d = 0) => { const x = parseInt(v, 10); return Number.isFinite(x) && x >= 0 ? x : d; };
  const servers = arr(data['flServer[]'] || data.flServer);
  const cc = arr(data['flCc[]'] || data.flCc), pri = arr(data['flPriority[]'] || data.flPriority);
  const ring = arr(data['flRing[]'] || data.flRing), day = arr(data['flDaily[]'] || data.flDaily);
  const mon = arr(data['flMonthly[]'] || data.flMonthly), on = arr(data['flEnabled[]'] || data.flEnabled);
  const out = [], seen = new Set();
  for (let i = 0; i < servers.length; i++) {
    const serverId = String(servers[i] || '').trim();
    if (!serverId) continue;
    if (seen.has(serverId)) {
      const e = []; e.error = 'The same server appears twice in Fastlane — give it one row.'; return e;
    }
    seen.add(serverId);
    out.push({
      serverId,
      cc: Math.min(n(cc[i]), 10000),
      priority: Math.max(1, Math.min(n(pri[i], 1) || 1, 99)),
      ringSeconds: Math.min(n(ring[i], 40) || 40, 600),
      dailyCap: n(day[i]),
      monthlyCap: n(mon[i]),
      enabled: !['no', 'false', 'off', '0'].includes(String(on[i] == null ? 'yes' : on[i])),
    });
  }
  return out;
}

function save(data) {
  const all = readAll();
  const number = digits(data.number);
  const anyNumber = truthy(data.anyNumber);
  if (!number && !anyNumber) {
    return { ok: false, error: 'Enter the number (DID), or tick "any number on this trunk".' };
  }
  if (number && number.length < 3) return { ok: false, error: 'That number is too short.' };
  const store = require('./settings');
  const { PROVIDERS } = require('./providers');
  const sources = store.sourcesOf(data.sources);
  for (const src of sources) {
    if (!store.SOURCE.test(src)) return { ok: false, error: `"${src}" is not an IP address, CIDR range or hostname.` };
  }
  const trunkId = String(data.trunkId || '').trim();
  if (!sources.length && !trunkId) {
    return { ok: false, error: 'Add the IPs your provider sends calls from (pick the provider to fill them in), '
      + 'or the trunk the number arrives on — otherwise the server refuses its calls.' };
  }
  const action = ['forward', 'fastlane'].includes(data.action) ? data.action : 'ivr';
  if (action === 'ivr' && !data.flowId) return { ok: false, error: 'Pick the IVR flow callers should hear.' };
  if (action === 'forward' && !data.serverId) return { ok: false, error: 'Pick the server to forward to.' };
  const fastlane = action === 'fastlane' ? parseFastlane(data) : [];
  if (action === 'fastlane') {
    if (fastlane.error) return { ok: false, error: fastlane.error };
    if (!fastlane.length) return { ok: false, error: 'Fastlane needs at least one server.' };
  }

  const days = (Array.isArray(data.days) ? data.days : data.days ? [data.days] : [])
    .filter((d) => DAYS.includes(d));
  const hhmm = (v, d) => (/^\d{2}:\d{2}$/.test(String(v || '')) ? v : d);

  const clean = {
    name: String(data.name || '').trim().slice(0, 60) || (number || 'Any number'),
    number: anyNumber ? '' : number,
    // Which trunk this number arrives on. Blank = any trunk. Needed for
    // "any number" rules, so one provider's catch-all cannot swallow another's.
    trunkId,
    // Where this number's calls come FROM. Asterisk accepts calls from these
    // addresses (see renderPjsip, endpoint "inbound-dids"), the firewall is
    // opened for them, and only calls from them can reach this rule.
    provider: PROVIDERS[data.provider] ? data.provider : 'other',
    sources: sources.join(', '),
    enabled: data.enabled === undefined ? true : truthy(data.enabled),
    action,
    flowId: action === 'ivr' ? String(data.flowId || '') : '',
    // Fastlane: several servers, each with its own limits. See fastlaneNext().
    fastlane: action === 'fastlane' ? fastlane : [],
    // The default server: where a flow key with no department of its own
    // goes, and where "forward" rings.
    serverId: String(data.serverId || ''),
    holdAudio: sound(data.holdAudio),
    ringSeconds: clamp(data.ringSeconds, 10, 300, 30),
    backupServerId: String(data.backupServerId || ''),
    // Fastlane falls back to voicemail unless it is switched off on purpose.
    voicemail: data.voicemail === undefined ? action === 'fastlane' : truthy(data.voicemail),
    voicemailAudio: sound(data.voicemailAudio),
    voicemailMaxSeconds: clamp(data.voicemailMaxSeconds, 15, 600, 120),
    record: truthy(data.record),
    maxConcurrent: clamp(data.maxConcurrent, 0, 1000, 0),     // 0 = no limit
    hours: {
      enabled: truthy(data.hoursEnabled),
      timezone: String(data.timezone || 'UTC').trim(),
      days: days.length ? days : ['mon', 'tue', 'wed', 'thu', 'fri'],
      open: hhmm(data.open, '09:00'),
      close: hhmm(data.close, '17:00'),
    },
    closedAudio: sound(data.closedAudio),
    closedVoicemail: truthy(data.closedVoicemail),
  };
  try { new Intl.DateTimeFormat('en-GB', { timeZone: clean.hours.timezone }); }
  catch (e) { return { ok: false, error: `Unknown time zone "${clean.hours.timezone}" — use a name like Europe/Berlin.` }; }

  // Two rules for the same number on the same trunk can never both win.
  const clash = all.find((r) => r.id !== data.id && r.number === clean.number
    && (r.trunkId || '') === clean.trunkId && (r.sources || '') === clean.sources);
  if (clash) {
    return { ok: false, error: clean.number
      ? `${clean.number} already has a rule ("${clash.name}").`
      : `That trunk already has an "any number" rule ("${clash.name}").` };
  }

  const existing = data.id ? all.find((r) => r.id === data.id) : null;
  if (existing) Object.assign(existing, clean, { updatedAt: new Date().toISOString() });
  else all.push({ id: newId(), ...clean, createdAt: new Date().toISOString() });
  writeAll(all);
  return { ok: true, message: `Saved ${clean.name}.`, sources };
}

function remove(id) {
  const all = readAll();
  if (!all.some((r) => r.id === id)) return { ok: false, error: 'No such rule' };
  writeAll(all.filter((r) => r.id !== id));
  return { ok: true, message: 'Rule deleted.' };
}

function setEnabled(id, on) {
  const all = readAll();
  const r = all.find((x) => x.id === id);
  if (!r) return { ok: false, error: 'No such rule' };
  r.enabled = !!on;
  writeAll(all);
  return { ok: true, message: `${r.name} ${on ? 'enabled' : 'disabled'}.` };
}

/**
 * Which rule a call belongs to.
 *
 * Every candidate number is tried against every rule. Exact digits win; then
 * a suffix match of at least 7 digits, so "+1 800 100 1001", "18001001001"
 * and "8001001001" all find the same rule however the carrier formatted it;
 * then the trunk's "any number" rule. A rule pinned to a trunk only matches
 * calls from that trunk.
 */
function match(candidates, trunkId, rules = readAll(), srcIp = null) {
  const nums = candidates.map(digits).filter(Boolean);
  // srcIp null = do not check where the call came from (used to explain a
  // refusal); '' = unknown, allowed rather than guessed at.
  const onTrunk = (r) => (!r.trunkId || r.trunkId === trunkId) && (srcIp === null || fromAllowed(r, srcIp));
  let best = null, bestScore = 0;
  for (const r of rules) {
    if (!r.number || !onTrunk(r)) continue;
    for (const n of nums) {
      let score = 0;
      if (n === r.number) score = 1000 + n.length;
      else {
        const [a, b] = n.length > r.number.length ? [n, r.number] : [r.number, n];
        if (b.length >= 7 && a.endsWith(b)) score = b.length;
      }
      // A rule pinned to this exact trunk beats one that accepts any trunk.
      if (score && r.trunkId) score += 0.5;
      if (score > bestScore) { best = r; bestScore = score; }
    }
  }
  if (best) return best;
  // Catch-alls: pinned to this trunk, then pinned to these sources, then any.
  return rules.find((r) => !r.number && r.trunkId && onTrunk(r))
    || rules.find((r) => !r.number && !r.trunkId && r.sources && onTrunk(r))
    || rules.find((r) => !r.number && !r.trunkId && !r.sources) || null;
}

// ---------------------------------------------------- where calls come from
/**
 * Hostname sources resolved to addresses, kept ten minutes. Asterisk resolves
 * them itself for its identify match; this copy is only for checking which
 * rule a call may reach.
 */
const dnsCache = new Map();                       // host -> { at, ips }
const isHost = (s) => /[a-z]/i.test(s) && !s.includes(':');
async function resolveSources(rules = readAll()) {
  const store = require('./settings');
  const hosts = new Set(rules.flatMap((r) => store.sourcesOf(r.sources)).filter(isHost));
  await Promise.all([...hosts].map(async (h) => {
    const c = dnsCache.get(h);
    if (c && Date.now() - c.at < 600000) return;
    try { dnsCache.set(h, { at: Date.now(), ips: (await dns.lookup(h, { all: true })).map((a) => a.address) }); }
    catch (e) { if (!c) dnsCache.set(h, { at: Date.now(), ips: [] }); }
  }));
}
const IP4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const toInt = (ip) => ip.split('.').reduce((n, o) => (n << 8) + +o, 0) >>> 0;
function covers(src, ip) {
  if (src === ip) return true;
  const [net, bits] = src.split('/');
  if (bits === undefined || !IP4.test(net) || !IP4.test(ip)) return false;
  const b = +bits;
  const mask = b === 0 ? 0 : (~0 << (32 - b)) >>> 0;
  return (toInt(net) & mask) === (toInt(ip) & mask);
}
/** May a call from `ip` reach this rule? Rules without sources accept anyone PJSIP let in. */
function fromAllowed(rule, ip) {
  const store = require('./settings');
  const srcs = store.sourcesOf(rule.sources);
  if (!srcs.length || !ip) return true;
  return srcs.some((src) => (isHost(src) ? (dnsCache.get(src) || { ips: [] }).ips : [src])
    .some((x) => covers(x, ip)));
}
/** "18.202.63.25:5060", "[2001:db8::1]:5060" -> the address alone. */
function ipOf(remote) {
  const v = String(remote || '');
  const b = /^\[([^\]]+)\]/.exec(v);
  if (b) return b[1];
  return v.split(':').length === 2 ? v.split(':')[0] : v;
}

/** Every source any rule names, for Asterisk's identify and the firewall. */
function allSources() {
  const store = require('./settings');
  return [...new Set(readAll().flatMap((r) => store.sourcesOf(r.sources)))];
}

/** Is it inside the rule's open hours right now, in the rule's own time zone? */
function isOpen(rule, now = new Date()) {
  const h = rule.hours || {};
  if (!h.enabled) return true;
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: h.timezone || 'UTC', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(now);
  } catch (e) { return true; }                    // a bad zone must not close the line
  const get = (t) => (parts.find((p) => p.type === t) || {}).value || '';
  const day = get('weekday').toLowerCase().slice(0, 3);
  const mins = (parseInt(get('hour'), 10) % 24) * 60 + parseInt(get('minute'), 10);
  const toMin = (s) => { const [a, b] = String(s).split(':').map(Number); return a * 60 + b; };
  const open = toMin(h.open || '00:00'), close = toMin(h.close || '23:59');
  if (!(h.days || []).includes(day)) return false;
  // A window past midnight (22:00-06:00) is open on either side of it.
  return open <= close ? (mins >= open && mins < close) : (mins >= open || mins < close);
}

// ------------------------------------------------------------- live calls
const active = new Map();                         // ruleId -> Set(channelId)
// Every inbound call in progress, conversation included: the job finishes
// when the agent is bridged, the call does not.
const liveMap = new Map();                        // channelId -> { ruleId, ruleName, caller, did, startedAt, jobId }

// Channels already taken on as calls (an hour), so a channel announced twice
// is never two calls.
const seenChannels = new Map();                   // channelId -> first seen
const seenSweep = setInterval(() => {
  const cut = Date.now() - 3600000;
  for (const [id, at] of seenChannels) if (at < cut) seenChannels.delete(id);
}, 600000);
if (seenSweep.unref) seenSweep.unref();

/**
 * Ghost records written before the repeat-StasisStart guard existed: an
 * "answer" of a channel that was already gone, logged as a second call.
 * Hidden from every view and export rather than rewriting the files.
 */
const isGhost = (r) => /^Answer failed:.*Channel not found/i.test(r.result || '')
  && (r.totalSeconds || 0) < 2 && !r.transferred;

// ------------------------------------------------------------- Fastlane
// Calls ringing or talking on each Fastlane server, per route.
const onServer = new Map();                       // `${ruleId}:${serverId}` -> Set(channelId)
const liveOn = (ruleId, serverId) => (onServer.get(`${ruleId}:${serverId}`) || new Set()).size;
// Answered calls per server today and this month, per route. Seeded from the
// call records once a day (so a restart does not reset the caps), then
// counted as calls are answered.
const capCache = new Map();                       // ruleId -> { day, dayCount, monthCount }
// How long a Fastlane server rings before the call moves on to the next one
// (or to voicemail). Blank or 0 on a row means this.
const FASTLANE_RING_S = 40;

function capCounts(rule) {
  const calls = require('./calls');
  const today = calls.todayStr();
  let c = capCache.get(rule.id);
  if (!c || c.day !== today) {
    c = { day: today, dayCount: {}, monthCount: {} };
    for (const r of calls.read(logId(rule.id), { from: `${today.slice(0, 7)}-01`, to: today })) {
      if (r.outcome !== 'transferred' || !r.serverId) continue;
      c.monthCount[r.serverId] = (c.monthCount[r.serverId] || 0) + 1;
      if (calls.dayOf(r.at) === today) c.dayCount[r.serverId] = (c.dayCount[r.serverId] || 0) + 1;
    }
    capCache.set(rule.id, c);
  }
  return c;
}

/** Why a Fastlane server cannot take a call right now, or '' if it can. */
function fastlaneBlock(rule, t, servers, c = capCounts(rule)) {
  if (!t.enabled) return 'switched off';
  if (!servers[t.serverId]) return 'server deleted';
  if (t.cc && liveOn(rule.id, t.serverId) >= t.cc) return `at its ${t.cc} concurrent calls`;
  if (t.dailyCap && (c.dayCount[t.serverId] || 0) >= t.dailyCap) return `daily cap of ${t.dailyCap} reached`;
  if (t.monthlyCap && (c.monthCount[t.serverId] || 0) >= t.monthlyCap) return `monthly cap of ${t.monthlyCap} reached`;
  return '';
}

/**
 * The next server for a Fastlane call, or null.
 *
 * Lowest priority number first. Among servers of equal priority, the least
 * loaded (live calls relative to its limit), then the one that has answered
 * fewest today, so equal servers share the calls. Servers already tried on
 * this call, switched off, full or capped are skipped.
 */
function fastlaneNext(rule, servers, tried) {
  const c = capCounts(rule);
  const done = new Set(tried.map((t) => t.serverId));
  const ok = (rule.fastlane || []).filter((t) => !done.has(t.serverId) && !fastlaneBlock(rule, t, servers, c));
  if (!ok.length) return null;
  const load = (t) => (t.cc ? liveOn(rule.id, t.serverId) / t.cc : liveOn(rule.id, t.serverId) / 1000);
  // Shuffle first so a full tie does not always pick the same server.
  const pick = ok.map((t) => [Math.random(), t]).sort((a, b) => a[0] - b[0]).map((x) => x[1])
    .sort((a, b) => a.priority - b.priority || load(a) - load(b)
      || (c.dayCount[a.serverId] || 0) - (c.dayCount[b.serverId] || 0))[0];
  return { ...servers[pick.serverId], serverId: pick.serverId, role: 'fastlane',
    ringSeconds: pick.ringSeconds || FASTLANE_RING_S };
}

/** Per-server usage for the Routes page: live, today, this month, and why blocked. */
function fastlaneUsage(rule, servers) {
  const c = capCounts(rule);
  return (rule.fastlane || []).map((t) => ({
    ...t, name: servers[t.serverId] ? servers[t.serverId].name : 'deleted server',
    live: liveOn(rule.id, t.serverId), today: c.dayCount[t.serverId] || 0,
    month: c.monthCount[t.serverId] || 0, blocked: fastlaneBlock(rule, t, servers, c),
  }));
}
const activeCount = (ruleId) => (active.get(ruleId) || new Set()).size;
const liveCounts = () => Object.fromEntries([...active].map(([k, v]) => [k, v.size]));

function serverInfo(s, id) {
  const sv = (s.servers || []).find((x) => x.id === id);
  return sv && sv.routeNumber
    ? { endpoint: `PJSIP/server-${sv.id}`, routeNumber: sv.routeNumber, name: sv.name || '' }
    : null;
}

/**
 * A call has arrived in Stasis: [inbound, exten, toUser, endpoint].
 * Unanswered at this point, so a refusal is a proper SIP rejection, not a
 * call that answers and then hangs up.
 */
async function handle(event, channel, client) {
  const testcall = require('./testcall');
  const calls = require('./calls');
  const store = require('./settings');
  const ivr = require('./ivr');

  /**
   * Only a genuinely new call is a call.
   *
   * Asterisk also announces a channel entering Stasis when it swaps one
   * channel for another (a masquerade: event.replace_channel is set) and a
   * channel can come back into the app. Both arrived here with the original
   * call's arguments, after the real call was over, and each became a second
   * call record: "Answer failed: Channel not found", 0 seconds, one for every
   * real call. A new inbound call is always still ringing.
   */
  const state = String(channel.state || '');
  if (event.replace_channel || seenChannels.has(channel.id) || (state && !/^ring/i.test(state))) {
    console.log(`[inbound] ignoring a repeat StasisStart for ${channel.id} (state ${state || '?'}`
      + `${event.replace_channel ? ', replaces ' + event.replace_channel.id : ''})`);
    return;
  }
  seenChannels.set(channel.id, Date.now());

  const args = event.args || [];
  const exten = args[1] || '';
  const toUser = args[2] || '';
  const endpoint = args[3] || '';
  const srcIp = ipOf(args[4]);
  const trunkId = endpoint.startsWith('trunk-') ? endpoint.slice(6) : '';
  const caller = digits((channel.caller && channel.caller.number) || '');
  const s = store.load();
  const trunk = (s.trunks || []).find((t) => t.id === trunkId);
  // The dialled number as people will recognise it: whichever candidate has
  // digits, preferring the To header for registration-style deliveries where
  // the request URI carries the account name.
  const did = digits(exten).length >= 3 ? digits(exten) : digits(toUser);
  const startedAt = new Date();

  const logRefusal = (ruleOrNull, outcome, result) => calls.record({
    startedAt: startedAt.toISOString(), endedAt: new Date().toISOString(),
    campaignId: logId(ruleOrNull && ruleOrNull.id),
    campaignName: ruleOrNull ? ruleOrNull.name : 'Unmatched inbound',
    phone: caller, did, direction: 'inbound', outcome, connected: false,
    trunk: trunk ? trunk.name : endpoint, result,
  });

  const rules = readAll();
  await resolveSources(rules);
  const rule = match([exten, toUser], trunkId, rules, srcIp);
  if (!rule || !rule.enabled) {
    // Say WHY: a number that has a rule but came from the wrong address reads
    // very differently from a number nobody configured.
    const byNumber = rule ? null : match([exten, toUser], trunkId, rules, null);
    const why = rule ? `Rule "${rule.name}" is disabled.`
      : byNumber ? `"${byNumber.name}" only accepts calls from its provider's IPs, and this one came from `
        + `${srcIp || 'an unknown address'}. Add ${srcIp || 'it'} to that number's provider IPs if it is genuine.`
      : `No inbound rule for ${did || exten || 'this number'} (request URI "${exten}", To "${toUser}", `
        + `from ${srcIp || 'unknown'}).`;
    console.log(`[inbound] ${caller || '?'} -> ${did || exten || '?'} from ${srcIp || '?'}: ${why}`);
    logRefusal(rule || byNumber, 'unmatched', why);
    try { await channel.hangup({ reason: 'unallocated' }); } catch (e) {}
    return;
  }

  if (rule.maxConcurrent && activeCount(rule.id) >= rule.maxConcurrent) {
    logRefusal(rule, 'busy-limit', `All ${rule.maxConcurrent} line(s) on this number were in use.`);
    try { await channel.hangup({ reason: 'busy' }); } catch (e) {}
    return;
  }

  const flow = rule.action === 'ivr' ? ivr.get(rule.flowId) : null;
  if (rule.action === 'ivr' && !flow) {
    logRefusal(rule, 'failed', 'The IVR flow this rule uses has been deleted.');
    try { await channel.hangup({ reason: 'congestion' }); } catch (e) {}
    return;
  }

  // Count the line for the whole call, conversation included: the job itself
  // finishes the moment the agent is bridged.
  if (!active.has(rule.id)) active.set(rule.id, new Set());
  active.get(rule.id).add(channel.id);
  // Gone for good: ChannelDestroyed when ARI delivers it; StasisEnd is checked
  // (it also fires on the recording hop, when the call is very much alive);
  // and the sweeper below catches the rest.
  channel.once('ChannelDestroyed', () => endCall(channel.id));
  channel.on('StasisEnd', () => setTimeout(() => {
    require('./testcall').channelGone(channel.id).then((g) => { if (g === true) endCall(channel.id); });
  }, 1500));

  const servers = {};
  for (const sv of s.servers || []) {
    const info = serverInfo(s, sv.id);
    if (info) servers[sv.id] = info;
  }
  const home = serverInfo(s, rule.serverId) || {};
  const slot = (target, on) => {
    const k = `${rule.id}:${target.serverId}`;
    if (!onServer.has(k)) onServer.set(k, new Set());
    if (on) onServer.get(k).add(channel.id); else onServer.get(k).delete(channel.id);
  };
  const fastlaneKey = rule.action === 'fastlane' ? {
    key: '', action: 'transfer', holdAudio: rule.holdAudio,
    voicemail: rule.voicemail, voicemailAudio: rule.voicemailAudio,
    voicemailMaxSeconds: rule.voicemailMaxSeconds,
    nextTarget: (tried) => fastlaneNext(rule, servers, tried),
    onRing: (t) => slot(t, true),
    onRelease: (t) => slot(t, false),
    onAnswer: (t) => {
      const c = capCounts(rule);
      c.dayCount[t.serverId] = (c.dayCount[t.serverId] || 0) + 1;
      c.monthCount[t.serverId] = (c.monthCount[t.serverId] || 0) + 1;
    },
    get noTargetText() {
      const why = (rule.fastlane || []).map((t) => `${(servers[t.serverId] || {}).name || 'deleted server'}: `
        + `${fastlaneBlock(rule, t, servers) || 'available'}`);
      return `No Fastlane server could take the call (${why.join('; ') || 'none configured'}).`;
    },
  } : null;
  const open = isOpen(rule);

  // Registered before the job starts, so a caller who hangs up in the first
  // instant is still seen. endCall() sets endedAt; onFinish sets the job.
  const pending = { job: null, endedAt: null, written: false };
  const entry = { ruleId: rule.id, ruleName: rule.name, caller, did, startedAt: Date.now(),
    jobId: null, fastlane: (rule.fastlane || []).map((t) => t.serverId),
    onEnd: () => { pending.endedAt = Date.now(); writeWhenDone(); } };
  liveMap.set(channel.id, entry);
  // Never lose a record: if the hang-up is somehow never seen, write it
  // anyway four hours after the job ended (the sweeper makes this rare).
  const safety = setInterval(() => {
    if (pending.written) return clearInterval(safety);
    if (pending.job && Date.now() - (pending.job.finishedAt || 0) > 4 * 3600000) {
      pending.endedAt = Date.now(); writeWhenDone(); clearInterval(safety);
    }
  }, 600000);
  if (safety.unref) safety.unref();

  const job = testcall.adoptInbound({
    number: caller,
    did,
    label: rule.name,
    flow,
    record: rule.record,
    serverEndpoint: home.endpoint || '',
    routeNumber: home.routeNumber || '',
    serverName: home.name || '',
    servers,
    agentRingSeconds: rule.ringSeconds,
    sound: flow ? flow.greetingAudio : '',
    vmMeta: { source: 'inbound', sourceId: rule.id, sourceName: rule.name, did },
    closed: open ? null : { audio: rule.closedAudio, voicemail: rule.closedVoicemail },
    forwardKey: fastlaneKey || (rule.action === 'forward' ? {
      key: '', action: 'transfer', serverId: rule.serverId,
      holdAudio: rule.holdAudio, holdSeconds: rule.ringSeconds,
      backupServerId: rule.backupServerId, voicemail: rule.voicemail,
      voicemailAudio: rule.voicemailAudio, voicemailMaxSeconds: rule.voicemailMaxSeconds,
    } : null),
    // The record is written when the CALL ends, not when the job does: the job
    // finishes the moment an agent is bridged, and writing then recorded a
    // 40-second conversation as 5 seconds. Both have to have happened.
    onFinish: (j) => {
      pending.job = j;
      writeWhenDone();
      // The job is over but the hang-up has not been seen: ask Asterisk in a
      // moment rather than leaving the record to the 5-second sweeper.
      if (!pending.endedAt) {
        setTimeout(() => testcall.channelGone(channel.id)
          .then((g) => { if (g === true) endCall(channel.id); }).catch(() => {}), 1000);
      }
    },
  }, channel, client);
  entry.jobId = job.id;

  function writeWhenDone() {
    if (pending.written || !pending.job || !pending.endedAt) return;
    pending.written = true;
    const j = pending.job;
    {
      const p = (j.path || []).join(' > ');
      const outcome = /^Answer failed/.test(j.result || '') ? 'failed'
        : j.ok && j.state === 'done' && /transfer/.test(p) && !/voicemail/.test(p)
        ? 'transferred'
        : /voicemail/.test(p) ? (j.voicemailSeconds ? 'voicemail' : 'caller-hangup')
        : /closed/.test(p) ? 'closed'
        : j.callerHungUp ? 'caller-hangup'
        : /noagent|no answer/.test(p) ? 'no-agent'
        : /optout/.test(p) ? 'opted-out'
        : (j.digits && j.digits.length) ? 'menu-ended'
        : 'no-keypress';
      const end = Math.max(pending.endedAt, j.finishedAt || 0);
      calls.record({
        startedAt: new Date(j.startedAt).toISOString(), endedAt: new Date(end).toISOString(),
        campaignId: logId(rule.id), campaignName: rule.name,
        phone: caller, did, direction: 'inbound', outcome,
        connected: true, heardAudio: !!j.heardAudio, transferred: outcome === 'transferred',
        // Talk: from the agent answering to the hang-up. Total: the whole call.
        digits: j.digits || [], talkSeconds: j.bridgedAt ? (end - j.bridgedAt) / 1000 : 0,
        totalSeconds: (end - j.startedAt) / 1000,
        trunk: trunk ? trunk.name : endpoint, server: j.transferredTo || '',
        serverId: j.transferredServerId || '',
        result: j.result || '', path: j.path || [], jobId: j.id, recording: j.recording || '',
      });
    }
  }
  require('./bus').emit('inbound');
  console.log(`[inbound] ${caller || '?'} -> ${did} matched "${rule.name}" (job ${job.id})`);
  return job;
}

/**
 * A call is over: release its line, its Fastlane slot and its row on the
 * dashboard. Idempotent -- several signals can report the same hang-up.
 */
function endCall(channelId) {
  const c = liveMap.get(channelId);
  for (const [, set] of active) set.delete(channelId);
  for (const [, set] of onServer) set.delete(channelId);
  if (c) {
    liveMap.delete(channelId);
    if (c.onEnd) c.onEnd();                       // write the call record, now that it is over
    require('./bus').emit('inbound');
  }
}

/**
 * Every 5 seconds, ask Asterisk whether each call still shown as live exists.
 *
 * A hang-up event is not guaranteed to reach the app (once a channel has
 * left Stasis, ARI may never send its ChannelDestroyed). Missing one left a
 * finished call on the dashboard as "Ending" for ever -- and, worse, holding a
 * Fastlane concurrent-call slot, so that server looked full.
 */
const sweeper = setInterval(async () => {
  if (!liveMap.size) return;
  const testcall = require('./testcall');
  for (const id of [...liveMap.keys()]) {
    if (await testcall.channelGone(id).catch(() => null) === true) endCall(id);
  }
}, 5000);
if (sweeper.unref) sweeper.unref();

// ------------------------------------------------------------- live view
const STATE_LABEL = {
  answered: 'Answering', greeting: 'Hearing the menu', 'awaiting-key': 'Waiting for a key',
  key: 'Pressed a key', 'ringing-agent': 'Ringing an agent', 'ringing-backup': 'Ringing the backup',
  voicemail: 'Leaving a voicemail', bridged: 'Talking to an agent', playing: 'Hearing a message',
};

/** Calls in progress right now, longest first. */
function liveCalls() {
  const testcall = require('./testcall');
  const now = Date.now();
  return [...liveMap.entries()].map(([channelId, c]) => {
    const j = testcall.get(c.jobId);
    let state = j ? j.state : 'answered';
    // A finished job whose channel is still up is a bridged conversation.
    if (j && j.finished) state = j.ok ? 'bridged' : 'ending';
    return {
      channelId, ruleId: c.ruleId, ruleName: c.ruleName, caller: c.caller, did: c.did,
      seconds: Math.round((now - c.startedAt) / 1000), state,
      stateLabel: STATE_LABEL[state] || (state === 'ending' ? 'Ending' : state),
      agent: j ? (j.transferredTo || '') : '', digits: j ? (j.digits || []).join('') : '',
    };
  }).sort((a, b) => b.seconds - a.seconds);
}

// ------------------------------------------------------------------ CDR
/**
 * Status groups for filtering. Outcome codes are what happened; these are
 * what a person asks for: did someone answer, did we miss it, voicemail.
 */
const STATUS = {
  attended: { label: 'Answered', outcomes: ['transferred'] },
  missed: { label: 'Missed', outcomes: ['no-agent', 'caller-hangup', 'no-keypress', 'closed', 'busy-limit'] },
  voicemail: { label: 'Voicemail', outcomes: ['voicemail'] },
  ivr: { label: 'Ended in the menu', outcomes: ['menu-ended', 'opted-out'] },
  refused: { label: 'Refused', outcomes: ['unmatched', 'failed'] },
};
const statusOf = (outcome) => Object.keys(STATUS).find((k) => STATUS[k].outcomes.includes(outcome)) || 'missed';

const pad2 = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A named period as [from, to] calendar days, in the server's local time --
 * the same calendar the call logs are filed under. Weeks start on Monday.
 */
function periodRange(period, from, to, now = new Date()) {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const shift = (base, days) => new Date(base.getFullYear(), base.getMonth(), base.getDate() + days);
  const monday = shift(d, -((d.getDay() + 6) % 7));
  switch (period) {
    case 'yesterday': { const y = shift(d, -1); return [ymd(y), ymd(y)]; }
    case 'this-week': return [ymd(monday), ymd(d)];
    case 'last-week': return [ymd(shift(monday, -7)), ymd(shift(monday, -1))];
    case 'this-month': return [ymd(new Date(d.getFullYear(), d.getMonth(), 1)), ymd(d)];
    case 'last-month': return [ymd(new Date(d.getFullYear(), d.getMonth() - 1, 1)),
      ymd(new Date(d.getFullYear(), d.getMonth(), 0))];
    case 'date': return DAY_RE.test(from || '') ? [from, from] : [ymd(d), ymd(d)];
    case 'range': {
      const a = DAY_RE.test(from || '') ? from : ymd(d), b = DAY_RE.test(to || '') ? to : a;
      return a <= b ? [a, b] : [b, a];
    }
    case 'all': return ['', ''];
    default: return [ymd(d), ymd(d)];                  // today
  }
}

/**
 * Call records across every inbound route (and refused calls), filtered.
 *   { period, from, to, route: ruleId|'unmatched'|'', status, q }
 * Routes deleted since still have their history; their records are included.
 */
function cdr(f = {}) {
  const calls = require('./calls');
  const [from, to] = periodRange(f.period, f.from, f.to);
  const ids = f.route ? [logId(f.route === 'unmatched' ? null : f.route)] : calls.listIds('inbound-');
  let rows = ids.flatMap((id) => calls.read(id, { from, to, phone: f.q || '' })).filter((r) => !isGhost(r));
  for (const r of rows) r.status = statusOf(r.outcome);
  if (f.status && STATUS[f.status]) rows = rows.filter((r) => r.status === f.status);
  // Which server answered. Records from before serverId was stored match by name.
  if (f.server) rows = rows.filter((r) => r.serverId === f.server || (!r.serverId && f.serverName && r.server === f.serverName));
  rows.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  return { rows, from, to };
}

/** Headline numbers for a set of records. */
function summarize(rows) {
  const out = { total: rows.length, attended: 0, missed: 0, voicemail: 0, ivr: 0, refused: 0, talkSeconds: 0 };
  for (const r of rows) {
    const st = r.status || statusOf(r.outcome);
    out[st] = (out[st] || 0) + 1;
    if (st === 'attended') out.talkSeconds += r.talkSeconds || 0;
  }
  out.answerRate = (out.total - out.refused) ? Math.round(100 * out.attended / (out.total - out.refused)) : 0;
  return out;
}

/** Per route, for the dashboard: live calls, limit, open now, today's counts. */
function routesLive(todayRows) {
  const byRule = {};
  for (const r of todayRows) {
    const id = String(r.campaignId || '').replace(/^inbound-/, '');
    (byRule[id] = byRule[id] || []).push(r);
  }
  return readAll().map((r) => {
    const s = summarize(byRule[r.id] || []);
    return { id: r.id, name: r.name, number: r.number || 'any number', enabled: r.enabled,
      live: activeCount(r.id), maxConcurrent: r.maxConcurrent || 0, open: isOpen(r),
      hoursEnabled: !!(r.hours && r.hours.enabled), today: s.total, attended: s.attended,
      missed: s.missed, voicemail: s.voicemail };
  });
}

/** Recent inbound calls across every rule (and unmatched), newest first. */
function recentCalls(n = 100) {
  const calls = require('./calls');
  const ids = readAll().map((r) => logId(r.id)).concat([logId(null)]);
  return ids.flatMap((id) => calls.recent(id, n + 20)).filter((r) => !isGhost(r))
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, n);
}

module.exports = {
  list, get, save, remove, setEnabled, match, isOpen, handle, recentCalls,
  liveCounts, logId, DAYS, allSources, resolveSources, fromAllowed, ipOf,
  liveCalls, cdr, summarize, routesLive, periodRange, STATUS, statusOf,
  fastlaneNext, fastlaneUsage, fastlaneBlock, serverInfo,
};
