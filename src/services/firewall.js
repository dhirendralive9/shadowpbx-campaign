'use strict';
/**
 * Host firewall (ufw), managed from the UI.
 *
 * This is root-level power behind a web login, so every path is defensive:
 *
 *  - ufw is run with execFile and an argument array. No shell, and every
 *    value is validated against a strict shape before it becomes an argument.
 *  - Lockout guards. The UI refuses to block, delete or leave closed the SSH
 *    port or the port the UI itself is being used through, and enabling the
 *    firewall first adds allow rules for both. A firewall page that can cut
 *    off the only way back in is worse than no firewall page.
 *  - Deletes are by rule number but verified against the rule text the user
 *    was looking at, because numbers shift whenever a rule is added.
 *
 * Deny rules are inserted at the top: ufw stops at the first match, so a deny
 * appended after "allow 5060 from anywhere" would never take effect.
 */
const { execFile } = require('child_process');
const dns = require('dns').promises;
const fs = require('fs');

const UFW = process.env.UFW_BIN || 'ufw';

function run(args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    execFile(UFW, args, { timeout: timeoutMs, env: { ...process.env, LC_ALL: 'C' } }, (err, stdout, stderr) => {
      const out = `${stdout || ''}${stderr || ''}`.trim();
      if (err && err.code === 'ENOENT') return resolve({ ok: false, missing: true, out: 'ufw is not installed.' });
      resolve({ ok: !err, out });
    });
  });
}

// ------------------------------------------------------------- shapes
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const IPV6 = /^[0-9A-Fa-f:]{2,39}$/;
function validSource(v) {
  if (!v || v === 'any') return true;
  const [ip, bits] = String(v).split('/');
  if (IPV4.test(ip)) return bits === undefined || (/^\d+$/.test(bits) && +bits >= 0 && +bits <= 32);
  if (IPV6.test(ip) && ip.includes(':')) return bits === undefined || (/^\d+$/.test(bits) && +bits <= 128);
  return false;
}
function validPort(v) {
  if (!v) return true;                            // blank = every port
  const m = /^(\d{1,5})(?::(\d{1,5}))?$/.exec(String(v));
  if (!m) return false;
  const a = +m[1], b = m[2] ? +m[2] : a;
  return a >= 1 && b <= 65535 && a <= b;
}
const COMMENT = /^[A-Za-z0-9 _.,:()\/+-]{0,60}$/;

// ------------------------------------------------------------- status
/**
 * `ufw status numbered`, one object per rule:
 *   [ 2] 5060/udp                   ALLOW IN    54.172.60.0/30             # twilio
 */
function parseRules(out) {
  const rules = [];
  for (const line of String(out).split('\n')) {
    const m = /^\[\s*(\d+)\]\s+(.+?)\s{2,}(ALLOW|DENY|REJECT|LIMIT)(?:\s+(IN|OUT|FWD))?\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    let from = m[5], comment = '';
    const hash = from.indexOf('#');
    if (hash >= 0) { comment = from.slice(hash + 1).trim(); from = from.slice(0, hash).trim(); }
    const to = m[2].trim();
    const v6 = /\(v6\)/.test(to) || /\(v6\)/.test(from);
    const toClean = to.replace(/\s*\(v6\)/, '').trim();
    const pm = /^(\d+(?::\d+)?)(?:\/(tcp|udp))?$/.exec(toClean);
    rules.push({
      num: +m[1],
      to: toClean,
      port: pm ? pm[1] : '',                       // '' = all ports (to "Anywhere")
      proto: pm ? (pm[2] || 'any') : 'any',
      action: m[3].toLowerCase(),
      direction: (m[4] || 'IN').toLowerCase(),
      from: from.replace(/\s*\(v6\)/, '').trim(),
      v6,
      comment,
      text: line.replace(/^\[\s*\d+\]\s*/, '').trim(),
    });
  }
  return rules;
}

async function status() {
  const v = await run(['status', 'verbose']);
  if (v.missing) return { installed: false, active: false, rules: [], defaults: '' };
  if (!v.ok) return { installed: true, active: false, rules: [], defaults: '', error: v.out };
  const active = /Status:\s*active/i.test(v.out);
  const defaults = (/^Default:\s*(.+)$/m.exec(v.out) || [])[1] || '';
  const n = active ? await run(['status', 'numbered']) : { out: '' };
  return { installed: true, active, defaults, rules: parseRules(n.out) };
}

// ------------------------------------------------------ lockout guards
function sshPort() {
  try {
    const conf = fs.readFileSync('/etc/ssh/sshd_config', 'utf8');
    const m = /^\s*Port\s+(\d+)/mi.exec(conf);
    if (m) return m[1];
  } catch (e) { /* default */ }
  return '22';
}

