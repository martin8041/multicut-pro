// Support tool: problem reports and usage stats.
//   node tools/report.cjs list
//   node tools/report.cjs get MC-XXXXXX [dir]     -> dir/report.json, src.xml, job.json, log.txt
//   node tools/report.cjs replay <dir>            -> runs the panel's XML engine on it (out.xml)
//   node tools/report.cjs stats [days]            -> settings people use, undo rates, filler unticks
// Env: MC_API (default http://127.0.0.1:8787), MC_ADMIN_TOKEN, MC_PANEL (panel folder)
'use strict';
const fs = require('fs'), path = require('path'), os = require('os'), zlib = require('zlib'), cp = require('child_process');
const API = (process.env.MC_API || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const TOKEN = process.env.MC_ADMIN_TOKEN || 'dev-admin-token';
const PANEL = process.env.MC_PANEL || path.join(os.homedir(), 'Downloads', 'com.multicutpro.panel');

async function admin(p, raw) {
  const r = await fetch(API + p, { headers: { authorization: 'Bearer ' + TOKEN } });
  if (!r.ok) throw new Error(p + ': HTTP ' + r.status + ' ' + await r.text());
  return raw ? Buffer.from(await r.arrayBuffer()) : r.json();
}

async function get(id, dir) {
  dir = dir || path.join(process.cwd(), 'reports', id);
  fs.mkdirSync(dir, { recursive: true });
  const rep = JSON.parse(zlib.gunzipSync(await admin('/v1/admin/reports/' + id, true)).toString('utf8'));
  fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(rep, null, 1));
  fs.writeFileSync(path.join(dir, 'log.txt'), rep.log || '');
  if (rep.srcXml) fs.writeFileSync(path.join(dir, 'src.xml'), rep.srcXml);
  const opts = rep.lastRun && rep.lastRun.xmlOpts;
  if (rep.srcXml && opts) fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify([{ src: path.join(dir, 'src.xml'), opts, out: path.join(dir, 'out.xml') }]));
  console.log(id + ' -> ' + dir);
  console.log('  panel ' + rep.panel + ', Premiere ' + rep.premiere + ', ' + rep.os + ', engine ' + rep.engine);
  if (rep.description) console.log('  says: ' + rep.description);
  if (rep.error) console.log('  error: ' + rep.error.message);
  console.log('  sequence XML: ' + (rep.srcXml ? (rep.srcXml.length / 1024).toFixed(0) + ' KB (' + rep.xmlNote + ')' : 'none (' + rep.xmlNote + ')') +
    (opts ? ', replayable (job.json)' : ', no XML-engine run recorded'));
  if (rep.envelopes) console.log('  loudness for tracks ' + Object.keys(rep.envelopes.db).join(', ') + ' at ' + rep.envelopes.hop + ' s');
  if (rep.transcript) console.log('  transcript: ' + rep.transcript.words.length + ' words');
}

function replay(dir) {
  const job = path.join(dir, 'job.json');
  if (!fs.existsSync(job)) throw new Error('No job.json: this report has no recorded XML-engine run.');
  const r = cp.spawnSync('node', [path.join(PANEL, 'test', 'xmeml_cli.js'), job], { encoding: 'utf8' });
  process.stdout.write(r.stdout); process.stderr.write(r.stderr);
  if (r.status === 0) console.log('replayed -> ' + path.join(dir, 'out.xml') + ' (import it into Premiere, or diff against a fixed engine)');
  return r.status;
}

async function stats(days) {
  const s = await admin('/v1/admin/settings?days=' + (days || 30));
  console.log(s.installs + ' installs, ' + s.runs + ' runs, ' + s.undone + ' undone within 10 min (' + (s.runs ? Math.round(s.undone / s.runs * 100) : 0) + '%) in ' + s.days + ' days');
  for (const [k, vals] of Object.entries(s.settings).sort()) {
    console.log('  ' + k.padEnd(26) + vals.slice(0, 5).map(v => JSON.stringify(v.value) + ' x' + v.installs + (v.undo_rate ? ' (undo ' + Math.round(v.undo_rate * 100) + '%)' : '')).join('  '));
  }
  if (Object.keys(s.fillers).length) {
    console.log('fillers (auto-ticked that people unticked):');
    for (const [k, f] of Object.entries(s.fillers)) console.log('  ' + k.padEnd(14) + Math.round(f.unticked_rate * 100) + '% of ' + f.auto_on + ' unticked, ' + f.added + ' ticked by hand');
  }
  if (s.errors.length) { console.log('errors:'); s.errors.forEach(([e, n]) => console.log('  ' + n + 'x ' + e)); }
}

(async () => {
  const [cmd, a, b] = process.argv.slice(2);
  if (cmd === 'list') (await admin('/v1/admin/reports')).forEach(r => console.log(r.id, new Date(r.created_at).toISOString().slice(0, 16), r.status.padEnd(5), (r.bytes / 1024).toFixed(0) + ' KB', r.version, '|', r.summary));
  else if (cmd === 'get') await get(a, b);
  else if (cmd === 'replay') process.exit(replay(a));
  else if (cmd === 'stats') await stats(a);
  else console.log('usage: list | get <id> [dir] | replay <dir> | stats [days]');
})().catch(e => { console.error(e.message); process.exit(1); });
