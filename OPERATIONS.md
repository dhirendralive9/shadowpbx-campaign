# Operations and troubleshooting

Day-to-day commands for a running campaign server, and the failures we have
actually hit, with what each one looks like from the outside.

Paths assume the repo at `/root/shadowpbx-campaign` and the service
`shadowpbx-campaign`.

---

## Services

```bash
systemctl status  shadowpbx-campaign        # web UI + ARI engine
systemctl restart shadowpbx-campaign
systemctl restart asterisk

systemctl is-active asterisk shadowpbx-campaign
```

The app keeps login sessions in memory, so a restart logs everyone out. If the
UI suddenly asks you to log in mid-task, the service restarted — check the
journal for a crash rather than assuming the session expired.

## Logs

```bash
journalctl -u shadowpbx-campaign -f          # live
journalctl -u shadowpbx-campaign -n 50 -f    # last 50, then follow
journalctl -u shadowpbx-campaign -S "10 min ago"
journalctl -u asterisk -f
```

Asterisk's SIP detail does not go to journald. For that:

```bash
asterisk -rvvv                  # then, at the CLI prompt:
#   pjsip set logger on         # every SIP packet in and out
#   pjsip set logger off
```

Inside the Asterisk CLI only Asterisk commands work — `ls`, `grep` and `ldd`
are shell commands and will be rejected there. `exit` leaves the CLI.

Log files land in `/var/log/asterisk/`, named `messages.log` or `full` depending
on how Asterisk was installed.

## Health checks

```bash
# ARI — the interface the campaign engine drives Asterisk through
asterisk -rx "module show like ari"      | grep -E '^res_ari\.so|^res_stasis'
PASS=$(grep '^ARI_PASS=' /root/shadowpbx-campaign/.env | cut -d= -f2-)
curl -s -o /dev/null -w "ARI: %{http_code}\n" -u campaign:"$PASS" \
  http://127.0.0.1:8088/ari/api-docs/resources.json      # want 200

# PJSIP — how every call leaves the box
asterisk -rx "module show like pjsip" | tail -2          # want ~51 modules
asterisk -rx "pjsip show endpoints"
asterisk -rx "pjsip show contacts"                       # want Avail + an RTT
asterisk -rx "pjsip show registrations"                  # empty is correct for IP auth
```

`curl` returning 200 is the only check that proves the app can place a call.
Module lists can look healthy while ARI is unreachable over HTTP.

## Stored settings

Trunks, servers and IVR settings live in `config/settings.json`, not in
`/etc/asterisk`. Reinstalling Asterisk does not lose them; saving a trunk in the
UI regenerates `/etc/asterisk/pjsip.conf` from them.

```bash
cd /root/shadowpbx-campaign
node -e 'const s=require("./config/settings.json");console.log(s.trunks.map(t=>
  ({name:t.name,host:t.host,register:t.register,hasPass:!!t.pass,cid:t.callerId})))'

# rewrite pjsip.conf from stored settings without touching the UI
node -e 'const st=require("./src/services/settings"),a=require("./src/services/asterisk");
a.applySettings(st.load()).then(r=>console.log(r))'
```

## Test calls

Three ways, in increasing distance from the real campaign path.

**1. From the UI** — Trunks tab, *Test call*. Uses ARI, exactly as campaigns do.
Place the call, press `1` when the audio plays. This is the one that matters.

**2. From the Asterisk CLI**, no app involved — proves trunk, audio and DTMF:

```bash
asterisk -rx 'channel originate PJSIP/+<number>@trunk-<id> extension s@dtmf-test'
```

Watch the result in `asterisk -rvvv`. Prints `SUCCESS - key 1 received`, or
`FAILED - got ""` when no key arrives.

**3. Audio only**, no keypress:

```bash
asterisk -rx 'channel originate PJSIP/+<number>@trunk-<id> application Playback campaign/test'
```

