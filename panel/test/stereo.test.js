// Stereo clips export as two mono tracks: track numbers must still match
// Premiere's. node test/stereo.test.js  (real XML: True Detective 4, 6 audio
// tracks in Premiere, 9 in the XML because of one stereo camera-audio piece)
'use strict';
const fs = require('fs'), path = require('path');
const { DOMParser, XMLSerializer } = require('./minidom.js');
global.DOMParser = DOMParser; global.XMLSerializer = XMLSerializer;
const MCXml = require('../js/xmeml.js').MCXml;
let failed = 0;
const check = (ok, msg) => { console.log((ok ? 'ok   ' : 'FAIL ') + msg); if (!ok) failed++; };

const src = fs.readFileSync(path.join(__dirname, 'fixtures', 'td4', 'src.xml'), 'utf8');
const remove = [{ start: 100, end: 110 }, { start: 3330, end: 3335 }];      // one cut early, one inside the stereo piece
const count = (xml, ti) => {
  const doc = new DOMParser().parseFromString(xml), seq = doc.documentElement.getElementsByTagName('sequence')[0];
  const child = (el, tag) => el.childNodes.filter(c => c.tagName === tag);
  const tr = child(child(child(seq, 'media')[0], 'audio')[0], 'track')[ti];
  return child(tr, 'clipitem').length;
};
// "Don't cut" Premiere's A6 (the mix) = index 5
const out = MCXml.transform(src, { fps: 24000 / 1001, remove, segments: [], camTracks: [], protect: ['a5'], name: 't' }).xml;
check(count(out, 8) === 1, 'XML track 9 (Premiere A6, the mix) is left whole');
check(count(out, 5) > 3, 'XML track 6 (Premiere A4, Nick B) is cut (' + count(out, 5) + ' pieces)');
check(count(out, 2) === count(out, 1) - 2 || count(out, 2) >= 2, 'XML track 3 (right channel of A2\'s stereo piece) is cut like its partner');
// a per-mic mute on Premiere's A4 (Nick B) lands on XML track 6, not on track 4
const m = MCXml.transform(src, { fps: 24000 / 1001, remove: [], segments: [], camTracks: [], trackMute: { 3: [{ start: 200, end: 201 }] }, name: 't' }).xml;
const disabledOn = ti => { const doc = new DOMParser().parseFromString(m), seq = doc.documentElement.getElementsByTagName('sequence')[0];
  const child = (el, tag) => el.childNodes.filter(c => c.tagName === tag);
  const tr = child(child(child(seq, 'media')[0], 'audio')[0], 'track')[ti];
  return child(tr, 'clipitem').filter(c => (child(c, 'enabled')[0] || {}).textContent === 'FALSE').length; };
check(disabledOn(5) === 1 && disabledOn(3) === 0, 'mute for Premiere A4 hits Nick B (XML track 6), not Mark (XML track 4)');

console.log(failed ? '\n' + failed + ' failed' : '\nall passed');
process.exit(failed ? 1 : 0);
