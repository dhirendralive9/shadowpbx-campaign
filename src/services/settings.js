'use strict';
/**
 * Settings store — multi-record.
 *
 * Trunks and servers are lists, each with a name, and one of each is marked
 * active. A single hardcoded trunk was the wrong shape: you need several
 * providers saved and the ability to switch without retyping credentials.
 *
 * JSON file rather than MongoDB for now; migrates when leads/campaigns land.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FILE = process.env.SETTINGS_FILE || path.join(__dirname, '../../config/settings.json');
const newId = () => crypto.randomBytes(6).toString('hex');

const DEFAULTS = {
  trunks: [],
  activeTrunkId: null,
  servers: [],
  activeServerId: null,
  ivr: {
    greeting: 'campaign/greeting',
    confirmKey: '1',
    optOutKey: '2',
    maxGreetings: 2,
    waitSeconds: 8,
  },
  // Firewall preferences. autoTrunks: keep every trunk's SIP sources open in
  // ufw (after a trunk save and every six hours, never removing anything).
  firewall: { autoTrunks: false },
  meta: { updatedAt: null, version: 2 },
};

function readRaw() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') console.error(`settings: ${FILE}: ${e.message}`);
    return null;
  }
}

/** v1 stored a single trunk/pbx object. Convert it to the list form. */
function migrate(raw) {
  if (!raw) return null;
  if (raw.meta && raw.meta.version >= 2) return raw;

  const out = JSON.parse(JSON.stringify(DEFAULTS));
  if (raw.ivr) Object.assign(out.ivr, raw.ivr);

  if (raw.trunk && raw.trunk.host) {
    const t = { id: newId(), name: raw.trunk.name || 'German trunk', ...raw.trunk };
    delete t.name === undefined;
    out.trunks.push(t);
    out.activeTrunkId = t.id;
  }
  if (raw.pbx && raw.pbx.host) {
    const s = {
      id: newId(), name: 'Main ShadowPBX',
      host: raw.pbx.host, port: raw.pbx.port || 5060,
      apiUrl: raw.pbx.apiUrl || '', apiKey: raw.pbx.apiKey || '',
      routeNumber: newRouteNumber([]),
    };
    out.servers.push(s);
    out.activeServerId = s.id;
  }
  out.meta.version = 2;
  return out;
}

function load() {
  const raw = migrate(readRaw());
  if (!raw) return JSON.parse(JSON.stringify(DEFAULTS));
  return {
    ...JSON.parse(JSON.stringify(DEFAULTS)),
    ...raw,
    ivr: { ...DEFAULTS.ivr, ...(raw.ivr || {}) },
    trunks: raw.trunks || [],
    servers: raw.servers || [],
    firewall: { ...DEFAULTS.firewall, ...(raw.firewall || {}) },
    meta: { ...DEFAULTS.meta, ...(raw.meta || {}) },
  };
}

function saveFirewallPrefs(data) {
  const s = load();
  s.firewall = { ...s.firewall, autoTrunks: truthy(Array.isArray(data.autoTrunks)
    ? data.autoTrunks[data.autoTrunks.length - 1] : data.autoTrunks) };
  return persist(s);
}

function persist(s) {
  s.meta.updatedAt = new Date().toISOString();
  s.meta.version = 2;
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
  return s;
}

// ---------------------------------------------------------------- trunks
const truthy = (v) => v === true || v === 'true' || v === 'on' || v === '1' || v === 'yes';

/**
 * Field shapes for anything written into pjsip.conf.
 *
 * The renderer strips line breaks as a last line of defence; these reject
 * nonsense at the door so it never reaches the file at all, and so the user
 * hears about a bad host now rather than from a silent failed registration.
 */
const HOST = /^[A-Za-z0-9.-]{1,253}$/;            // hostname or IPv4
const SIP_USER = /^[A-Za-z0-9._+@=-]{1,128}$/;
const CALLER = /^\+?[0-9]{0,20}$/;
const IP_LIST = /^[0-9A-Za-z:.\/,\s-]*$/;
/**
 * One inbound source: an IPv4/IPv6 address, a CIDR range, or a hostname.
 * Hostnames matter because some carriers (SignalWire) publish no IP list at
 * all and tell you to resolve their SIP domain instead; Asterisk resolves a
 * hostname in an identify match itself.
 */
const SOURCE = /^(?:[0-9.]{7,15}(?:\/\d{1,2})?|[0-9A-Fa-f:]{2,39}(?:\/\d{1,3})?|[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}\.)+[A-Za-z]{2,63})$/;
const sourcesOf = (v) => String(v || '').split(/[\s,]+/).filter(Boolean);
/** Carrier presets, for the form and for telling a user what a trunk is for. */
const PROVIDERS = ['other', 'twilio', 'telnyx', 'signalwire', 'bird', 'vonage', 'sipup'];
function checkTrunk(t) {
  if (t.host && !HOST.test(t.host)) return 'SIP host may only contain letters, digits, dots and hyphens.';
  if (t.user && !SIP_USER.test(t.user)) return 'Username contains characters a SIP account name cannot have.';
  if (t.authUser && !SIP_USER.test(t.authUser)) return 'Auth username contains characters it cannot have.';
  if (t.callerId && !CALLER.test(t.callerId)) return 'Caller ID must be digits, optionally starting with +.';
  if (t.matchIps && !IP_LIST.test(t.matchIps)) return 'Inbound sources must be IP addresses, CIDR ranges or hostnames, separated by commas.';
  for (const src of sourcesOf(t.matchIps)) {
    if (!SOURCE.test(src)) return `"${src}" is not an IP address, CIDR range or hostname.`;
  }
  // A trunk with neither is nothing Asterisk can talk to or recognise.
  if (!t.host && !sourcesOf(t.matchIps).length) {
    return 'Give the trunk a SIP host (to place calls) or inbound sources (to receive them), or both.';
  }
  return null;
}