Endpoint syntax matters: `PJSIP/<number>@<endpoint>`. Written the other way
round, `PJSIP/<endpoint>/<number>`, Asterisk reads the number as the name of a
contact record and the call dies before any INVITE leaves.

## Audio

Sounds live in `/var/lib/asterisk/sounds/campaign/`. Asterisk wants 8 kHz mono
16-bit WAV; anything else plays as silence or noise.

```bash
sox in.wav -r 8000 -c 1 -b 16 /var/lib/asterisk/sounds/campaign/greeting.wav
ls -la /var/lib/asterisk/sounds/campaign/
```

`Playback` takes the name without the extension: `campaign/test`, not
`campaign/test.wav`.

`test.wav` is built in. It is restored on startup if deleted and cannot be
renamed or overwritten from the Audio tab, so there is always something to test
a trunk with.

---

# Failures we have hit

## Test call sticks on "Placing the call…"

The page is waiting on a status it never gets. Check the journal: if the service
restarted at that moment, the ARI client crashed the process. The cause is
always upstream of the app — ARI unreachable, or not loaded at all.

## ARI not loaded

```
Cannot reach ARI at http://127.0.0.1:8088 — the HTTP server is up but ARI is not loaded
```

Packaged Asterisk builds often ship without ARI, and there is no package to add
afterwards. `module show like ari` showing only `res_ari_model.so` is this case:
that one module loads by itself and makes a naive check pass.

Fix: build Asterisk with ARI.

```bash
sudo bash scripts/install-asterisk-source.sh
```

## PJSIP loads zero modules after a source build

```
undefined symbol: pjsip_endpt_send_request2
```

A distro package left an older `libasteriskpj.so.2` in the multiarch directory,
which the linker searches before `/usr/lib`. The new modules resolve against the
old library. `ldd` reports nothing missing, because the library is found — just
out of date.

```bash
ldconfig -p | grep -i asteriskpj        # two paths means this is it
dpkg -S libasteriskpj.so.2              # names the package that put it there
mv /usr/lib/x86_64-linux-gnu/libasteriskpj.so.2 /root/
mv /usr/lib/x86_64-linux-gnu/libasteriskpj.so   /root/
ldconfig && systemctl restart asterisk
apt-mark hold asterisk22 asterisk22-core asterisk22-configs
```

The hold matters: an `apt upgrade` restores that library and breaks PJSIP again,
with nothing to connect the breakage to the upgrade.

## "missing separator" building Asterisk

```
makeopts:235: *** missing separator.  Stop.
```

`configure` ran on a dirty tree and captured pjproject's build output into a
variable, leaving a line that is not `VAR=value`. Every make command then fails,
including `make distclean`, which is how you would try to recover.

Re-extract rather than repair:

```bash
cd /usr/src && rm -rf asterisk-22.*/ && tar xzf asterisk-22-current.tar.gz
cd asterisk-22.*/ && ./configure --with-jansson-bundled --with-pjproject-bundled
grep -n PJPROJECT_INCLUDE makeopts     # must be -I paths, not "[pjproject] Rebuilding"
```

## The server locks up while compiling

`ps` and `free` stop answering and SSH hangs. The build ran one compiler per
core and exhausted RAM. Restart from the provider's control panel, then build
with one job:

```bash
nice -n 19 make -j1 && make install && ldconfig
```

Roughly 1.5 GB per parallel job. On a 2 GB box that means `-j1`, whatever
`nproc` says. Run it inside `screen` so a dropped connection doesn't lose it.

Do not run `make samples` or `make config` on a box that already has Asterisk
configured: the first overwrites `/etc/asterisk`, the second drops an init
script next to the packaged systemd unit.

## Trunk status stays "—" and never registers

```
pjsip show registrations   →   No objects found.
```

Usually "Register with the provider" ticked on a trunk with no password.
Asterisk refuses the registration object and reports nothing at all.

An IP-authenticated account ("IP to IP") never registers. For those: untick
Register, leave the password empty, and **set the Caller ID**. Without it the
From header falls back to the account name, and IP-authenticated providers
answer `403 Forbidden` on the INVITE — long after the trunk itself looks healthy.