/**
 * Ports that must never be closed from here: SSH, and whatever the browser
 * reached this page through (80/443 behind nginx, the app port otherwise).
 */
function protectedPorts(ctx = {}) {
  const ports = [{ port: sshPort(), proto: 'tcp', why: 'SSH' }];
  if (ctx.viaProxy) {
    ports.push({ port: '443', proto: 'tcp', why: 'HTTPS (this UI)' });
    ports.push({ port: '80', proto: 'tcp', why: 'HTTP (certificate renewals)' });
  } else if (ctx.appPort) {
    ports.push({ port: String(ctx.appPort), proto: 'tcp', why: 'this UI' });
  }
  return ports;
}

const portCovers = (rulePort, port) => {
  if (!rulePort) return true;
  const [a, b] = rulePort.split(':').map(Number);
  return +port >= a && +port <= (b || a);
};
const protoCovers = (ruleProto, proto) => ruleProto === 'any' || ruleProto === proto;
function ip4ToInt(ip) { return ip.split('.').reduce((n, o) => (n << 8) + +o, 0) >>> 0; }
function sourceCovers(from, ip) {
  if (!from || /^anywhere/i.test(from) || from === 'any') return true;
  if (!ip || !IPV4.test(ip)) return false;
  const [net, bits] = from.split('/');
  if (!IPV4.test(net)) return false;
  const b = bits === undefined ? 32 : +bits;
  const mask = b === 0 ? 0 : (~0 << (32 - b)) >>> 0;
  return (ip4ToInt(net) & mask) === (ip4ToInt(ip) & mask);
}

/** Is this port open to the whole internet (or to `ip`) under these rules? */
function isOpenFor(rules, port, proto, ip) {
  for (const r of rules.filter((x) => !x.v6 && x.direction === 'in')) {
    if (!portCovers(r.port, port) || !protoCovers(r.proto, proto)) continue;
    if (!sourceCovers(r.from, ip) && !/^anywhere/i.test(r.from)) continue;
    return r.action === 'allow' || r.action === 'limit';   // first match wins
  }
  return false;
}

// -------------------------------------------------------------- change
function ruleArgs({ action, from, port, proto, comment }) {
  const args = [action];
  args.push('from', from && from !== 'any' ? from : 'any');
  args.push('to', 'any');
  if (port) args.push('port', String(port));
  if (proto && proto !== 'any') args.push('proto', proto);
  else if (port && String(port).includes(':')) args.push('proto', 'udp');   // ufw needs one for a range
  if (comment) args.push('comment', comment);
  return args;
}

/**
 * Add a rule. ctx: { adminIp, viaProxy, appPort } for the lockout check.
 */
async function addRule(input, ctx = {}) {
  const rule = {
    action: input.action === 'deny' ? 'deny' : 'allow',
    from: String(input.from || '').trim() || 'any',
    port: String(input.port || '').trim(),
    proto: ['tcp', 'udp'].includes(input.proto) ? input.proto : 'any',
    comment: String(input.comment || '').trim(),
  };
  if (!validSource(rule.from)) return { ok: false, error: `"${rule.from}" is not an IP address or CIDR range.` };
  if (!validPort(rule.port)) return { ok: false, error: `"${rule.port}" is not a port (1-65535) or range like 10000:20000.` };
  if (!COMMENT.test(rule.comment)) return { ok: false, error: 'The note may only use letters, digits, spaces and . , : ( ) / + - _' };
  if (rule.port.includes(':') && rule.proto === 'any') {
    return { ok: false, error: 'A port range needs a protocol: pick UDP or TCP.' };
  }

  if (rule.action === 'deny') {
    for (const p of protectedPorts(ctx)) {
      const hitsPort = portCovers(rule.port, p.port) && protoCovers(rule.proto, p.proto);
      const hitsWho = rule.from === 'any' || sourceCovers(rule.from, ctx.adminIp);
      if (hitsPort && hitsWho) {
        return { ok: false, error: `Refused: this would block ${p.why} (port ${p.port})`
          + `${rule.from === 'any' ? '' : ' for the address you are connected from'}. `
          + 'Do it from the server shell if you really mean to.' };
      }
    }
  }

  const st = await status();
  if (!st.installed) return { ok: false, error: 'ufw is not installed. Install it with: apt install ufw' };
  // ufw stops at the first match: a deny must go in front of the allows.
  const args = rule.action === 'deny' && st.rules.length
    ? ['insert', '1', ...ruleArgs(rule)] : ruleArgs(rule);
  const r = await run(args);
  if (!r.ok) return { ok: false, error: `ufw refused: ${r.out}` };
  if (/Skipping/i.test(r.out)) return { ok: true, message: 'That rule already exists.' };
  return { ok: true, message: `${rule.action === 'allow' ? 'Allowed' : 'Blocked'} `
    + `${rule.port ? 'port ' + rule.port + (rule.proto !== 'any' ? '/' + rule.proto : '') : 'all ports'} `
    + `from ${rule.from === 'any' ? 'anywhere' : rule.from}.` };
}

