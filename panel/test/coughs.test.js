// Coughs: which mic, talked over or not, and muting ONE track in the
// fast engine. node test/coughs.test.js
'use strict';
const fs = require('fs'), path = require('path');
const D = require('../js/detect.js');
const { DOMParser, XMLSerializer } = require('./minidom.js');
global.DOMParser = DOMParser; global.XMLSerializer = XMLSerializer;
const MCXml = require('../js/xmeml.js').MCXml;
const HOP = 0.025;
let failed = 0;
const check = (ok, msg) => { console.log((ok ? 'ok   ' : 'FAIL ') + msg); if (!ok) failed++; };

// A coughs at 10 s (nobody else talking) and at 20 s (while B talks);
// both mics hear every cough, B's mic at -20 dB.
const n = Math.round(30 / HOP), A = new Float32Array(n).fill(-70), B = new Float32Array(n).fill(-70);
const put = (env, s, e, v) => { for (let h = Math.round(s / HOP); h < Math.round(e / HOP); h++) env[h] = Math.max(env[h], v); };
put(A, 0, 5, -18); put(B, 0, 5, -40);          // A talks (sets A's speech level)
put(B, 22, 28, -18); put(A, 22, 28, -40);      // B talks (B's speech level)
put(B, 19.5, 21, -18); put(A, 19.5, 21, -40);  // B talking across the second cough
put(A, 10, 10.6, -16); put(B, 10, 10.6, -36);  // cough 1
put(A, 20, 20.5, -16); put(B, 20, 20.5, -18);  // cough 2 (B's level is B's speech)
const found = {
  a: [{ s: 10, e: 10.6, label: 'cough', score: 0.8 }, { s: 20, e: 20.5, label: 'cough', score: 0.7 }],
  b: [{ s: 10.05, e: 10.6, label: 'cough', score: 0.6 }],   // the same cough, heard on B
};
const ev = D.attributeSounds(found, { a: A, b: B }, HOP);
console.log('  ' + JSON.stringify(ev));
check(ev.length === 2, 'the cough heard on both mics counts once (got ' + ev.length + ')');
check(ev.every(e => e.track === 'a'), 'credited to the cougher\'s mic (A)');
check(ev[0] && ev[0].over === false, 'cough 1: nobody else talking -> cut');
check(ev[1] && ev[1].over === true, 'cough 2: B is talking -> mute A only, no cut');

// fast engine: trackMute disables only that audio track's pieces there
const fx = path.join(__dirname, 'fixtures', 'xmeml', 'results');
const rec = JSON.parse(fs.readFileSync(path.join(fx, 'fixtures.json'), 'utf8')).find(r => r.id === 'S10');
const src = fs.readFileSync(path.join(fx, rec.srcXml), 'utf8');
const opts = Object.assign({}, rec.xmlOpts, { remove: [], segments: [], camTracks: [], trackMute: { 1: [{ start: 30, end: 31 }] } });
const out = MCXml.transform(src, opts);
const doc = new DOMParser().parseFromString(out.xml);
const seq = doc.documentElement.getElementsByTagName('sequence')[0];
const tb = 24000 / 1001;
const child = (el, tag) => el.childNodes.filter(c => c.tagName === tag);
const audio = child(child(child(seq, 'media')[0], 'audio')[0], 'track');
const off = [];
for (let t = 0; t < audio.length; t++) {
  child(audio[t], 'clipitem').forEach(c => {
    const en = c.getElementsByTagName('enabled')[0];
    if (en && en.textContent === 'FALSE') off.push({ t, s: +c.getElementsByTagName('start')[0].textContent / tb, e: +c.getElementsByTagName('end')[0].textContent / tb });
  });
}
console.log('  disabled: ' + JSON.stringify(off.map(o => ({ t: o.t, s: +o.s.toFixed(2), e: +o.e.toFixed(2) }))));
// Premiere's A2 is XML tracks 3+4 here (a stereo clip exports as two mono tracks)
check(off.length === 2 && off.every(o => o.t === 2 || o.t === 3), 'only Premiere audio track 2 (both its channels, XML tracks 3+4) is muted');
check(off.every(o => o.s >= 29.9 && o.e <= 31.1), 'muted exactly 30-31 s');
const dur = +seq.getElementsByTagName('duration')[0].textContent, srcDur = +new DOMParser().parseFromString(src).documentElement.getElementsByTagName('sequence')[0].getElementsByTagName('duration')[0].textContent;
check(Math.abs(dur - srcDur) <= 1, 'nothing cut: sequence length unchanged');

console.log(failed ? '\n' + failed + ' failed' : '\nall passed');
process.exit(failed ? 1 : 0);