Also check the SIP host is the provider's hostname. A provider portal showing
your own server's IP under "host" means the IP they accept traffic from, not an
address to send to.

## Departments — several servers, one flow

Each server on `/servers` is a department with its own PBX and its own
inbound route number. Every one gets its own hand-off panel showing the route
to configure, a copy button, and live agent counts, because that number has
to exist on that PBX before any call can land there.

Routing is set per IVR key, in the **Department** column:

    press 1  -> transfer -> Recovery   (route 900100100100)
    press 2  -> transfer -> Sales      (route 900200200200)
    press 3  -> transfer -> campaign default

A key left on *campaign default* goes to whatever the campaign's Default
server is, which is how every flow written before departments existed keeps
working untouched.

A key naming a server that has since been deleted falls back to the campaign
default rather than dropping the call — the lead already pressed a key and is
waiting, and reaching the wrong desk beats reaching nobody. Saving a flow
reports those keys so they can be repointed, and the flow list shows where
each key actually routes rather than only what its label says.

The server list is read fresh for each call, so a department added or renamed
mid-campaign takes effect on the next call rather than the next restart.

Agent availability is still counted per server, so a campaign paces against
the queue it actually dials into.

## Retries

A lead is dialled again when all of these hold:

- its status is not `done` (transferred), `dnc` (opted out) or `removed`
- its attempt count is within **Retry attempts**
- **Retry delay** has passed since its last attempt

So failed calls and answering machines *are* retried: both leave the lead as
`called`, which is a retryable state. Only a transfer, an opt-out or a
removal takes a number out of the rotation for good.

Calls that never reached anyone -- infrastructure failures and carrier
congestion -- are not charged an attempt at all, so they come back round
immediately rather than waiting out the delay.

**Retry attempts** goes up to 99. Different operations have genuinely
different needs -- a recovery desk working a consented list redials far more
than a cold sales campaign -- so the number is the operator's to set. It
counts redials *after* the first call, so 0 means call once and stop.

Two things worth watching at high values: a number that never answers will
keep cycling and hold capacity that new leads could use, and the campaign
cannot reach `done` until every lead is exhausted. Retry delay is the lever
for both.

**A campaign that has dialled its whole list once stays running and waits.**
It shows "Waiting to retry — N leads still to call, next one due in about M
minutes" and starts again when the delay expires. It is only marked `done`
when no lead can ever become due again.

If a campaign was marked `done` before this behaviour existed, its retries
never ran. Press **Start** on it: the leads are intact and their attempt
counts are correct, so it picks up the retries from where it left off.

## CPS — calls per second

Set **Carrier CPS limit** on the campaign to whatever the provider allows.
Ask them; do not guess. It is their limit, not a preference.

This is separate from concurrency, and the two are easy to confuse:

- **Max concurrent** is how many calls may be *up at once*.
- **CPS** is how many *new* calls may be started *per second*.

A carrier can happily hold 200 simultaneous calls and still reject the
eleventh INVITE in a given second. Go over the CPS limit and the surplus
comes back `503` / hangup cause 34, which from this side is
indistinguishable from congestion or a broken trunk.

The dialler hands out dial slots from a running cursor, so spacing holds
across ticks as well as within one -- ten calls at the end of one tick and
ten at the start of the next is still twenty in a second, and that counts.
A call waiting for its slot shows as *waiting its turn* on the dashboard and
holds its concurrency slot while it waits, so it cannot be dialled twice.

Note the limit is per campaign. Two campaigns on the same trunk each get
their own budget and will together exceed what the carrier allows, so run one
campaign per trunk unless you split the limit between them by hand.

## "Cannot reach ARI" while a campaign is running

Asterisk's HTTP server is not answering. The campaign engine cannot place
calls without it, so the campaign pauses itself after ten consecutive
failures rather than spinning.

**First, check whether Asterisk is actually the problem** — it usually is not.