/** Delete rule `num`, but only if it is still the rule the user saw. */
async function deleteRule(num, expectedText, ctx = {}) {
  if (!/^\d{1,4}$/.test(String(num))) return { ok: false, error: 'Invalid rule number.' };
  const st = await status();
  const target = st.rules.find((r) => r.num === +num);
  if (!target || target.text !== String(expectedText || '').trim()) {
    return { ok: false, error: 'The rules changed since this page loaded — nothing was deleted. Check the list and try again.' };
  }
  if (st.active && (target.action === 'allow' || target.action === 'limit')) {
    const rest = st.rules.filter((r) => r.num !== target.num);
    for (const p of protectedPorts(ctx)) {
      if (isOpenFor(st.rules, p.port, p.proto, ctx.adminIp) && !isOpenFor(rest, p.port, p.proto, ctx.adminIp)) {
        return { ok: false, error: `Refused: this rule is what keeps ${p.why} (port ${p.port}) open for you. `
          + 'Add another rule for it first, or remove this one from the server shell.' };
      }
    }
  }
  const r = await run(['--force', 'delete', String(num)]);
  return r.ok ? { ok: true, message: `Deleted: ${target.text}` } : { ok: false, error: `ufw refused: ${r.out}` };
}

/** Enable, after making sure SSH and the UI's own port are allowed. */
async function enable(ctx = {}) {
  const st = await status();
  if (!st.installed) return { ok: false, error: 'ufw is not installed. Install it with: apt install ufw' };
  const added = [];
  // Rules can be added while ufw is inactive; they apply the moment it starts.
  // `ufw show added` lists them as commands ("ufw allow 22/tcp", "ufw allow
  // from 1.2.3.4 to any port 22 proto tcp"). Any existing allow/limit for the
  // port counts -- including one restricted to the admin's IP, which must not
  // be widened to the whole internet behind their back.
  const shown = (await run(['show', 'added'])).out.split('\n');
  for (const p of protectedPorts(ctx)) {
    const re = new RegExp(`\\b(allow|limit)\\b.*(\\s${p.port}(/${p.proto})?(\\s|$)|port ${p.port}(\\s|$))`);
    if (shown.some((l) => re.test(l) && !new RegExp(`proto (?!${p.proto})`).test(l))) continue;
    const r = await run(['allow', `${p.port}/${p.proto}`, 'comment', p.why.replace(/[^A-Za-z0-9 ()]/g, '')]);
    if (!r.ok) return { ok: false, error: `Could not pre-allow ${p.why}: ${r.out}. Firewall left off.` };
    added.push(`${p.port}/${p.proto} (${p.why})`);
  }
  const r = await run(['--force', 'enable']);
  if (!r.ok) return { ok: false, error: `ufw refused: ${r.out}` };
  return { ok: true, message: `Firewall enabled.${added.length ? ' Added first so you stay connected: ' + added.join(', ') + '.' : ''}` };
}

async function disable() {
  const r = await run(['disable']);
  return r.ok ? { ok: true, message: 'Firewall disabled — every port is reachable until you enable it again.' }
    : { ok: false, error: `ufw refused: ${r.out}` };
}

// --------------------------------------------------------- suggestions
/**
 * What this server needs open, derived from its own configuration: SIP from
 * each trunk's provider (host plus inbound sources, hostnames resolved now),
 * the RTP range for audio, SSH and the UI.
 */
