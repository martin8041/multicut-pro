// MultiCut stress suite -- panel-side runner (evaluate inside the panel
// via test/cdp.py @test/stress/run.js). Runs each scenario through the real
// Run button and saves source / plan / result XML for verify.py.
// window.__stressOnly = ['S01', ...] limits the run.
(async () => {
  const OUT = 'C:/Users/you/Documents/MultiCutTests/results';
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const $ = id => document.getElementById(id);
  const fs = window.cep_node.require('fs'), path = window.cep_node.require('path');
  const T = window.MCTest, H = window.MCHost, M = window.MCMedia;
  fs.mkdirSync(OUT, { recursive: true });
  const proj = await H.evalRaw('app.project.path');
  if (proj.indexOf('mc_stress') < 0) return { abort: 'active project is ' + proj };
  const cp = window.cep_node.require('child_process');

  // -- synthetic transcript: words laid on the ground-truth speech turns,
  // with "um" fillers and curse words at known places (the speech is
  // synthetic noise, so it can't be transcribed -- this tests everything
  // after speech recognition) --
  const truth = JSON.parse(fs.readFileSync(path.join(path.dirname(OUT), 'media', 'truth.json'), 'utf8'));
  const SPK = { camA: 'A', micA: 'A', monoA: 'A', cam5994: 'A', camB: 'B', micB: 'B', surroundB: 'B', camC: 'C', micC: 'C', cam2997: 'C' };
  function makeWords(info, opt) {
    const clips = [];
    info.audio.forEach(t => t.clips.forEach(c => { const n = String(c.name || '').replace(/\.[^.]+$/, ''); if (SPK[n] && !c.nested) clips.push({ c, spk: SPK[n] }); }));
    const words = [], marks = [];
    truth.turns.forEach((tu, i) => {
      const hit = clips.find(x => x.spk === tu.spk && x.c.inPoint <= tu.s && tu.e <= x.c.inPoint + (x.c.end - x.c.start));
      if (!hit) return;
      const off = hit.c.start - hit.c.inPoint, end = tu.e - 0.05 + off;
      let t = tu.s + 0.05 + off, k = 0;
      while (t + 0.3 <= end) {
        if (opt.fillers && i % 2 === 0 && k === 3 && t + 1.6 <= end) {
          t += 0.3;
          words.push({ w: 'um,', s: t, e: t + 0.35 });
          // allowed to go: the filler, its padding and the pause after it
          marks.push({ kind: 'filler', s: t, e: t + 0.35, allow: [t - 0.15, t + 0.35 + 0.3 + 0.1] });
          t += 0.65; k++; continue;
        }
        let w = 'word' + k;
        if (opt.curses && i % 3 === 1 && k === 2) { w = 'fuck'; marks.push({ kind: 'curse', s: t, e: t + 0.3 }); }
        words.push({ w, s: t, e: t + 0.3 });
        t += 0.38; k++;
      }
    });
    words.sort((a, b) => a.s - b.s);
    return { words, marks };
  }
  function tKey(S) {      // same as the panel's transcriptKey()
    const sel = (S.cfg.srTracks || []).join(',');
    const sig = sel + '#' + S.info.audio.map(t => t.muted ? 'm' : t.clips.map(c => [c.start, c.end, c.inPoint, c.path].join(',')).join(';')).join('|');
    let h = 0;
    for (let i = 0; i < sig.length; i++) h = (h * 31 + sig.charCodeAt(i)) | 0;
    return S.info.id.replace(/[^a-z0-9-]/gi, '') + '_' + (h >>> 0).toString(16);
  }
  function setTranscript(S, words) {
    S.transcript = { words, key: tKey(S), seqId: S.info.id, language: 'en', duration: S.info.end };
    S.flo = null;
  }
  // original seconds -> cut seconds (null when removed)
  function cutMap(remove) {
    const rm = remove.slice().sort((a, b) => a.start - b.start);
    return t => { let d = 0; for (const x of rm) { if (t >= x.end) d += x.end - x.start; else if (t >= x.start) return null; } return t - d; };
  }
  const premMem = () => new Promise(res => cp.exec('tasklist /fi "imagename eq Adobe Premiere Pro.exe" /fo csv /nh', (e, out) => {
    const m = /"([\d,.\s]+) K"/.exec(out || ''); res(m ? Math.round(parseInt(m[1].replace(/\D/g, ''), 10) / 1024) : 0);
  }));
  // play the sequence for a few seconds: memory growth + dropped frames
  async function playCheck(seqId, secs) {
    await H.call('openSeq', { id: seqId }); await wait(1500);
    await H.evalRaw('(function(){var s=app.project.activeSequence; s.setPlayerPosition("0"); app.enableQE(); qe.project.getActiveSequence().player.enableStatistics(); return "ok";})()');
    const m0 = await premMem();
    await H.evalRaw('(function(){app.enableQE(); qe.project.getActiveSequence().player.play(1.0); return "ok";})()');
    let peak = m0;
    for (let i = 0; i < secs; i++) { await wait(1000); peak = Math.max(peak, await premMem()); }
    const stats = 'var p=qe.project.getActiveSequence().player; var o=p.isPlaying+","+p.droppedFrames+","+p.totalFrames+","+p.avgFPS;';
    let st = await H.evalRaw('(function(){app.enableQE(); ' + stats + ' return o;})()');
    if (/NaN|undefined/.test(st)) { await wait(700); st = await H.evalRaw('(function(){app.enableQE(); ' + stats + ' return o;})()'); }
    await H.evalRaw('(function(){app.enableQE(); qe.project.getActiveSequence().player.stop(); return "ok";})()');
    await wait(1500);
    const m1 = await premMem();
    const [playing, dropped, total, fps] = String(st).split(',');
    const num = v => (isFinite(+v) ? +(+v).toFixed(1) : null);
    return { memStartMB: m0, memPeakMB: peak, memAfterMB: m1, playing: playing === 'true', dropped: num(dropped), total: num(total), avgFPS: num(fps), secs };
  }
  async function clickRun() {
    T.S.lastRun = null;
    const t0 = Date.now();
    $('btn-run').click();
    await wait(800);
    while ($('btn-run').disabled) { await wait(500); if (Date.now() - t0 > 600000) { $('btn-cancel') && $('btn-cancel').click(); throw new Error('timeout'); } }
    return (Date.now() - t0) / 1000;
  }
  // the runner changes the panel's settings: keep the user's, put them back at the end
  const cfgBackup = JSON.stringify(T.S.cfg);
  const FL = ['fl-where', 'sr-where', 'mc-where', 'fl-curse', 'fl-sounds'];
  const keepFl = {}; FL.forEach(id => { const e = $(id); if (e) keepFl[id] = e.type === 'checkbox' ? e.checked : e.value; });
  const setField = (id, v) => { const e = $(id); if (!e) return; if (e.type === 'checkbox') e.checked = v; else e.value = v; e.dispatchEvent(new Event('change', { bubbles: true })); };

  const mc3 = { mics: { 0: { on: true, name: 'A' }, 1: { on: true, name: 'B' }, 2: { on: true, name: 'C' } },
                cams: { 0: { speakers: [0], wide: false }, 1: { speakers: [1], wide: false }, 2: { speakers: [2], wide: false } } };
  const SC = [
    { id: 'S01', seq: '[MC TEST] S01 linked', steps: { silence: true } },
    { id: 'S02', seq: '[MC TEST] S02 effects', steps: { silence: true } },
    { id: 'S03', seq: '[MC TEST] S03 speed', steps: { silence: true } },
    { id: 'S04', seq: '[MC TEST] S04 transitions', steps: { silence: true } },
    { id: 'S05', seq: '[MC TEST] S05 adjustment', steps: { silence: true } },
    { id: 'S06', seq: '[MC TEST] S06 markers', steps: { silence: true } },
    { id: 'S07', seq: '[MC TEST] S07 tracks', steps: { silence: true } },
    { id: 'S08', seq: '[MC TEST] S08 nested', steps: { silence: true } },
    { id: 'S09', seq: '[MC TEST] S09 multicam clip', steps: { silence: true } },
    { id: 'S10', seq: '[MC TEST] S10 3cam', steps: { silence: true, multicam: true }, cfg: mc3 },
    { id: 'S10n', seq: '[MC TEST] S10 3cam', steps: { silence: true, multicam: true }, cfg: mc3, nest: true },
    { id: 'S03n', seq: '[MC TEST] S03 speed', steps: { silence: true }, nest: true },
    { id: 'S13', seq: '[MC TEST] S13 keyframed fx', steps: { silence: true } },
    { id: 'S14', seq: '[MC TEST] S14 per-clip fx', steps: { silence: true } },
    { id: 'S15', seq: '[MC TEST] S15 adjustment fx', steps: { silence: true } },
    { id: 'S16', seq: '[MC TEST] S16 multicam fx', steps: { silence: true, multicam: true }, cfg: mc3 },
    { id: 'S16n', seq: '[MC TEST] S16 multicam fx', steps: { silence: true, multicam: true }, cfg: mc3, nest: true },
    { id: 'S17', seq: '[MC TEST] S17 mixed audio fx', steps: { silence: true } },
    { id: 'S12', seq: '[MC TEST] S12 audio effect', steps: { silence: true } },
    { id: 'S11', seq: '[MC TEST] S11 kept transition', steps: { silence: true } },
    { id: 'S11f', seq: '[MC TEST] S11 kept transition', steps: { silence: true }, engine: 'flat' },
    { id: 'S02f', seq: '[MC TEST] S02 effects', steps: { silence: true }, engine: 'flat' },
    { id: 'S04f', seq: '[MC TEST] S04 transitions', steps: { silence: true }, engine: 'flat' },
    { id: 'S05f', seq: '[MC TEST] S05 adjustment', steps: { silence: true }, engine: 'flat' },
    { id: 'S07f', seq: '[MC TEST] S07 tracks', steps: { silence: true }, engine: 'flat' },
    { id: 'S03f', seq: '[MC TEST] S03 speed', steps: { silence: true }, engine: 'flat' },
    { id: 'S10f', seq: '[MC TEST] S10 3cam', steps: { silence: true, multicam: true }, cfg: mc3, engine: 'flat' },
    // fillers / bleeps (synthetic transcript), inside + outer on nested builds, playback RAM
    { id: 'S20', seq: '[MC TEST] S10 3cam', steps: { silence: true, fillers: true }, cfg: mc3, words: { fillers: true } },
    { id: 'S21', seq: '[MC TEST] S10 3cam', steps: { fillers: true }, cfg: mc3, words: { curses: true }, curse: 'bleep' },
    { id: 'S22', seq: '[MC TEST] S10 3cam', steps: { silence: true, multicam: true, fillers: true }, cfg: mc3, words: { fillers: true, curses: true }, curse: 'bleep', ram: true },
    { id: 'S23', seq: '[MC TEST] S10 3cam', pre: { steps: { silence: true, multicam: true }, nest: true }, steps: { fillers: true }, cfg: mc3, words: { fillers: true }, where: 'inside', ram: true },
    { id: 'S24', seq: '[MC TEST] S10 3cam', pre: { steps: { silence: true, multicam: true }, nest: true }, steps: { fillers: true }, cfg: mc3, words: { fillers: true }, where: 'outer', ram: true },
    // the same nest / inside options on every tool
    { id: 'S25', seq: '[MC TEST] S10 3cam', pre: { steps: { silence: true, multicam: true }, nest: true }, steps: { silence: true }, cfg: mc3, where: 'inside' },
    { id: 'S26', seq: '[MC TEST] S10 3cam', pre: { steps: { silence: true }, nest: true }, steps: { multicam: true }, cfg: mc3, where: 'inside' },
    { id: 'S27', seq: '[MC TEST] S10 3cam', steps: { silence: true, fillers: true }, cfg: mc3, words: { fillers: true }, nest: true },
    { id: 'S29', seq: '[MC TEST] S10 3cam', pre: { steps: { silence: true } }, steps: { fillers: true }, cfg: mc3, words: { fillers: true }, where: 'inside', expectNest: true },
    { id: 'S28', seq: '[MC TEST] S10 3cam', pre: { steps: { silence: true, fillers: true }, nest: true }, steps: { silence: true }, cfg: mc3, words: { fillers: true }, where: 'inside' },
  ].filter(s => !window.__stressOnly || window.__stressOnly.includes(s.id));

  const seqId = await H.evalRaw('(function(){var a=[];for(var i=0;i<app.project.sequences.numSequences;i++){var s=app.project.sequences[i];a.push(s.name+"\\t"+s.sequenceID);}return a.join("\\n");})()');
  const ids = {}; seqId.split('\n').forEach(l => { const [n, i] = l.split('\t'); if (n.indexOf('[MC TEST]') === 0 && n.indexOf('[MultiCut]') < 0) ids[n] = i; });
  const keepNest = $('set-nest').checked, keepEngine = $('set-engine').value;
  const xmlDir = path.join(M.CACHE_DIR, 'xml');
  // merge with earlier runs (by scenario id)
  const resPath = path.join(OUT, 'results.json');
  let results = [];
  try { results = JSON.parse(fs.readFileSync(resPath, 'utf8')).filter(x => !SC.some(s => s.id === x.id)); } catch (e) {}
  for (const sc of SC) {
    const r = { id: sc.id, seq: sc.seq, steps: sc.steps };
    try {
      if (!ids[sc.seq]) throw new Error('scenario sequence missing');
      await H.call('openSeq', { id: ids[sc.seq] });
      await wait(1500);
      const S = T.S;
      S.cfg.srTracks = null; S.cfg.protect = []; S.cfg.mics = {}; S.cfg.cams = {};
      if (sc.cfg) { S.cfg.mics = JSON.parse(JSON.stringify(sc.cfg.mics)); S.cfg.cams = JSON.parse(JSON.stringify(sc.cfg.cams)); }
      const want = Object.assign({ multicam: false, silence: false, fillers: false, zoom: false, captions: false }, sc.steps);
      S.cfg.steps = want;
      await T.refreshInfo(true);
      if (!sc.cfg) { S.cfg.mics = {}; S.cfg.cams = {}; T.buildTrackUI(); }
      S.stepsLocked = true;          // the harness chooses steps + nesting itself
      $('set-nest').checked = !!sc.nest; $('set-engine').value = sc.engine || 'xml';
      ['sr-where', 'mc-where', 'fl-where'].forEach(id => setField(id, sc.where || 'outer'));
      setField('fl-curse', sc.curse || 'off'); setField('fl-sounds', true);
      let marks = [];
      const gen = sc.words ? makeWords(S.info, sc.words) : { words: [], marks: [] };
      marks = gen.marks;
      if (sc.words) setTranscript(S, gen.words);
      if (sc.pre) {
        // build the nested sequence first, then work on it
        S.cfg.steps = Object.assign({ multicam: false, silence: false, fillers: false, zoom: false, captions: false }, sc.pre.steps);
        $('set-nest').checked = !!sc.pre.nest;
        r.preSeconds = +(await clickRun()).toFixed(1);
        if (!T.S.lastRun) throw new Error('pre-build failed');
        r.preRemove = T.S.lastRun.plan.remove;
        await T.refreshInfo(true);
        const f = cutMap(r.preRemove);
        const words = gen.words.map(w => { const a = f(w.s), b = f(w.e); return a == null || b == null ? null : Object.assign({}, w, { s: a, e: b }); }).filter(Boolean);
        r.origId = T.S.lastRun.srcId;
        r.origMarks = marks;
        // checked against the sequence the final run cut (the flat source when it rebuilt)
        marks = marks.map(m => { const a = f(m.s), b = f(m.e); if (a == null || b == null) return null; const x = m.allow ? f(m.allow[0]) : a, y = m.allow ? f(m.allow[1]) : b; return Object.assign({}, m, { s: a, e: b, allow: m.allow && [x == null ? a : x, y == null ? b : y] }); }).filter(Boolean);
        S.cfg.steps = want; $('set-nest').checked = !!sc.nest;
        if (sc.words) setTranscript(S, words);
      }
      r.fillerTruth = marks;
      r.settings = ['sr-thresh', 'sr-min', 'sr-pad', 'sr-keep'].reduce((o, k) => { if ($(k)) o[k] = $(k).value; return o; }, {});
      const before = new Set(fs.existsSync(xmlDir) ? fs.readdirSync(xmlDir) : []);
      const nLog = document.querySelectorAll('#log .log-line').length;
      r.srcInfo = await H.call('info', { flatten: false }).then(i => ({ id: i.id, end: i.end, fps: i.fps,
        video: i.video.map(t => t.clips.length), audio: i.audio.map(t => t.clips.length) }));
      r.seconds = +(await clickRun()).toFixed(1);
      const LR = T.S.lastRun;
      // fillers inside the nests rebuild from the flat source: verify against it
      if (sc.where === 'inside' && LR) r.srcInfo = { id: LR.srcId };
      if (r.origId && LR && LR.srcId === r.origId) r.fillerTruth = r.origMarks;
      if (sc.expectNest) r.expectNest = true;
      if (LR && LR.xmlOpts) r.xmlOpts = LR.xmlOpts;
      r.plan = LR ? LR.plan : { remove: [], segments: [], camV: [], missing: true };
      r.log = [...document.querySelectorAll('#log .log-line')].slice(nLog).map(l => l.textContent.replace(/^\d\d:\d\d:\d\d/, ''));
      const fresh = (fs.existsSync(xmlDir) ? fs.readdirSync(xmlDir) : []).filter(f => !before.has(f));
      const pick = suf => fresh.filter(f => f.endsWith(suf)).sort().pop();
      const cp = (f, to) => { if (f) { fs.copyFileSync(path.join(xmlDir, f), path.join(OUT, to)); return to; } return null; };
      r.srcXml = cp(pick('_src.xml'), sc.id + '_src.xml');
      r.planXml = cp(pick('_edit.xml'), sc.id + '_plan.xml');
      const act = await H.call('info', { flatten: false });
      r.out = { id: act.id, name: act.name, end: act.end };
      if (act.id !== r.srcInfo.id) {
        await H.call('exportXml', { path: path.join(OUT, sc.id + '_result.xml') });
        r.resultXml = sc.id + '_result.xml';
      } else {
        // edited in place (native engines): export the edited sequence
        r.inPlace = true;
      }
      if (!r.srcXml) {   // native engine: export the source too for the verifier
        await H.call('openSeq', { id: r.srcInfo.id }); await wait(800);
        await H.call('exportXml', { path: path.join(OUT, sc.id + '_src.xml') }); r.srcXml = sc.id + '_src.xml';
      }
      if (sc.ram && r.out && r.out.id) r.ram = await playCheck(r.out.id, 10);
    } catch (e) { r.error = String(e && e.message || e); }
    results.push(r);
    fs.writeFileSync(resPath, JSON.stringify(results, null, 1));
  }
  T.S.stepsLocked = false;
  Object.keys(keepFl).forEach(id => setField(id, keepFl[id]));
  try { localStorage.setItem('MultiCutPro.v3', cfgBackup); if (T.reloadCfg) T.reloadCfg(); } catch (e) {}
  $('set-nest').checked = keepNest; $('set-engine').value = keepEngine;
  return results.filter(r => SC.some(s => s.id === r.id)).map(r => r.id + ': ' + (r.error ? 'ERROR ' + r.error : r.seconds + 's -> ' + (r.out && r.out.name) + (r.inPlace ? ' (in place)' : '')));
})()