A `TimeoutError` on a request to `127.0.0.1` does not mean the server failed
to answer. It means this Node process did not read the reply within five
seconds. Node is single-threaded: enough synchronous work on the event loop
(parsing a large lead list, reading a day of call records) and a localhost
round trip that normally takes a millisecond never completes, while Asterisk
sits there perfectly healthy having answered immediately.

So if `systemctl status asterisk` shows it running and `http show status`
shows ARI enabled, the PBX is fine and the campaign engine was CPU-starved.
Lower the concurrency, and make sure you are past the commit that caches the
lead list.

A `ConnectionRefused` or `ECONNREFUSED`, by contrast, really is Asterisk.

Work through these in order:

```
systemctl status asterisk                 # is it even running?
asterisk -rx "http show status"           # is the HTTP server up, on 8088?
asterisk -rx "ari show users"             # does the campaign user exist?
dmesg -T | grep -i -e oom -e "killed process"
```

The usual causes:

**Asterisk died.** On a small VPS, high concurrency plus an OOM kill is the
common one — `dmesg` will say so outright. By default a source-built Asterisk
has no restart policy, so it stays down. Fix that once:

```
./scripts/asterisk-resilience.sh
```

That adds a systemd drop-in: restart always, no start-limit give-up, 65535
file descriptors, and an OOM score that makes the kernel look elsewhere
first.

**http.conf was changed and never reloaded.** Copying the file is not enough;
`update.sh` now reloads ARI and the HTTP server when either file changes.

**ARI_PASS does not match.** `.env` and `/etc/asterisk/ari.conf` have to
agree. `update.sh` refuses to write the Asterisk config at all when
`ARI_PASS` is unset, because envsubst would otherwise write a blank password
that breaks ARI at the next restart — hours later, far from the deploy that
caused it.

### What happens to the leads

Nothing. A call that never reached anyone does not cost that lead an
attempt — the attempt is refunded and the number goes straight back in the
queue. This covers both infrastructure failures and carrier congestion
(hangup cause 34 and its family). They are recorded with outcome `blocked`
so the report shows how many calls did not happen, and they are counted
separately from `failed`, which means the call was placed and the carrier or
the lead ended it.

This matters more than it sounds. The attempt is counted *before* dialling,
so that a crash mid-call cannot leave a number being redialled forever.
Without the refund, ARI down for five minutes at high concurrency would
charge thousands of numbers an attempt they never received, park each one for
the retry delay, and eventually exhaust their retries — destroying a list
without a single phone ringing.

## HTTPS with your own domain

Point an A record at the server, then:

```
cd /root/shadowpbx-campaign && ./scripts/setup-https.sh
```

It asks for the domain and an optional email for expiry notices (or pass
both: `./scripts/setup-https.sh campaign.example.com you@example.com`), and:

1. checks the domain actually resolves to this server before touching anything
2. installs nginx and certbot only if they are missing
3. refuses to continue if something other than nginx holds port 80, and opens
   80/443 in ufw if ufw is active
4. writes an nginx site proxying the domain to the app, with WebSocket
   upgrades and long timeouts for big CSV exports
5. gets a Let's Encrypt certificate, redirects HTTP to HTTPS, and enables
   automatic renewal with an nginx reload after each one
6. checks https://domain answers, and only then sets `HOST=127.0.0.1`,
   `TRUST_PROXY=1` and `COOKIE_SECURE=1` in `.env` and restarts the app

That last step is ordered on purpose. If anything earlier fails, the app is
left listening exactly where it was, so a failed run can never lock you out.
If the app does not come back behind nginx, the script restores the previous
`.env` by itself. Your `.env` is backed up as `.env.bak-<date>` either way.

Safe to run again: it keeps an existing certificate and the HTTPS block
certbot added, and only does what is missing.

Afterwards the old `http://<ip>:3000` address stops working, because the app
only listens on 127.0.0.1. SIP on 5060 and RTP on 10000-20000 are untouched.

