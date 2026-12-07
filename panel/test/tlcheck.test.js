// "Check this cut": node test/tlcheck.test.js
// Real case (True Detective 4): a 49.5 s block of plain clips from 45:39 was
// pasted in at 15:22 of a nested MultiCut cut; the opening story was moved
// to the end on purpose; the re-synced section reuses 15 s of Juck.wav.
'use strict';
const T = require('../js/tlcheck.js');
let failed = 0;
const check = (ok, msg) => { console.log((ok ? 'ok   ' : 'FAIL ') + msg); if (!ok) failed++; };

{
  const r = T.check(require('./fixtures/td4/mangled.json'));
  check(r.blocks.length === 1, 'mangled: one inserted block (got ' + r.blocks.length + ')');
  const b = r.blocks[0] || {};
  check(Math.abs(b.from - 922.17) < 0.3 && Math.abs(b.to - 971.51) < 0.3, 'block at 15:22-16:11 (' + (b.from || 0).toFixed(2) + '-' + (b.to || 0).toFixed(2) + ')');
  check(b.duplicate === true, 'block recognised as a duplicate of 45:39-46:33');
  check(r.desync.length === 0, 'no false out-of-sync (the reused 15 s of Juck.wav is fine)');
  check(r.moves.length === 1 && r.moves[0].to < 1, 'the story moved to the end is reported as a move, not an error');
}
{
  const r = T.check(require('./fixtures/td4/repaired.json'));
  check(r.blocks.length === 0 && r.desync.length === 0, 'repaired: clean');
  check(r.moves.length === 1, 'repaired: the story move is still listed');
}
{
  // synthetic: one track slipped by 2 s from 10 s on
  const src = { v: [[[0, 60, 0, 0, 'cam.mp4', 0]]], a: [[[0, 60, 5, 0, 'mic.wav', 0]], [[0, 60, 5, 0, 'mic2.wav', 0]]] };
  const cut = { end: 60, nests: {}, src,
    v: [[[0, 60, 0, 0, 'cam.mp4', 0]]],
    a: [[[0, 60, 5, 0, 'mic.wav', 0]], [[0, 10, 5, 0, 'mic2.wav', 0], [10, 60, 17, 0, 'mic2.wav', 0]]] };
  const r = T.check(cut, { names: { a1: 'A2 (james)' } });
  check(r.desync.length === 1 && Math.abs(r.desync[0].from - 10) < 0.3 && r.desync[0].tracks[0] === 'A2 (james)', 'a track slipped 2 s is reported with its name and start time');
  check(/Out of sync 0?:10\.00/.test(T.describe(r).map(x => x.text).join(' ')), 'described in words');
}

{
  // the same repaired cut: a broken filler pass took 16.6 s of AJ talking
  // at 15:23 (3 frame-long scraps left); 5:02 and 8:27 are the editor's own cuts
  const D = require('../js/detect.js');
  const words = require('./fixtures/td4/src_words_excerpt.json');
  const F = D.findFillers(words, {}), fset = new Set();
  F.forEach(f => { for (let i = f.i0; i <= f.i1; i++) fset.add(i); });
  const L = T.lostSpeech(require('./fixtures/td4/repaired.json'), words, { isFiller: i => fset.has(i) });
  const big = L.find(l => Math.abs(l.at - 923.506) < 0.01);
  check(!!big && big.slivers === 3 && Math.abs(big.at2 - 923.673) < 0.01, 'the 15:23 hole is found as ONE cut, scraps included');
  check(!!big && Math.abs(big.srcFrom - 2028.235) < 0.01 && Math.abs(big.srcTo - 2044.793) < 0.01, 'what is missing: 33:48.24-34:04.79 of the original');
  check(L.length === 3 && L.some(l => Math.abs(l.at - 302.177) < 0.01) && L.some(l => Math.abs(l.at - 507.257) < 0.01), 'hand-made cuts that skip words are listed too (' + L.length + ')');
  check(/Speech cut at 15:23\.51/.test(T.describe({ blocks: [], desync: [], moves: [], lost: L }).map(x => x.text).join(' ')), 'described in words');
}

console.log(failed ? '\n' + failed + ' failed' : '\nall passed');
process.exit(failed ? 1 : 0);
