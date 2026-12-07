// Integration test for the media layer: node test/media.test.js [--whisper]
// Generates a spoken test file (Windows SAPI) with long pauses, decodes it
// through ffmpeg, finds the silences, mixes a timeline and (optionally)
// transcribes it with faster-whisper.
const path = require('path'), fs = require('fs'), cp = require('child_process');
const M = require('../js/media.js');
const D = require('../js/detect.js');

(async () => {
  const dir = M.ensureDir(path.join(M.os.tmpdir(), 'MultiCutPro-test'));
  const wav = path.join(dir, 'speech.wav');
  if (!fs.existsSync(wav)) {
    const ps = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer;` +
      `$s.SetOutputToWaveFile('${wav}'); $p = New-Object System.Speech.Synthesis.PromptBuilder;` +
      `$p.AppendText('Hello and welcome to the show.'); $p.AppendBreak([TimeSpan]::FromSeconds(2));` +
      `$p.AppendText('Um, today we are talking about editing.'); $p.AppendBreak([TimeSpan]::FromSeconds(3));` +
      `$p.AppendText('Thanks for watching.'); $s.Speak($p); $s.Dispose()`;
    cp.execFileSync('powershell', ['-NoProfile', '-Command', ps]);
  }
  const tools = M.findFfmpeg();
  console.log('ffmpeg:', tools);
  const info = await M.probe(tools, wav);
  console.log('probe:', info);
  const pcm = await M.decode(tools, wav, { stream: 0 }, p => {});
  const env = await M.envelope(pcm, 0.025);
  const bp = await M.envelope(pcm, 0.025, { hp: 100, lp: 6000 });
  console.log('env hops:', env.length, 'dur', (env.length * 0.025).toFixed(2), 'band-passed hops', bp.length);
  const thr = D.autoThreshold(env);
  const sil = D.findSilence(env, 0.025, { threshold: thr, minSilence: 0.5 });
  console.log('auto threshold', thr, 'silences', sil.map(r => r.start.toFixed(2) + '-' + r.end.toFixed(2)).join(', '));
  if (sil.length < 2) throw new Error('expected at least 2 silences');

  // Timeline: the file placed twice, second copy offset by 20 s using in-point 1 s
  const dur = info.duration;
  const clips = [{ start: 0, end: dur, inPoint: 0, pcm }, { start: 20, end: 20 + dur - 1, inPoint: 1, pcm }];
  const tl = M.timelineEnvelope(clips.map(c => Object.assign({ env }, c)), 20 + dur, 0.025);
  console.log('timeline env hops', tl.length);
  const mix = await M.mixTimelineWav(clips, 20 + dur, path.join(dir, 'mix.wav'));
  console.log('mix bytes', fs.statSync(mix).size);

  if (process.argv.includes('--whisper')) {
    const py = M.findPython();
    console.log('python:', py);
    const t0 = Date.now();
    const res = await M.transcribe(py, path.join(__dirname, '..', 'tools', 'transcribe.py'), mix,
      { model: 'large-v3', onStatus: s => console.log('  status:', s) }, p => {});
    console.log('whisper', ((Date.now() - t0) / 1000).toFixed(1) + 's', res.language, res.words.map(w => w.w).join(' '));
    console.log('fillers:', D.fillerRegions(res.words));
  }
  console.log('media test OK');
})().catch(e => { console.error('FAIL', e); process.exit(1); });