A Cloudflare-proxied record resolves to Cloudflare rather than this server;
the script warns and asks before carrying on, since the HTTP challenge still
works through it.

## Login captcha

`LOGIN_CAPTCHA=on` in `.env` (setup-https.sh sets it) adds a proof-of-work
check to the login page using [Cap](https://trycap.dev), embedded in this app.
The browser spends a second or two of CPU before it may try a password —
invisible to a person, expensive for anything guessing passwords at scale. It
runs as the page loads, so it is usually done before the password is typed;
the Sign in button says "Verifying…" until it is.

- Checked before the password: a client that has not done the work never gets
  a guess. A failed check counts toward the 8-attempt lockout.
- One solved check buys one attempt; tokens cannot be replayed.
- No third party. The widget would normally fetch its solver from
  cdn.jsdelivr.net; all of its files are served by this app instead, so login
  works on networks that block CDNs and nothing about a visitor leaves the box.
- Embedded rather than Cap's standalone server, to keep a second service off a
  small VPS. That means proof-of-work only; the standalone server can add a
  browser-instrumentation layer on top.

**If it ever gets in the way:** set `LOGIN_CAPTCHA=off` and
`systemctl restart shadowpbx-campaign`. The login then works exactly as it did
before, so it cannot lock you out of your own server.

Widget and solver versions are pinned together in package.json: the widget has
the solver version built in, so upgrade them as a pair.

## Inbound numbers (DIDs)

Real phone numbers from **any** provider can be answered by the same IVR flows
campaigns use, or forwarded straight to a PBX. Nothing here is tied to one
carrier.

**1. Point the number at this server.** In the provider's portal send the
number to `sip:<number>@<public IP>:5060` (the Inbound tab shows the exact
address). Twilio: the Elastic SIP Trunk's *Origination URI*. Telnyx: an IP or
FQDN connection, destination number in +E.164. SignalWire: forward the number
to that SIP address.

**2. Add the number on the Inbound tab, with its provider.** Picking the
provider fills in the IPs its calls come from. Twilio, Telnyx, SignalWire and
Bird are preset; for any other provider, paste the addresses from its docs.
Saving does the rest:

- Asterisk accepts calls from those IPs (a shared `inbound-dids` endpoint;
  `asterisk -rx "pjsip show identifies"` lists it);
- the firewall opens UDP 5060 for them, if ufw is on;
- the number only accepts calls from its own provider's IPs.

A refused call shows in the Inbound tab's call list with the address it came
from. That is how a provider IP missing from its docs shows up: Bird delivers
from 18.202.63.25, which is not on its published list. Add it to the number's
IPs and save.

Registration-based providers (SIPUP) have no fixed IPs: add them as a trunk and
pick it under *Or arrives on a trunk*. Trunk *Inbound sources* still work as
before, for a provider you also call out through.

**3. What the number does:**

- **Play an IVR flow**: any flow. Keys go to their own department/server; keys
  with none go to the rule's default server.
- **Forward straight to a PBX**: rings the server (ringback tone, or hold audio
  if picked), then optionally a **backup server**, then optionally **voicemail**.
- **Any number on this trunk**: a catch-all for a provider whose numbers should
  all go to the same place.
- **Open hours** (optional): outside them, a closed message and optionally voicemail.
- **Simultaneous calls** (optional): extra callers get a busy signal.
- **Record calls** (optional, off by default).

The number is matched however the carrier formats it (`+18001001001`,
`18001001001`, `8001001001`), from the request URI or the To header —
registration-style deliveries put the account name in the first and the DID in
the second.

**Diagnosing:** "Recent inbound calls" on the Inbound tab, filter *Refused — no
rule*, shows calls that reached the server but matched nothing, with exactly
what the carrier sent. If a call never appears there at all, PJSIP did not match
the provider: check the inbound sources, and `asterisk -rx "pjsip show identifies"`.

## Firewall (Settings → Firewall)

Manages the server's ufw firewall from the UI: turn it on or off, see the rules
in order, add allow/block rules by IP or CIDR range and port, delete rules.

**What this server needs open** is worked out from your own setup: SIP
(5060/udp) from each trunk's host and inbound sources (hostnames resolved to
their current IPs), the RTP range for call audio, SSH and the UI. Missing ones
can be opened one by one or all at once. Tick *Keep trunk SIP sources open
automatically* and every trunk save, plus a check every six hours, adds whatever
is missing. Use that for SignalWire, whose addresses change. It only ever adds.

