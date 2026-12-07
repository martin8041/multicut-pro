// Problem-report redaction: node test/feedback.test.js
// A redacted sequence XML must leak no user/folder names and must still
// replay through the XML engine exactly like the original (that's what
// makes a report reproducible).
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib');
const assert = require('node:assert/strict');
const F = require('../js/feedback.js');
const { DOMParser, XMLSerializer } = require('./minidom.js');
global.DOMParser = DOMParser; global.XMLSerializer = XMLSerializer;
const MCXml = require('../js/xmeml.js').MCXml;
let failed = 0;
const check = (ok, msg) => { console.log((ok ? 'ok   ' : 'FAIL ') + msg); if (!ok) failed++; };

// strings
const red = F.makeRedactor({ home: 'C:\\Users\\alice', user: 'alice' });
const line = red.apply('ffmpeg: C:\\Users\\alice\\scoop\\shims\\ffmpeg.exe; cut D:\\Clients\\Acme Corp\\ep 12\\cam A.mp4 now');
check(!/alice|Acme|Clients|scoop/.test(line), 'log line: folders and user gone (' + line + ')');
check(/ffmpeg\.exe/.test(line) && /cam A\.mp4/.test(line), 'file names kept by default');
check(red.apply('D:\\Clients\\Acme Corp\\ep 12\\cam B.mp4').startsWith(line.match(/<D\d+>/g)[1]), 'same folder -> same token');
check(red.apply('mc-maxshot alice\'s file') === 'mc-maxshot <user>\'s file', 'user name only as a whole word');
const hid = F.makeRedactor({ home: '/Users/bob', hideNames: true }).apply('/Volumes/Work/Show/interview.wav');
check(/^<D1>\/f[0-9a-f]{8}\.wav$/.test(hid), 'hideNames tokenizes the name and keeps the extension (' + hid + ')');
const url = red.apply('<pathurl>file://localhost/C%3a/Users/alice/Videos/Acme%20Show/cam%20A.mp4</pathurl>');
check(!/alice|Acme/.test(url) && /cam%20A\.mp4/.test(url), 'XML pathurl redacted and still URL-encoded (' + url + ')');

// envelope packing: 1 dB steps
const env = Float32Array.from([-99.6, -42.4, -3.2, 0, -130]);
const back = F.unpackEnvelope(F.packEnvelope(env));
check(Array.from(back).join() === '-100,-42,-3,0,-127', 'envelope round trip in 1 dB steps');

// a real fixture: redact, replay, compare
const FX = path.join(__dirname, 'fixtures', 'xmeml', 'results');
const fixtures = JSON.parse(fs.readFileSync(path.join(FX, 'fixtures.json'), 'utf8'));
const realRed = F.makeRedactor({});
let total = 0, n = 0;
for (const id of ['S07', 'S20', 'S22']) {
  const fx = fixtures.find(f => f.id === id);
  const src = fs.readFileSync(path.join(FX, fx.srcXml), 'utf8');
  const rsrc = realRed.apply(src), ropts = realRed.deep(fx.xmlOpts);
  const user = path.basename(os.homedir());
  check(!new RegExp(user, 'i').test(rsrc + JSON.stringify(ropts)), id + ': no "' + user + '" left in XML or options');
  const a = MCXml.transform(src, fx.xmlOpts), b = MCXml.transform(rsrc, ropts);
  check(JSON.stringify(a.stats) === JSON.stringify(b.stats), id + ': redacted XML replays identically (' + JSON.stringify(b.stats).slice(0, 80) + ')');
  const report = F.reportPayload({ srcXml: src, lastRun: { xmlOpts: fx.xmlOpts } }, { hideNames: true });
  check(JSON.stringify(a.stats) === JSON.stringify(MCXml.transform(report.srcXml, report.lastRun.xmlOpts).stats),
    id + ': allowlisted XML and options replay with filenames hidden');
  const gz = zlib.gzipSync(JSON.stringify({ srcXml: rsrc, xmlOpts: ropts })).length;
  total += gz; n++;
  console.log('      ' + id + ': XML ' + (src.length / 1024).toFixed(0) + ' KB -> report part ' + (gz / 1024).toFixed(1) + ' KB gzipped');
}