function saveTrunk(data) {
  const s = load();
  const clean = {
    name: (data.name || '').trim() || 'Unnamed trunk',
    host: (data.host || '').trim(),
    user: (data.user || '').trim(),
    // Some providers authenticate under a different ID than the SIP account
    // name. The generator has always honoured this field; nothing ever saved
    // it, so it was permanently undefined and the account name was used for
    // both. A provider that wants a separate auth ID answers every REGISTER
    // with another 401 and Asterisk gives up for good.
    authUser: (data.authUser || '').trim(),
    port: parseInt(data.port, 10) || 5060,
    transport: data.transport || 'udp',
    // A checkbox sends nothing when unticked, so the form carries a hidden
    // "false" in front of it -- otherwise registration could never be turned
    // off, which is fatal for a provider that authenticates by IP. When the box
    // IS ticked the browser submits both, and the body parser hands back an
    // array, so the last value is the one that counts.
    register: truthy(Array.isArray(data.register)
      ? data.register[data.register.length - 1] : data.register),
    // Who we claim to be in the From header.
    //   auto     — account name when we authenticate, caller ID when we do not
    //   user     — always the account name
    //   callerid — always the caller ID
    // This is the single most common cause of a 403 on the INVITE from a trunk
    // that is otherwise configured correctly, and no two providers agree on
    // which they want, so it has to be settable rather than inferred.
    fromUser: ['auto', 'user', 'callerid'].includes(data.fromUser) ? data.fromUser : 'auto',
    // How the dialled number is written in the INVITE.
    //   e164  — +4917685594635   (most international carriers)
    //   plain — 4917685594635    (carriers that reject the plus)
    //   intl  — 004917685594635  (European carriers that want the 00 prefix)
    // A carrier that dislikes the format rejects the INVITE instantly, which
    // looks identical to an authentication failure from the outside.
    numberFormat: ['e164', 'plain', 'intl'].includes(data.numberFormat) ? data.numberFormat : 'e164',
    // Line support puts a ;line= parameter in the REGISTER's Contact so the
    // provider's inbound calls come back on that binding. It is optional here
    // -- inbound is already matched by the identify section -- and a strict
    // registrar can refuse the extra parameter outright. On by default,
    // because that is what the trunks that currently work are using.
    lineSupport: truthy(Array.isArray(data.lineSupport)
      ? data.lineSupport[data.lineSupport.length - 1] : data.lineSupport),
    // Where the provider's inbound calls come FROM: IPs, CIDR ranges or
    // hostnames. The SIP host is always included; these are added to it.
    matchIps: sourcesOf(data.matchIps).join(', '),
    provider: PROVIDERS.includes(data.provider) ? data.provider : 'other',
    callerId: (data.callerId || '').trim(),
  };
  const bad = checkTrunk(clean);
  if (bad) return { ok: false, error: bad };
  if (/[\r\n]/.test(String(data.pass || ''))) {
    return { ok: false, error: 'The password cannot contain a line break.' };
  }

  const existing = data.id ? s.trunks.find((t) => t.id === data.id) : null;
  if (existing) {
    // Blank password means "unchanged" — don't wipe a stored secret.
    if ((data.pass || '').trim()) clean.pass = data.pass.trim();
    Object.assign(existing, clean);
  } else {
    clean.id = newId();
    clean.pass = (data.pass || '').trim();
    s.trunks.push(clean);
    if (!s.activeTrunkId) s.activeTrunkId = clean.id;
  }
  return persist(s);
}

function deleteTrunk(id) {
  const s = load();
  s.trunks = s.trunks.filter((t) => t.id !== id);
  if (s.activeTrunkId === id) s.activeTrunkId = s.trunks[0] ? s.trunks[0].id : null;
  return persist(s);
}

function setActiveTrunk(id) {
  const s = load();
  if (s.trunks.some((t) => t.id === id)) s.activeTrunkId = id;
  return persist(s);
}

// ---------------------------------------------------------------- servers
/**
 * A 12-digit number this module owns and the PBX routes.
 *
 * Confirmed press-1 calls are sent here; on the PBX it is an inbound route
 * pointing at the ring group or queue, which then picks the agent. Generated
 * rather than typed so two campaign servers can never share one, and so the
 * number means nothing to anyone who dials it by accident.
 */