**Lockout protection.** The page will not let you cut off your own access:

- Turning the firewall on first allows SSH (the port in sshd_config) and the
  port you reach the UI on (443 and 80 behind nginx, the app port otherwise),
  unless a rule for them already exists. An IP-restricted SSH rule is left as
  it is, not widened.
- A block rule that would hit SSH or the UI, from anywhere or from your own
  address, is refused.
- Deleting the last rule that keeps SSH or the UI open for you is refused.
- Deletes check that the rule is still the one you were looking at.

Block rules go to the top of the list, because ufw stops at the first match.
Anything refused here can still be done from a root shell with `ufw`.

If ufw is not installed: `apt install ufw`. Vultr's cloud firewall (control
panel) is separate; if one is attached, it must allow the same ports.

## Fastlane (spread one number across several servers)

Action **Fastlane** on an inbound route lists servers, one row each:

| Field | Meaning | Default |
|---|---|---|
| Server | the PBX (its route number is dialled) | — |
| CC | calls ringing or talking on it at once, from this route | 0 = unlimited |
| Priority | lower goes first; equal priorities share the calls | 1 |
| Ring (s) | how long to ring it before moving on | 40 |
| Daily cap | answered calls per day | 0 = unlimited |
| Monthly cap | answered calls per calendar month | 0 = unlimited |
| Forwarding | On/Off without deleting the row | On |

Each call goes to the eligible server with the lowest priority number. Among
equals, the least loaded wins (live calls relative to CC), then the one that
has answered fewest today. A server that is off, full, capped, or does not
answer within its ring time is skipped for the next one. If none is available
or none answers, the caller goes to voicemail (on by default for Fastlane;
untick it to end the call instead). With no voicemail prompt picked, callers
hear Asterisk's standard "Please leave your message after the tone", then the
beep. The reason
(which server was full or capped) is in the call record.

Caps count answered calls and rebuild from the call records after a restart.
CC counts this route's calls only; calls reaching the same PBX from campaigns
or other routes are not included. The Routes list shows, per server, live
calls, today's and this month's answered against the caps, and why it is being
skipped.

Call records: the **Answered by server** filter combines with route, date and
status, so "this number, this server, last month" is one CSV download.

## Inbound tab: dashboard, call records, routes

- **Dashboard** (`/inbound`) refreshes every 3 seconds. It shows calls in
  progress (caller, number dialled, route, what is happening now: menu,
  ringing, backup, voicemail, talking to an agent, and for how long); today's
  totals (calls, answered with answer rate, missed, voicemail, talk time); each
  route's live calls against its limit, open/closed and today's counts; and
  Asterisk's state. "Inbound calls: REFUSED — app not connected" there means
  the 603 Decline problem: check `journalctl -u shadowpbx-campaign | grep ARI`.
- **Call records** (`/inbound/cdr`) filters by period (today, yesterday,
  this/last week, this/last month, a date, a date range, all time; weeks start
  Monday), route (or *Refused — no route*), status and caller number. CSV
  download exports exactly the filtered set.
  Statuses: **Answered** (reached an agent); **Missed** (no agent answered,
  the caller hung up, no keypress, outside hours, line limit); **Voicemail**;
  **Ended in the menu** (chose a non-transfer option); **Refused** (no route,
  or came from an address the route does not accept).
- **Routes** (`/inbound/routes`) holds the list of inbound numbers and the
  add/edit form.

## Backup server and voicemail on a transfer