async function suggestions(settings, ctx = {}, rules = []) {
  const out = [];
  const st = require('./settings');
  for (const p of protectedPorts(ctx)) {
    out.push({ group: 'Access', label: p.why, from: 'any', port: p.port, proto: p.proto, comment: p.why });
  }
  out.push({ group: 'Audio', label: 'RTP media (call audio)', from: 'any', port: rtpRange(), proto: 'udp',
    comment: 'RTP media', note: 'Carriers send audio from wide, changing ranges, so this is normally open to all.' });

  // Inbound numbers name their provider's IPs directly; treat each like a trunk.
  let rules2 = [];
  try { rules2 = require('./inbound').list(); } catch (e) { rules2 = []; }
  const origins = (settings.trunks || []).map((t) => ({ name: t.name, host: t.host, matchIps: t.matchIps }))
    .concat(rules2.filter((r) => r.sources).map((r) => ({ name: `Inbound ${r.name}`, host: '', matchIps: r.sources })));
  for (const t of origins) {
    const sources = [t.host].concat(st.sourcesOf(t.matchIps)).filter(Boolean);
    for (const src of [...new Set(sources)]) {
      let ips = [];
      if (validSource(src)) ips = [src];
      else {
        try { ips = (await dns.lookup(src, { all: true, family: 4 })).map((a) => a.address); }
        catch (e) { out.push({ group: 'SIP', label: `${t.name}: ${src}`, error: `could not resolve ${src}` }); continue; }
      }
      for (const ip of ips) {
        out.push({ group: 'SIP', label: `${t.name}${src !== ip ? ' (' + src + ')' : ''}`, from: ip, port: '5060',
          proto: 'udp', comment: `SIP ${t.name}`.replace(/[^A-Za-z0-9 _.,:()\/+-]/g, '').slice(0, 60) });
      }
    }
  }
  for (const s of out) {
    if (s.error) continue;
    s.present = rules.some((r) => !r.v6 && r.action === 'allow' && portCovers(r.port, s.port.split(':')[0])
      && protoCovers(r.proto, s.proto) && (/^anywhere/i.test(r.from) || r.from === s.from
        || (s.from !== 'any' && sourceCovers(r.from, s.from))));
  }
  return out;
}

function rtpRange() {
  try {
    const conf = fs.readFileSync('/etc/asterisk/rtp.conf', 'utf8');
    const a = /^\s*rtpstart\s*=\s*(\d+)/m.exec(conf), b = /^\s*rtpend\s*=\s*(\d+)/m.exec(conf);
    if (a && b) return `${a[1]}:${b[1]}`;
  } catch (e) { /* default */ }
  return '10000:20000';
}

/**
 * Open SIP (5060/udp) for a list of sources -- IPs, ranges or hostnames,
 * which are resolved now. Only when the firewall is on: when it is off,
 * everything is already reachable and adding rules would only clutter it.
 */
async function openSources(sources, label, ctx = {}) {
  const st = await status();
  if (!st.installed || !st.active) return { added: [], failed: [], skipped: true };
  const added = [], failed = [];
  for (const src of sources) {
    let ips = [];
    if (validSource(src)) ips = [src];
    else {
      try { ips = (await dns.lookup(src, { all: true, family: 4 })).map((a) => a.address); }
      catch (e) { failed.push(`${src} (could not resolve)`); continue; }
    }
    for (const ip of ips) {
      const covered = st.rules.some((r) => !r.v6 && r.action === 'allow' && portCovers(r.port, '5060')
        && protoCovers(r.proto, 'udp') && (/^anywhere/i.test(r.from) || r.from === ip || sourceCovers(r.from, ip)));
      if (covered) continue;
      const r = await addRule({ action: 'allow', from: ip, port: '5060', proto: 'udp',
        comment: `SIP ${label}`.replace(/[^A-Za-z0-9 _.,:()\/+-]/g, '').slice(0, 60) }, ctx);
      (r.ok ? added : failed).push(r.ok ? ip : `${ip} (${r.error})`);
    }
  }
  return { added, failed, skipped: false };
}

/** Add every missing suggested rule (or just the SIP ones). Never deletes. */
async function applySuggestions(settings, ctx = {}, onlyGroup = '') {
  const st = await status();
  const list = await suggestions(settings, ctx, st.rules);
  const added = [], failed = [];
  for (const s of list) {
    if (s.error || s.present || (onlyGroup && s.group !== onlyGroup)) continue;
    const r = await addRule({ action: 'allow', from: s.from, port: s.port, proto: s.proto, comment: s.comment }, ctx);
    (r.ok ? added : failed).push(`${s.port}/${s.proto} from ${s.from === 'any' ? 'anywhere' : s.from}${r.ok ? '' : ' (' + r.error + ')'}`);
  }
  return { ok: !failed.length, added, failed,
    message: added.length ? `Opened: ${added.join(', ')}.` : 'Nothing missing.',
    error: failed.length ? `Could not add: ${failed.join('; ')}` : '' };
}

module.exports = {
  status, addRule, deleteRule, enable, disable, suggestions, applySuggestions, openSources,
  protectedPorts, parseRules, isOpenFor, validSource, validPort, sshPort,
};
