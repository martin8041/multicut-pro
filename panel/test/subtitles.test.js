// Multi-speaker subtitles: node test/subtitles.test.js
'use strict';
const D = require('../js/detect.js');
const HOP = 0.025;
let failed = 0;
const check = (ok, msg) => { console.log((ok ? 'ok   ' : 'FAIL ') + msg); if (!ok) failed++; };
const words = (text, s, step, spk) => text.split(' ').map((w, i) => ({ s: s + i * step, e: s + i * step + step * 0.8, w, spk }));

// two mics: A talks 0-6 s, B says "Yeah, totally." at 3 s; each mic hears the other at -24 dB
const n = Math.round(10 / HOP), envA = new Float32Array(n).fill(-70), envB = new Float32Array(n).fill(-70);
const talk = (me, other, s, e) => { for (let h = Math.round(s / HOP); h < Math.round(e / HOP); h++) { me[h] = -18; other[h] = Math.max(other[h], -42); } };
talk(envA, envB, 0, 6); talk(envB, envA, 3, 3.9);
const perTrack = {
  a: words('So I went to the store and they had nothing at all', 0.1, 0.5),
  // B's mic also transcribed some of A's words through bleed
  b: words('Yeah, totally.', 3.0, 0.4).concat(words('the store and', 1.6, 0.5)),
};
const w = D.speakerWords(perTrack, { a: envA, b: envB }, HOP);
check(!w.some(x => x.spk === 'b' && /store/.test(x.w)), 'bleed words on B\'s mic are dropped');
check(w.filter(x => x.spk === 'b').length === 2, 'B\'s own words are kept');
check(w.filter(x => x.spk === 'a').length === 12, 'A keeps all its words');

const cues = D.buildSpeakerCues(w, { style: 'dash', maxChars: 42, lines: 2, maxDur: 6, cps: 17, minDur: 0.8, minGap: 0.084 });
console.log(cues.map(c => c.start.toFixed(2) + '-' + c.end.toFixed(2) + ' ' + JSON.stringify(c.text)).join('\n'));
let overlap = false;
for (let i = 1; i < cues.length; i++) if (cues[i].start < cues[i - 1].end + 0.08) overlap = true;
check(!overlap, 'no two cues overlap (gap >= 2 frames)');
check(cues.some(c => /^- .*\n- Yeah, totally\./.test(c.text) || /^- Yeah, totally\.\n- /.test(c.text)), 'simultaneous speech shares one cue with dashes');
check(cues.every(c => c.text.split('\n').length <= 2), 'at most two lines per cue');
check(cues.every(c => c.text.split('\n').every(l => l.replace(/^- /, '').length <= 42)), 'lines within 42 characters');

const named = D.buildSpeakerCues(w, { style: 'names', names: { a: 'JACK', b: 'AJ' }, maxChars: 42, lines: 2 });
check(named.some(c => /JACK: /.test(c.text)) && named.some(c => /AJ: Yeah/.test(c.text)), 'name labels');

// a long monologue against a short interjection that can't share: still no overlap
const mono = words('this is a very long sentence that keeps going and going for quite a while without any pause at all really', 0, 0.3, 'a')
  .concat(words('mhm', 2.0, 0.3, 'b'));
const c2 = D.buildSpeakerCues(mono, { style: 'dash', maxChars: 20, lines: 2, maxDur: 4 });
let ov2 = false;
for (let i = 1; i < c2.length; i++) if (c2[i].start < c2[i - 1].end) ov2 = true;
check(!ov2, 'dense overlapping speech still never overlaps');
check(c2.every(c => c.end > c.start), 'every cue has positive duration');

// reading speed: a short cue followed by a long gap is held long enough to read
const c3 = D.buildSpeakerCues(words('Absolutely incredible stuff happening here.', 1, 0.15, 'a'), { cps: 17, minDur: 0.8 });
check(c3[0].end - c3[0].start >= c3[0].text.split('\n').join('').length / 17 - 0.01, 'held for 17 characters per second');