function newRouteNumber(servers) {
  const taken = new Set((servers || []).map((x) => x.routeNumber).filter(Boolean));
  for (let i = 0; i < 50; i++) {
    // Leading digit 1-9: some dialplans treat a leading 0 as a prefix.
    const n = String(crypto.randomInt(1, 10))
      + String(crypto.randomInt(0, 1e11)).padStart(11, '0');
    if (!taken.has(n)) return n;
  }
  return String(Date.now()).slice(-12);
}

function saveServer(data) {
  const s = load();
  const clean = {
    name: (data.name || '').trim() || 'Unnamed server',
    host: (data.host || '').trim(),
    port: parseInt(data.port, 10) || 5060,
    // Agents come from the ring group or queue behind apiUrl, so there is no
    // single extension to dial any more.
    apiUrl: (data.apiUrl || '').trim(),
    // Optional: only needed when the PBX advertises a URL we cannot reach,
    // which happens behind a proxy that rewrites the host.
    wsUrl: (data.wsUrl || '').trim(),
    // How often to ask the PBX for agent availability when the WebSocket is
    // not carrying it. A busy PBX does not want a request every five seconds
    // from every campaign server, and availability that is a minute old is
    // still far better than none.
    agentPollSeconds: Math.max(5, Math.min(600, parseInt(data.agentPollSeconds, 10) || 60)),
  };
  if (clean.host && !HOST.test(clean.host)) {
    return { ok: false, error: 'SIP host may only contain letters, digits, dots and hyphens.' };
  }
  for (const u of [clean.apiUrl, clean.wsUrl]) {
    if (u && !/^(https?|wss?):\/\/[^\s]+$/i.test(u)) {
      return { ok: false, error: 'API and WebSocket URLs must start with http(s):// or ws(s)://.' };
    }
  }
  const existing = data.id ? s.servers.find((x) => x.id === data.id) : null;
  if (existing) {
    if ((data.apiKey || '').trim()) clean.apiKey = data.apiKey.trim();
    Object.assign(existing, clean);
    // Keep the route number across edits: it is already configured on the PBX.
    if (!existing.routeNumber) existing.routeNumber = newRouteNumber(s.servers);
  } else {
    clean.id = newId();
    clean.apiKey = (data.apiKey || '').trim();
    clean.routeNumber = newRouteNumber(s.servers);
    s.servers.push(clean);
    if (!s.activeServerId) s.activeServerId = clean.id;
  }
  return persist(s);
}

/** Mint a fresh route number — only when the PBX side is being rebuilt. */
function regenerateRoute(id) {
  const s = load();
  const sv = s.servers.find((x) => x.id === id);
  if (!sv) return s;
  sv.routeNumber = newRouteNumber(s.servers.filter((x) => x.id !== id));
  return persist(s);
}

function deleteServer(id) {
  const s = load();
  s.servers = s.servers.filter((x) => x.id !== id);
  if (s.activeServerId === id) s.activeServerId = s.servers[0] ? s.servers[0].id : null;
  return persist(s);
}

function setActiveServer(id) {
  const s = load();
  if (s.servers.some((x) => x.id === id)) s.activeServerId = id;
  return persist(s);
}

function saveIvr(data) {
  const s = load();
  s.ivr = {
    greeting: (data.greeting || '').trim() || s.ivr.greeting,
    confirmKey: (data.confirmKey || '1').trim(),
    optOutKey: (data.optOutKey || '2').trim(),
    maxGreetings: Math.max(1, Math.min(5, parseInt(data.maxGreetings, 10) || 2)),
    waitSeconds: Math.max(3, Math.min(30, parseInt(data.waitSeconds, 10) || 8)),
  };
  return persist(s);
}

const activeTrunk = (s) => (s.trunks || []).find((t) => t.id === s.activeTrunkId) || null;
const activeServer = (s) => (s.servers || []).find((x) => x.id === s.activeServerId) || null;

/** What's missing before a call can be placed. */
function validate(s) {
  const missing = [];
  const t = activeTrunk(s), sv = activeServer(s);
  if (!t) missing.push('an active trunk');
  else {
    if (!t.host) missing.push('trunk host');
    if (!t.user) missing.push('trunk username');
    // An IP-authenticated trunk has no password by design -- demanding one
    // leaves "not ready to place calls" on screen forever on a trunk that is
    // working. What such a trunk does need is a caller ID: without it the From
    // header falls back to the account name and the provider answers 403.
    if (t.register && !t.pass) missing.push('trunk password');
    if (!t.register && !t.callerId) missing.push('trunk caller ID');
  }
  if (!sv) missing.push('an active server');
  else {
    if (!sv.host) missing.push('server host');
    // Without the agent API there is no way to know how many agents are free,
    // and a campaign that cannot see that is a campaign that abandons calls.
    if (!sv.apiUrl) missing.push('server agent API URL');
  }
  return missing;
}

module.exports = {
  load, persist, validate, activeTrunk, activeServer,
  saveTrunk, deleteTrunk, setActiveTrunk,
  saveServer, deleteServer, setActiveServer, regenerateRoute,
  saveIvr, saveFirewallPrefs, DEFAULTS, FILE, newId, sourcesOf, PROVIDERS, SOURCE,
};