On an IVR key that transfers, **If no agent**: pick a backup server to ring next
(same wait), and/or *then voicemail*. The voicemail prompt and length limit are in
section 5 of the flow. Works for campaign calls and inbound calls alike.

Voicemail appears on the **Voicemail** tab (who, for which number or campaign,
which key, length) with a player; unheard messages are bold. A campaign lead who
leaves a voicemail is marked done and not redialled: call them back from the list.

Files: `/var/spool/asterisk/recording/campaign-vm/<id>.wav`.

## Call recording

Off by default. Switch it on per campaign (campaign edit page) or per inbound
number. Both sides of the call are recorded from answer to hang-up with
MixMonitor, and each recording is linked from the call report / inbound call list.

Files: `/var/spool/asterisk/monitor/campaign/<YYYY-MM-DD>/<call>.wav` (override
with `RECORDINGS_DIR`). Nothing deletes them automatically. Check disk use, and
what the law where you call requires: many places need callers told they are
being recorded.

## Updating a running server

```
cd /root/shadowpbx-campaign && ./scripts/update.sh
```

`git pull` on its own is not enough. Asterisk reads `/etc/asterisk`, not the
repo, so a new dialplan context or amd.conf sits in the working tree doing
nothing until it is copied and reloaded; and Node holds the old code until
the service restarts. The script does the pull, installs dependencies only if
package.json moved, copies any changed Asterisk config (keeping a timestamped
backup of what it replaced), reloads the dialplan, restarts the service and
checks it came back up.

**It never copies pjsip.conf.** That file is generated by the UI from your
saved trunks; the copy in the repo is an empty placeholder, so copying it
would delete every trunk you have. Trunk config goes live by pressing Save on
the Trunks tab.

Nothing under `data/` or `config/` is touched, so trunks, flows, campaigns,
lead lists and call records all survive an update.

## Answering-machine detection

Off by default. Switch it on per campaign: **Edit campaign -> Hang up on
answering machines**.

ARI has no AMD of its own, so the channel takes a short trip out of Stasis
into the `[amd-check]` dialplan context, `AMD()` listens to the first few
seconds, and the channel comes straight back carrying the verdict. If it says
MACHINE the call is dropped before the prompt plays and the record is stored
as outcome `machine`.

Tuning lives in `/etc/asterisk/amd.conf`. `total_analysis_time` is the dial
that matters: every second of it is a second of silence a real person hears
before the prompt starts.

**It fails open on purpose.** AMD not loaded, context missing, round trip too
slow — all of them return something that is not MACHINE and the call proceeds
normally. Dropping a real lead because detection broke costs more than
talking to a voicemail box.

Check it is actually available before trusting the setting:

```
asterisk -rx "module show like amd"
```

`app_amd.so` must be loaded. Then watch the **Machines** column against your
connect rate for a run or two. A machine count that climbs while transfers
fall means the thresholds are too aggressive and it is hanging up on people.

Worth switching on mainly when the trunk has a channel limit, since a machine
otherwise holds a line for the entire menu.

### The bigger lever: the flow's own timeout

A machine that is not detected costs:

    greeting + timeoutSeconds + no-input prompt + greeting + timeoutSeconds

With the default `timeoutSeconds` of 30 and `maxNoInput` of 2, that is roughly
two minutes of a trunk channel per voicemail box. On a trunk with a small
channel allowance this is what produces hangup cause 34 across the campaign.

Nobody who intends to press 1 takes 30 seconds to do it. Set the flow's
timeout to 6-8 seconds on the IVR tab and the same call costs about 25
seconds instead. Do this before reaching for AMD; it is a larger saving, it
is exact rather than a guess, and it cannot drop a live lead.

## Watching a running campaign

`/campaigns` is an index: name, trunk, list, pacing, status and how many calls
are up. **Status** on any row opens that campaign's own live dashboard at
`/campaigns/<id>/live` — agent counts, where every live call is in the flow,
the running totals, the numbers currently on the phone and how the last twenty
ended, refreshed every two seconds.

