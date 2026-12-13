'use strict';
/**
 * Voicemail: messages left when a transfer found no agent.
 *
 * The audio is recorded by Asterisk (ARI channel.record) into its own
 * recordings directory; this keeps the list that says who left what, for
 * which number or campaign, and whether anyone has listened yet.
 *
 * Kept small on purpose: a JSON list capped at MAX entries. Voicemail is a
 * call-back queue, not an archive -- someone listens, calls back, deletes.
 */
const fs = require('fs');
const path = require('path');

const DIR = process.env.CAMPAIGNS_DIR || path.join(__dirname, '../../data');
const FILE = path.join(DIR, 'voicemail.json');
// Where ARI writes recordings: <astspooldir>/recording/<name>.wav
const AUDIO_DIR = process.env.VOICEMAIL_DIR || '/var/spool/asterisk/recording';
const SUBDIR = 'campaign-vm';
const MAX = 5000;
const ID = /^[a-f0-9]{6,32}$/;

function readAll() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { return []; }
}
function writeAll(list) {
  fs.mkdirSync(DIR, { recursive: true });
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
  fs.renameSync(tmp, FILE);
}

/** The ARI recording name for a job -- also the file's stem. */
const recordingName = (jobId) => `${SUBDIR}/${jobId}`;
const audioPath = (id) => {
  if (!ID.test(String(id || ''))) throw new Error('Invalid voicemail id');
  return path.join(AUDIO_DIR, SUBDIR, `${id}.wav`);
};

function add(entry) {
  try {
    const list = readAll();
    list.unshift({
      id: entry.id,                               // the job id; names the file too
      at: new Date().toISOString(),
      source: entry.source || 'inbound',          // 'inbound' | 'campaign'
      sourceId: entry.sourceId || '',
      sourceName: entry.sourceName || '',
      caller: entry.caller || '',
      did: entry.did || '',
      key: entry.key || '',
      seconds: Math.round(entry.seconds || 0),
      heard: false,
    });
    for (const old of list.splice(MAX)) { try { fs.unlinkSync(audioPath(old.id)); } catch (e) {} }
    writeAll(list);
  } catch (e) {
    console.error(`voicemail: could not save ${entry.id}: ${e.message}`);
  }
}

const list = () => readAll();
const unheard = () => readAll().filter((v) => !v.heard).length;

function markHeard(id) {
  const all = readAll();
  const v = all.find((x) => x.id === id);
  if (v) { v.heard = true; writeAll(all); }
  return !!v;
}

function remove(id) {
  const all = readAll();
  if (!all.some((x) => x.id === id)) return false;
  writeAll(all.filter((x) => x.id !== id));
  try { fs.unlinkSync(audioPath(id)); } catch (e) {}
  return true;
}

module.exports = { add, list, unheard, markHeard, remove, audioPath, recordingName, AUDIO_DIR };