const secretSpeech = 'unpublished spoken sentence';
const secretPath = 'file:///C%3A/Users/editor/Client%27s%20Folder/Special%20Take.mp4';
const unc = '\\\\PrivateServer\\PrivateShare\\Edit Folder\\Second Track.wav';
const encoded = 'file%253A%252F%252FMyServer%252FMyShare%252FThird%2520Take.mov';
const raw = {
  key: 'secret-license-key',
  cfg: { fields: { 'cp-vocab': secretSpeech, 'set-python': 'secret-config-path' }, workflow: { silence: true, hidden: 'secret-extra-field' } },
  sequence: { name: 'Private Sequence', fps: 30, video: [], audio: [], secret: 'secret-extra-field' },
  srcXml: '<xmeml><sequence id="Private Sequence"><name>Private Sequence</name><file name="Special Take.mp4"><name>Special Take.mp4</name>' +
    '<pathurl>' + secretPath + '</pathurl></file><file><pathurl>' + encoded + '</pathurl></file>' +
    '<originalaudiofilename>Loose Original.wav</originalaudiofilename><comment>' + secretSpeech +
    '</comment><!-- private comment --><note><![CDATA[' + secretSpeech + ']]></note><caption><value>' + secretSpeech +
    '</value></caption></sequence></xmeml>',
  error: { message: 'Failure looking for ' + secretSpeech, stack: 'private stack', code: 'EACCES' },
  log: [{ text: 'Retake used: ' + secretSpeech, diagnostic: 'Retake used' },
    { text: 'Checking Private Sequence / Special Take.mp4' },
    { text: 'Exported "' + secretPath + '" and "' + unc + '" and "' + encoded + '"',
      diagnostic: 'Exported "' + secretPath + '"' },
    { text: 'Opened Another Loose Name.wav successfully' }],
  plan: { warnings: [secretSpeech], fillers: [{ start: 1, end: 2, text: secretSpeech }] },
  check: { lost: [{ at: 3, at2: 4, srcFrom: 4, srcTo: 5, words: 1, text: secretSpeech, extra: 'secret-extra-field' }] },
  transcript: { language: 'en', words: [{ s: 1, e: 2, w: secretSpeech, extra: 'secret-extra-field' }] }
};
const opts = { hideNames: true, description: 'Audio drift after the cut', contact: 'support-reply@example.test' };
const off = F.reportPayload(raw, opts), on = F.reportPayload(raw, { ...opts, transcript: true });
assert.equal(off.transcript, null);
assert.equal(off.check.lost[0].words, 1);
assert.equal(off.check.lost[0].text, undefined);
assert.equal(off.error.code, 'EACCES');
assert.doesNotMatch(JSON.stringify(off), /unpublished spoken|secret-|private stack/i);
assert.match(off.log, /Retake used/);
assert.match(off.log, /<D\d+>|%3CD\d+%3E/);
assert.equal(on.check.lost[0].text, secretSpeech);
assert.equal(on.transcript.words[0].w, secretSpeech);
assert.equal(on.contact, opts.contact);
for (const report of [on, off]) {
  assert.doesNotMatch(JSON.stringify(report), /editor|private sequence|special(?:%20| )take|client|private(?:server|share)|my(?:server|share)|loose original|another loose name|second track|third(?:%20| )take|private comment|secret-/i);
  assert.match(report.srcXml, /file:\/\/localhost\//);
  assert.match(report.srcXml, /f[0-9a-f]{8}\.mp4/);
}
assert.equal(F.reportPayload({ srcXml: '<wrong>private input</wrong>' }, opts).srcXml, null);
console.log('ok   allowlisted payloads remove spoken text with transcript off and tokenize XML/log paths and names');

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-telemetry-test-'));
  try {
    const file = path.join(dir, 'telemetry.json');
    fs.writeFileSync(file, JSON.stringify({ q: [{ ev: 'run_err', err: secretPath, message: secretSpeech }], last: 0 }));
    let sent;
    const t = F.makeTelemetry({ file, enabled: () => true, send: async p => { sent = p; }, version: '3.1.0' });
    t.add('run_err', { err: unc, stack: secretSpeech });
    t.add('run_err', { err: 'NO_FFMPEG' });
    assert.equal(await t.flush(), true);
    assert.deepEqual(sent.events.map(e => e.err), ['RUN_FAILED', 'RUN_FAILED', 'NO_FFMPEG']);
    assert.doesNotMatch(JSON.stringify(sent), /Special|PrivateServer|spoken/);
    console.log('ok   outbound run_err codes are enumerated, including legacy queued events');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  console.log(failed ? failed + ' failed' : 'all passed');
  process.exitCode = failed ? 1 : 0;
})().catch(e => { console.error(e); process.exitCode = 1; });