The list used to stack a full live panel per campaign on one page. That stops
being readable at two campaigns, and it polled every one of them whether or
not anyone was looking at it. The index now asks only for status and a live
count, so it stays cheap however many campaigns exist.

## Exporting a lead list

**Download** on any row of `/leads` writes the list out as CSV with its live
state: phone, name, company, email, status, attempts, outcome and the time of
the last attempt. Phone numbers carry a leading apostrophe so Excel keeps the
`+` and does not read a long number as a float.

On a list's own page the Download button follows the status filter, so
pulling back just the transferred numbers, or just the opt-outs, is one
click.

The file is streamed rather than assembled in memory: 200,000 rows exports in
about a second and the process never holds a second copy of the output.

This is the list's current state. For what happened on each individual call,
use the campaign's own report instead.

## Call reports

Every finished campaign call writes one line to

```
data/calls/<campaignId>/<YYYY-MM-DD>.ndjson
```

Append-only, one file per campaign per day. The format is deliberate: writing
to a JSON array means read-parse-rewrite of the whole file per call, which at
campaign concurrency is slow and loses the entire day if the process dies
mid-write. A line append is one write, and a torn final line costs one record.

In the UI: **Campaigns -> Report** on any campaign. Filter by date range,
outcome or part of a number, then **Download CSV**. The on-screen table is
capped at 2000 rows; the CSV is not, so there is always a way to get
everything.

Outcome codes, as stored:

| code | meaning |
|---|---|
| `transferred` | pressed the confirm key and reached an agent |
| `opted-out` | pressed the opt-out key |
| `removed` | asked to be removed |
| `no-agent` | pressed 1 but no agent was free |
| `no-keypress` | heard the prompt, pressed nothing |
| `no-answer` | never picked up |
| `failed` | the call did not connect — `hangupCause` says why |

Records survive deleting a campaign, on purpose: a report is the evidence of
what was dialled, and deleting the campaign should not quietly destroy it. To
remove them, delete the campaign's folder under `data/calls/`.

Back them up with the rest of `data/`. Nothing prunes them.

## Call rejected instantly (hangup cause 21) on a trunk that works elsewhere

Two causes, both of which produce an identical bare 403 within half a second,
and neither of which says anything useful in the test-call panel. Check them in
this order.

**1. The registration object was never created.** Look in the Asterisk log for:

```
ERROR res_pjsip_outbound_registration.c: An endpoint has been specified on
  outbound registration 'trunk-xxxx' without enabling line support
ERROR res_sorcery_config.c: Could not create an object of type 'registration'
```

Asterisk requires `line = yes` wherever a registration names an `endpoint`.
Without it the whole registration is discarded — no REGISTER is ever sent, so
the provider has never heard from this machine and refuses the first INVITE.
`pjsip show registrations` shows nothing for that trunk, which is the tell;
the generator now always emits `line = yes`, so if you see this the config on
disk is older than the code. Re-save the trunk in the UI.

**2. The carrier wants a different number format.** `+4917685594635`,
`4917685594635` and `004917685594635` are not interchangeable — a carrier that
wants one commonly answers the others with 403 or 404 before the call rings.
Set it per trunk on the Trunks tab, under "How the number is dialled". The
table shows each trunk's current format next to its From identity.

Check both before touching the From header: a registration that never loaded
looks exactly like an identity the provider dislikes.

## 401 then 403 on the INVITE

The carrier challenged the call and then rejected the credentials. Either the
password is wrong, or the From user does not match what that account may
present. Check `from_user` on the endpoint:

```bash
asterisk -rx "pjsip show endpoint trunk-<id>" | grep -i from_user
```

## Diagnose shows "nothing captured"

The panel reads the Asterisk log. Boxes differ on the filename (`messages.log`
vs `full`), so this can mean the log is fine and the app looked in the wrong
place. Confirm with `ls -la /var/log/asterisk/`.
