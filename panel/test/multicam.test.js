// Camera switching on synthetic mic levels: node test/multicam.test.js
// A talks 0-40 s, B says "yeah" at 5 s (too soon after the cut), 15 s and
// 30 s, then B takes a real turn 41-55 s. Each mic hears the other at -26 dB.
'use strict';
const D = require('../js/detect.js');
const HOP = 0.025;
let failed = 0;
const check = (ok, msg) => { console.log((ok ? 'ok   ' : 'FAIL ') + msg); if (!ok) failed++; };

function scene() {
  const n = Math.round(60 / HOP), A = new Float32Array(n).fill(-70), B = new Float32Array(n).fill(-70);
  const talk = (env, other, s, e) => {
    for (let h = Math.round(s / HOP); h < Math.round(e / HOP); h++) {
      const v = -20 + 3 * Math.sin(h * 0.7);
      env[h] = Math.max(env[h], v); other[h] = Math.max(other[h], v - 26);
    }
  };
  talk(A, B, 0.5, 40);
  [[5, 5.5], [15, 15.5], [30, 30.6]].forEach(([s, e]) => talk(B, A, s, e));
  talk(B, A, 41, 55);
  return { a: A, b: B };
}
const cams = { a: [0], b: [1] };
const base = { threshold: -45, margin: 4, react: 1, holdoff: 1, minShot: 2.5, lead: 0, smooth: 1.5, crosstalk: 2, duration: 60 };
const show = segs => segs.map(s => 'V' + (s.cam + 1) + ' ' + s.start.toFixed(1) + '-' + s.end.toFixed(1) + (s.reaction ? ' (reaction)' : '')).join(' | ');

let segs = D.findSpeakerSegments(scene(), cams, HOP, Object.assign({}, base, { reactAfter: 8, reactLen: 1.5 }));
console.log('  ' + show(segs));
const reacts = segs.filter(s => s.reaction);
check(reacts.length === 2, 'two reaction shots of B (got ' + reacts.length + ')');
check(reacts.every(r => r.cam === 1), 'reactions show B\'s camera');
check(reacts.some(r => r.start > 14.5 && r.start < 15.2) && reacts.some(r => r.start > 29.5 && r.start < 30.2), 'reactions start at the interjections (15 s, 30 s)');
check(!segs.some(s => s.cam === 1 && s.start < 8), 'no reaction to the "yeah" 5 s into the shot');
check(reacts.every(r => r.end - r.start >= 1.4 && r.end - r.start <= 2.5), 'reaction shots are short (1.4-2.5 s)');
check(segs.some(s => s.cam === 1 && !s.reaction && s.start > 40 && s.start < 42.5), 'real turn at 41 s switches to B');

segs = D.findSpeakerSegments(scene(), cams, HOP, Object.assign({}, base, { reactAfter: 0 }));
check(!segs.some(s => s.cam === 1 && s.start < 40), 'reactions off: stays on A until the real turn');

// cuts shorten shots: reaction shots keep their own (shorter) minimum
segs = D.findSpeakerSegments(scene(), cams, HOP, Object.assign({}, base, { reactAfter: 8, reactLen: 1.5 }));
const after = D.enforceMinShotAfterCuts(segs, [{ start: 20, end: 25 }], 2.5, 1);
check(after.filter(s => s.reaction).length === 2, 'reaction shots survive the minimum-shot pass after cuts');
// forced cutaways never split a reaction and aren't needed when reactions break up the shot
const forced = D.forceCutaways(after, [{ start: 20, end: 25 }], { maxShot: 20, len: 3, wideCam: -1, cams: [0, 1] });
check(forced.filter(s => s.reaction).length === 2, 'forced cutaways leave reaction shots alone');

console.log(failed ? '\n' + failed + ' failed' : '\nall passed');
process.exit(failed ? 1 : 0);