// ── fixes from a real 5-mic show ──
// pieces Whisper splits ("Mm" + "-hmm", "O" + "'Brien", "9" + ".5") join without a space
const pieces = [
  { s: 0, e: 0.2, w: 'Mm', sp: true, spk: 'a' }, { s: 0.2, e: 0.4, w: '-hmm.', sp: false, spk: 'a' },
  { s: 1, e: 1.2, w: 'Conan', sp: true, spk: 'a' }, { s: 1.2, e: 1.3, w: 'O', sp: true, spk: 'a' }, { s: 1.3, e: 1.6, w: "'Brien", sp: false, spk: 'a' },
  { s: 1.7, e: 1.9, w: 'at', sp: true, spk: 'a' }, { s: 1.9, e: 2.0, w: '9', sp: true, spk: 'a' }, { s: 2.0, e: 2.2, w: '.5', sp: false, spk: 'a' },
];
const pc = D.buildSpeakerCues(D.tidyWords(pieces), {}).map(c => c.text).join(' | ');
check(/Mm-hmm\./.test(pc) && /O'Brien/.test(pc) && /9\.5/.test(pc), 'split pieces joined: ' + pc);
// old transcripts without "sp": guessed from the text
const guess = D.buildSpeakerCues(D.tidyWords([{ s: 0, e: 0.2, w: 'Mm', spk: 'a' }, { s: 0.2, e: 0.4, w: '-hmm.', spk: 'a' }]), {}).map(c => c.text).join('');
check(guess === 'Mm-hmm.', 'guessed join for old transcripts: ' + guess);

// "james: I" / "nick: don't fully understand it" -> all nick
const frag = D.smoothSpeakers([{ s: 0, e: 0.15, w: 'I', spk: 'james' }].concat(words("don't fully understand it, but the story has potential.", 0.2, 0.3, 'nick')));
check(frag.every(x => x.spk === 'nick'), 'a leading one-word fragment goes to the speaker it belongs to');
// "He" alone, then mark continues lowercase -> mark
const he = D.smoothSpeakers(words('That was wild.', 0, 0.3, 'aj').concat([{ s: 1.0, e: 1.1, w: 'He', spk: 'aj2' }]).concat(words('was at dinner at the house.', 1.15, 0.3, 'mark')));
check(he.find(x => x.w === 'He').spk === 'mark', 'a fragment before a lowercase continuation goes to that speaker');

// i -> I, capital where a new speaker starts after a finished sentence, replacements
const tidy = D.tidyWords([{ s: 0, e: 0.2, w: 'yeah', spk: 'a' }, { s: 0.3, e: 0.5, w: "i'm", spk: 'a' }, { s: 0.6, e: 0.8, w: 'sure.', spk: 'a' },
  { s: 2, e: 2.3, w: 'fukunawa', spk: 'b' }, { s: 2.4, e: 2.6, w: 'directed', spk: 'b' }, { s: 2.7, e: 2.9, w: 'it.', spk: 'b' }], { replace: [['fukunawa', 'Fukunaga']] });
check(tidy.map(x => x.w).join(' ') === "Yeah I'm sure. Fukunaga directed it.", 'capitals, "I" and replacements: ' + tidy.map(x => x.w).join(' '));

// line breaks avoid ending line 1 on "the"
const wrap = D.buildCaptions(words('so we went to the store and then we drove home after', 0, 0.3), { maxChars: 32, lines: 2, maxDur: 9 });
check(!/\b(the|to|a)\n/.test(wrap[0].text), 'no dangling "the/to/a" at a line break: ' + JSON.stringify(wrap[0].text));

// colour per speaker
const col = D.buildSpeakerCues(w, { style: 'colors', colors: { a: '#FFFFFF', b: '#FFE066' } });
check(col.some(c => /<font color="#FFE066">Yeah, totally\.<\/font>/.test(c.text)), 'colour style wraps each speaker in their colour');

// ── coloured exports ──
const { DOMParser } = require('./minidom.js');
const cc = D.buildSpeakerCues(w.concat([{ s: 8, e: 8.4, w: 'Tom', spk: 'a' }, { s: 8.4, e: 8.8, w: '&', spk: 'a' }, { s: 8.8, e: 9.2, w: '<Jerry>.', spk: 'a' }]), { style: 'dash' });
const colors = { a: '#FFFFFF', b: '#FFE066' };
const ytt = D.toYTT(cc, colors);
let parsed = null; try { parsed = new DOMParser().parseFromString(ytt); } catch (e) { console.log(e.message); }
check(!!parsed && parsed.documentElement.tagName === 'timedtext', 'YTT is well-formed timed text');
check(/<pen id="1" fc="#FFFFFF"/.test(ytt) && /<pen id="2" fc="#FFE066"/.test(ytt), 'YTT has a pen (colour) per speaker');
check(/<s p="2">​?- Yeah, totally\. ?<\/s>/.test(ytt), 'YTT draws B\'s line with B\'s pen');
check(ytt.split('\n').filter(l => /<p /.test(l) && /<s/.test(l)).length > 0 && !/[a-z.,!?]<\/s>\n<s p="\d">[A-Za-z-]/.test(ytt), 'YTT guards every line break (no-break space / zero-width space)');
check(/Tom &amp; &lt;Jerry&gt;\./.test(ytt), 'YTT escapes & < >');
check(parsed && parsed.getElementsByTagName('p').length === cc.length, 'one <p> per subtitle');
const smi = D.toSAMI(cc, colors, { title: 'Test' });
check(/<font color="#FFE066">- Yeah, totally\.<\/font>/.test(smi), 'SAMI colours each speaker');
check(/<br>/.test(smi), 'SAMI breaks lines with <br>');
const syncs = smi.match(/<SYNC Start=/g).length, blanks = smi.match(/&nbsp;/g).length;
check(blanks >= 1 && syncs === cc.length + blanks, 'SAMI clears the screen after a subtitle when nothing follows right away');
check(/Tom &amp; &lt;Jerry&gt;\./.test(smi), 'SAMI escapes & < >');

console.log(failed ? '\n' + failed + ' failed' : '\nall passed');
process.exit(failed ? 1 : 0);
