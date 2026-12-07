// Silence cutting: node test/silence.test.js
'use strict';
const D = require('../js/detect.js');
const HOP = 0.025;
let failed = 0;
const check = (ok, msg) => { console.log((ok ? 'ok   ' : 'FAIL ') + msg); if (!ok) failed++; };

// Real loudest-mic levels (dB per 25 ms) from 0:43.30 of an episode:
// a pause, then "Af" (44.18-44.32), a 50 ms dip, "ter" (44.40-). With
// min keep 0.15 s the dip counted as a pause and "Af" was cut as a blip.
const lv = [-28.8, -29.9, -37.4, -46.3, -44.9, -36.8, -34.0, -37.4, -40.4, -43.3, -60.4, -53.4, -53.8, -62.0, -62.5, -62.5, -62.5, -62.8, -62.9, -63.1, -63.0, -63.5, -62.4, -62.8, -62.5, -62.8, -62.5, -62.8, -62.5, -63.0, -62.4, -63.0, -62.0, -63.5, -62.9, -53.3, -31.6, -31.1, -30.5, -30.5, -34.8, -49.2, -52.9, -63.3, -43.3, -36.0, -30.3, -30.4, -30.0, -30.3, -31.4, -32.1, -32.2, -33.6, -35.6, -44.1, -53.0];
const env = new Float32Array(Math.round(46 / HOP)).fill(-30);
lv.forEach((v, k) => { env[Math.round(43.3 / HOP) + k] = v; });
const o = { threshold: -50, minSilence: 0.3, padBefore: 0.05, padAfter: 0.1, minKeep: 0.15 };
const cut = D.findSilence(env, HOP, o).find(r => r.start < 44 && r.end > 43.8);
check(!!cut && cut.end <= 44.18, '"Af" of "after" is kept with min keep on (cut ends ' + (cut ? cut.end.toFixed(3) : '-') + ')');

// a real click alone in a long pause still goes
const e2 = new Float32Array(Math.round(10 / HOP)).fill(-30);
for (let t = 2; t < 5; t += HOP) e2[Math.round(t / HOP)] = -65;
for (let t = 3.4; t < 3.5; t += HOP) e2[Math.round(t / HOP)] = -35;   // 0.1 s click
const r2 = D.findSilence(e2, HOP, o);
check(r2.length === 1 && r2[0].start < 2.2 && r2[0].end > 4.8, 'a click between two real pauses is still removed (' + JSON.stringify(r2.map(r => [+r.start.toFixed(2), +r.end.toFixed(2)])) + ')');

console.log(failed ? '\n' + failed + ' failed' : '\nall passed');
process.exit(failed ? 1 : 0);
