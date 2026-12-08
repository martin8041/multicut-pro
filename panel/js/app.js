// MultiCut Pro -- panel controller.
// Flow:  Analyze  = read sequence + decode audio + detect  (no edits)
//        Run      = Analyze if needed, transcribe if needed, then edit a
//                   COPY of the sequence through script.jsx primitives.
(function () {
  'use strict';

  const D = window.MCDetect, M = window.MCMedia, H = window.MCHost, SUBS = window.MCSubs, QA = window.MCSubQA, TL = window.MCTimeline;
  const HOP = 0.025;                      // analysis resolution (25 ms)
  const LS_KEY = 'MultiCutPro.v3';
  const CAM_COLORS = ['#6f9cf0', '#d9925a', '#6bbf7a', '#a98be0', '#cfb35f', '#5fbcc4', '#d97b9b', '#9a9a9a'];

  const $ = id => document.getElementById(id);
  function devCopy() {
    if (typeof __MC_DEV__ === 'undefined' || __MC_DEV__) {
      try {
        const dir = H && H.extensionPath();
        return !!(dir && M && M.exists(M.path.join(dir, '.debug')));
      } catch (e) {}
    }
    return false;
  }
  const S = {
    info: null, tools: null, python: null,
    analysis: null,          // { seqId, duration, fps, trackEnv:{a:env}, sources, clipsByTrack }
    transcript: null,        // { key, words, language }
    plan: null,
    running: false, cancelled: false, t0: 0,
    cfg: null
  };

  // ════════════════════════════════════════════════════════════════
  //  Config (persisted)
  // ════════════════════════════════════════════════════════════════
  const DEFAULT_CFG = {
    steps: { multicam: false, silence: true, fillers: false, zoom: false, captions: false },   // what the next run does (derived from the open tab)
    workflow: { silence: true, multicam: false, zoom: false, nest: false, fillers: false, captions: false },
    activeTab: 'workflow',
    lutIds: {},      // LUT file (lower case) -> Premiere's Input LUT id, learned
    mics: {},        // audioIdx -> { on, name }
    cams: {},        // videoIdx -> { speakers:[audioIdx], wide:bool, name }
    srTracks: null,  // [audioIdx] or null = all with clips
    protect: [],     // ['a3', 'v4']
    zmTracks: null,  // [videoIdx] or null = camera tracks / V1
    sliders: {}, segs: {}, fields: {}
  };

  function loadCfg() {
    let c = null;
    try { c = JSON.parse(localStorage.getItem(LS_KEY)); } catch (e) {}
    return migrateCfg(Object.assign(JSON.parse(JSON.stringify(DEFAULT_CFG)), c || {}));
  }
  // Older versions turned tabs on/off with switches; those become the workflow steps.
  function migrateCfg(c) {
    if (!c.workflow || c.workflowFrom !== 2) {
      const st = c.steps || {};
      c.workflow = { silence: !!st.silence, multicam: !!st.multicam, zoom: !!st.zoom, nest: !!(c.fields || {})['set-nest'], fillers: !!st.fillers, captions: !!st.captions };
      if (!Object.values(c.workflow).some(Boolean)) c.workflow.silence = true;
      c.fields = c.fields || {}; if (st.zoom) c.fields['zm-on'] = true;
      c.workflowFrom = 2;
    }
    // starting speaker colours (Caped Critiquers); colours you pick win
    c.spkColors = Object.assign({ aj: '#FFD54F', nick: '#61E8FF', mark: '#FF8B86', james: '#C9AAFF', jack: '#A7EE79' }, c.colorsFrom === 2 ? c.spkColors : {});
    c.colorsFrom = 2;
    // the "Nested" engine was removed (far too slow and memory-hungry on long shows)
    if (c.fields && c.fields['set-engine'] === 'nested') c.fields['set-engine'] = 'xml';
    // one export format (a list) became a tick per format
    SUBS.migrateExportFields(c.fields);
    return c;
  }
  let saveTimer = null;
  function saveCfg() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { try { localStorage.setItem(LS_KEY, JSON.stringify(S.cfg)); } catch (e) {} }, 250);
  }

  // ════════════════════════════════════════════════════════════════
  //  Logging / status
  // ════════════════════════════════════════════════════════════════
  function ts() { const d = new Date(); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0'); }
  function log(msg, cls, diagnostic) {
    const scope = S.logScope || toolTab();
    const make = () => {
      const line = document.createElement('div');
      line.className = 'log-line';
      if (diagnostic) line.dataset.diagnostic = diagnostic;
      const a = document.createElement('span'); a.className = 'log-ts'; a.textContent = ts();
      const b = document.createElement('span'); b.className = cls || ''; b.textContent = msg;
      line.appendChild(a); line.appendChild(b);
      return line;
    };
    // the run's own tab, plus the all-tabs activity log
    [document.querySelector('.tab-log[data-scope="' + scope + '"]'), $('log')].forEach(el => {
      if (!el) return;
      el.appendChild(make());
      while (el.childNodes.length > 400) el.removeChild(el.firstChild);
      el.scrollTop = el.scrollHeight;
    });
    console.log('[MultiCut] ' + msg);
  }
  function status(msg, state) {
    $('status').textContent = msg;
    $('dot').className = 'status-dot ' + (state || '');
  }
  function progress(f) { $('progress').style.width = Math.round(Math.max(0, Math.min(1, f)) * 100) + '%'; }
  let elapsedTimer = null;
  function setRunning(on) {
    S.running = on; S.cancelled = false;
    $('btn-run').disabled = on; $('btn-analyze').disabled = on; $('btn-cancel').disabled = !on;
    $('btn-run').textContent = on ? '⏳ Working…' : runLabel();
    clearInterval(elapsedTimer);
    if (on) {
      S.t0 = Date.now();
      elapsedTimer = setInterval(() => { $('elapsed').textContent = D.fmtDur((Date.now() - S.t0) / 1000); }, 500);
    }
  }
  function checkCancel() { if (S.cancelled) throw new Error('Cancelled.'); }

  // ════════════════════════════════════════════════════════════════
  //  Generic controls
  // ════════════════════════════════════════════════════════════════
  const FMT = {
    hz: v => v >= 1000 ? (v / 1000).toFixed(1) + 'k Hz' : v + ' Hz',
    db: v => v + ' dB', db1: v => v.toFixed(1) + ' dB',
    s0off: v => v <= 0 ? 'off' : v.toFixed(0) + ' s', s1: v => v.toFixed(1) + ' s', s2: v => v.toFixed(2) + ' s',
    s2off: v => v <= 0 ? 'off' : v.toFixed(2) + ' s',
    s1off: v => v <= 0 ? 'off' : v.toFixed(1) + ' s',
    pct: v => v + '%', frac: v => Math.round(v * 100) + '%', int: v => String(Math.round(v)),
    nth: v => v === 1 ? 'every other' : '1 in ' + (v + 1)
  };
  const sliders = {};
  function buildSliders() {
    document.querySelectorAll('.slider').forEach(el => {
      const id = el.dataset.id;
      const saved = S.cfg.sliders[id];
      el.innerHTML = '<div class="slider-head"><span class="slider-label"></span><span class="slider-value"></span></div>' +
                     '<input type="range">';
      const lab = el.querySelector('.slider-label'), val = el.querySelector('.slider-value'), inp = el.querySelector('input');
      lab.textContent = el.dataset.label;
      if (el.dataset.tip) lab.title = el.dataset.tip;
      inp.id = id; inp.min = el.dataset.min; inp.max = el.dataset.max; inp.step = el.dataset.step;
      if (el.dataset.cls) inp.className = el.dataset.cls;
      inp.value = saved != null ? saved : el.dataset.val;
      const fmt = FMT[el.dataset.fmt] || (v => String(v));
      const upd = () => { val.textContent = fmt(parseFloat(inp.value)); };
      inp.addEventListener('input', () => { upd(); S.cfg.sliders[id] = parseFloat(inp.value); saveCfg(); onSettingChanged(id); });
      upd();
      sliders[id] = { el: inp, def: parseFloat(el.dataset.val), set: v => { inp.value = v; upd(); S.cfg.sliders[id] = parseFloat(inp.value); } };
    });
  }
  const sv = id => parseFloat($(id).value);

  function buildSegs() {
    document.querySelectorAll('.seg').forEach(seg => {
      const name = seg.dataset.name;
      const saved = S.cfg.segs[name];
      seg.querySelectorAll('.seg-btn').forEach(b => {
        if (saved != null) b.classList.toggle('active', b.dataset.val === String(saved));
        b.addEventListener('click', () => {
          seg.querySelectorAll('.seg-btn').forEach(x => x.classList.remove('active'));
          b.classList.add('active');
          S.cfg.segs[name] = b.dataset.val; saveCfg(); onSettingChanged(name);
        });
      });
    });
  }
  function segVal(name) { const a = document.querySelector('.seg[data-name="' + name + '"] .seg-btn.active'); return a ? a.dataset.val : null; }

  const FIELD_IDS = ['fl-words', 'fl-sounds', 'fl-youknow', 'fl-imean', 'fl-like', 'fl-repeats', 'fl-curse', 'fl-custom', 'fl-closegap',
    'tr-model', 'tr-lang', 'cp-upper', 'cp-strip', 'set-ffmpeg', 'set-python', 'set-device', 'set-asr', 'set-suffix', 'set-marker-color', 'set-engine', 'set-liftgrades', 'fl-where', 'set-unsafe', 'zm-on', 'sr-nest', 'mc-nest', 'fl-nest', 'sr-where', 'mc-where', 'set-movelut', 'set-lowmem', 'fl-kind', 'fl-filter', 'cp-style', 'cp-model', 'cp-vocab', 'cp-replace', 'cp-fmt-srt', 'cp-fmt-ytt', 'cp-fmt-smi', 'fl-coughs', 'cp-layout', 'cp-autosave', 'cp-qa', 'rt-lips', 'rt-marker', 'set-rt-python', 'set-rt-latentsync'];
  // What runs is decided by the open tab: a tool tab runs just that tool,
  // the Workflow tab runs its ticked steps (in order). No hidden switches.
  const TAB_ACTIONS = { workflow: 'Run workflow', silence: 'Cut silences', multicam: 'Switch cameras', fillers: 'Cut fillers', captions: 'Make captions', retake: 'Generate takes' };
  const WF_ORDER = ['silence', 'multicam', 'zoom', 'nest', 'fillers', 'captions'];
  const PRESET_NAMES = { silence: 'Silence', multicam: 'Cameras', fillers: 'Fillers', captions: 'Captions' };
  const WF_NAMES = { silence: 'Cut silences', multicam: 'Switch cameras', zoom: 'Punch-in zooms', nest: 'Nest each track', fillers: 'Cut fillers', captions: 'Make captions' };
  // the tool tab whose job the Run button does (the ⚙ tab keeps the last one)
  function toolTab() { const t = S.cfg.activeTab || 'workflow'; return t === 'settings' ? (S.cfg.lastTool || 'workflow') : t; }
  function stepsFor(tab) {
    const st = { multicam: false, silence: false, fillers: false, zoom: false, captions: false };
    if (tab === 'workflow') WF_ORDER.forEach(k => { if (k in st) st[k] = !!S.cfg.workflow[k]; });
    else if (tab === 'silence') { st.silence = true; st.zoom = !!$('zm-on').checked; }
    else if (tab in st) st[tab] = true;
    return st;
  }
  function testStepsLocked() {
    return (typeof __MC_DEV__ === 'undefined' || __MC_DEV__) && S.stepsLocked;
  }
  function syncSteps() {
    if (!testStepsLocked()) S.cfg.steps = stepsFor(toolTab());
    document.querySelectorAll('.wf-toggle').forEach(cb => {
      cb.checked = !!S.cfg.workflow[cb.dataset.wf];
      cb.closest('.wf-step').classList.toggle('on', cb.checked);
    });
    const on = WF_ORDER.filter(k => S.cfg.workflow[k]);
    $('wf-summary').textContent = on.length ? 'Runs, in order: ' + on.map(k => WF_NAMES[k]).join(' \u2192 ') : 'Tick at least one step.';
    if (!S.running) $('btn-run').textContent = runLabel();
  }
  function runLabel() {
    const t = toolTab();
    if (t === 'workflow') {
      const n = WF_ORDER.filter(k => S.cfg.workflow[k]).length;
      return n ? 'Run workflow (' + n + ' step' + (n > 1 ? 's' : '') + ')' : 'Run workflow (tick a step)';
    }
    return TAB_ACTIONS[t];
  }

  function bindFields() {
    FIELD_IDS.forEach(id => {
      const el = $(id);
      const saved = S.cfg.fields[id];
      if (saved != null) { if (el.type === 'checkbox') el.checked = saved; else el.value = saved; }
      const ev = el.tagName === 'TEXTAREA' || el.type === 'text' ? 'input' : 'change';
      el.addEventListener(ev, () => {
        S.cfg.fields[id] = el.type === 'checkbox' ? el.checked : el.value; saveCfg(); onSettingChanged(id);
      });
    });
    document.querySelectorAll('.wf-toggle').forEach(cb => {
      cb.addEventListener('change', () => { S.cfg.workflow[cb.dataset.wf] = cb.checked; saveCfg(); syncSteps(); replan(); });
    });
    document.querySelectorAll('.wf-go').forEach(a => a.addEventListener('click', e => {
      e.preventDefault(); e.stopPropagation(); showTab(a.dataset.goto);
    }));
    $('zm-on').addEventListener('change', () => { syncSteps(); replan(); });
    syncSteps();
  }


  const ENGINE_HINTS = {
    xml: 'Rebuilds the whole cut at once and imports it \u2014 about 30 s for an hour-long show, flat clips. Effects that the import can\u2019t carry are put back automatically right after. Timelines that already contain nests are cut with the safe engine instead.',
    flat: 'Premiere makes every cut itself (Extract). Keeps absolutely everything and respects "Don\u2019t cut" tracks, but each cut gets slower as the timeline fills up \u2014 roughly 25\u201330 min for 1,000 cuts on 9 tracks.',
    razor: 'Razor + delete + move on each clip. Slowest; only if the others fail. Also used automatically for the Gaps and Disable actions.'
  };
  function updateEngineHint() { const e = $('set-engine'); if (e) $('engine-hint').textContent = ENGINE_HINTS[e.value] || ''; }
  const attr = (el, k, v) => { if (el && typeof el.setAttribute === 'function') el.setAttribute(k, v); };
  function showTab(name) {
    document.querySelectorAll('.tab').forEach(x => { x.classList.toggle('active', x.dataset.tab === name); attr(x, 'aria-selected', x.dataset.tab === name ? 'true' : 'false'); x.tabIndex = x.dataset.tab === name ? 0 : -1; });
    document.querySelectorAll('.tab-panel').forEach(x => x.classList.toggle('active', x.id === 'tab-' + name));
    S.cfg.activeTab = name;
    if (name !== 'settings') S.cfg.lastTool = name;
    if (name === 'settings') updateCacheSize();
    saveCfg();
    if (!S.running) { syncSteps(); replan(); }
    drawFreq();
  }
  document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => showTab(t.dataset.tab)));
  // keyboard: the tabs are a tab list (Tab to reach, arrows to move, Enter/Space to open)
  (() => {
    const nav = document.querySelector('nav.tabs'), tabs = Array.from(document.querySelectorAll('.tab'));
    attr(nav, 'role', 'tablist');
    tabs.forEach((t, i) => {
      attr(t, 'role', 'tab');
      attr(t, 'aria-controls', 'tab-' + t.dataset.tab);
      attr(t, 'aria-selected', t.classList.contains('active') ? 'true' : 'false');
      t.tabIndex = t.classList.contains('active') ? 0 : -1;
      if (!String(t.textContent || '').trim()) attr(t, 'aria-label', t.title || t.dataset.tab);
      attr(document.getElementById('tab-' + t.dataset.tab), 'role', 'tabpanel');
      t.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); t.click(); return; }
        const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : e.key === 'Home' ? -i : e.key === 'End' ? tabs.length - 1 - i : 0;
        if (!d) return;
        e.preventDefault();
        const n = tabs[(i + d + tabs.length) % tabs.length];
        n.focus(); n.click();
      });
    });
  })();

  // ════════════════════════════════════════════════════════════════
  //  Track UI (built from the real sequence)
  // ════════════════════════════════════════════════════════════════
  function tracksWithClips(kind) { return S.info ? S.info[kind].filter(t => t.clips.length) : []; }
  function micName(a) { const m = S.cfg.mics[a]; return (m && m.name) || (S.info && S.info.audio[a] ? S.info.audio[a].name : 'A' + (a + 1)); }
  function activeMics() { return Object.keys(S.cfg.mics).map(Number).filter(a => S.cfg.mics[a].on && S.info && S.info.audio[a]); }

  function buildTrackUI() {
    const micList = $('mic-list'), camList = $('cam-list');
    micList.innerHTML = ''; camList.innerHTML = '';
    if (!S.info) {
      micList.innerHTML = camList.innerHTML = '<div class="empty">Open a sequence, then press Refresh at the top.</div>';
      ['sr-tracks', 'sr-protect', 'zm-tracks', 'cp-tracks'].forEach(id => $(id).innerHTML = '<div class="empty">—</div>');
      return;
    }
    const auds = tracksWithClips('audio'), vids = tracksWithClips('video');

    // First time on a sequence: sensible defaults
    if (!Object.keys(S.cfg.mics).length) auds.forEach(t => { S.cfg.mics[t.index] = { on: !t.muted, name: '' }; });
    if (!Object.keys(S.cfg.cams).length && vids.length > 1) {
      const mics = auds.filter(t => !t.muted);
      vids.forEach((t, i) => { S.cfg.cams[t.index] = { speakers: mics[i] ? [mics[i].index] : [], wide: false }; });
    }

    // ── mics
    auds.forEach(t => {
      const m = S.cfg.mics[t.index] || (S.cfg.mics[t.index] = { on: false, name: '' });
      const row = document.createElement('div');
      row.className = 'row' + (m.on ? ' on' : '');
      row.innerHTML = '<span class="tag"></span><input type="text"><span class="meter" title="Share of time this mic is talking"><i></i></span><div class="toggle"></div>';
      row.querySelector('.tag').textContent = 'A' + (t.index + 1);
      const inp = row.querySelector('input');
      inp.value = m.name; inp.placeholder = t.name;
      inp.addEventListener('input', () => { m.name = inp.value; saveCfg(); refreshCamChips(); });
      const tg = row.querySelector('.toggle');
      tg.classList.toggle('on', m.on);
      tg.addEventListener('click', () => { m.on = !m.on; tg.classList.toggle('on', m.on); row.classList.toggle('on', m.on); saveCfg(); refreshCamChips(); replan(); });
      row.dataset.a = t.index;
      micList.appendChild(row);
    });
    if (!auds.length) micList.innerHTML = '<div class="empty">No audio clips in this sequence.</div>';
    $('mic-count').textContent = activeMics().length;

    // ── cams
    vids.forEach(t => {
      const c = S.cfg.cams[t.index] || (S.cfg.cams[t.index] = { speakers: [], wide: false });
      const block = document.createElement('div');
      block.className = 'cam-block';
      block.innerHTML = '<div class="row"><span class="tag"></span><input type="text"><select class="freq" title="Frequency: how often this camera is picked for forced cutaways">' +
        '<option value="50">High</option><option value="25">Medium</option><option value="10">Low</option><option value="0">Never</option></select>' +
        '<span class="wide-btn" title="Wide shot: used for crosstalk and forced cutaways">WIDE</span></div><div class="chips"></div>';
      const fq = block.querySelector('.freq');
      fq.value = String(c.freq != null ? c.freq : 50);
      fq.addEventListener('change', () => { c.freq = parseInt(fq.value, 10); saveCfg(); replan(); });
      block.querySelector('.tag').textContent = 'V' + (t.index + 1);
      block.querySelector('.tag').style.color = CAM_COLORS[t.index % CAM_COLORS.length];
      const inp = block.querySelector('input');
      inp.value = c.name || ''; inp.placeholder = t.name;
      inp.addEventListener('input', () => { c.name = inp.value; saveCfg(); });
      const wb = block.querySelector('.wide-btn');
      wb.classList.toggle('on', !!c.wide);
      wb.addEventListener('click', () => {
        const on = !c.wide;
        Object.values(S.cfg.cams).forEach(x => { x.wide = false; });   // one wide camera
        c.wide = on;
        camList.querySelectorAll('.wide-btn').forEach(x => x.classList.remove('on'));
        wb.classList.toggle('on', on);
        refreshCamRows(); saveCfg(); replan();
      });
      block.dataset.v = t.index;
      camList.appendChild(block);
    });
    if (!vids.length) camList.innerHTML = '<div class="empty">No video clips in this sequence.</div>';
    refreshCamChips();

    // ── chip pickers on the Cuts tab
    chipPicker('sr-tracks', auds.map(t => ({ key: t.index, label: 'A' + (t.index + 1) })),
      () => S.cfg.srTracks || auds.filter(t => !t.muted).map(t => t.index),
      v => { S.cfg.srTracks = v; });
    const all = auds.map(t => ({ key: 'a' + t.index, label: 'A' + (t.index + 1) }))
      .concat(vids.map(t => ({ key: 'v' + t.index, label: 'V' + (t.index + 1) })));
    chipPicker('sr-protect', all, () => S.cfg.protect || [], v => { S.cfg.protect = v; }, true);
    chipPicker('zm-tracks', vids.map(t => ({ key: t.index, label: 'V' + (t.index + 1) })),
      () => S.cfg.zmTracks || defaultZoomTracks(), v => { S.cfg.zmTracks = v; });
    // subtitles: one chip per audio track, labelled with the speaker's name
    chipPicker('cp-tracks', auds.map(t => ({ key: t.index, label: speakerName(t.index) })),
      () => subtitleTracks(), v => { S.cfg.cpTracks = v; S.subtitles = null; updateSubtitleStatus(); buildColorPickers(); });
    buildColorPickers();
    updateMeters();
  }

  function refreshCamChips() {
    document.querySelectorAll('#cam-list .cam-block').forEach(block => {
      const v = +block.dataset.v, c = S.cfg.cams[v];
      const chips = block.querySelector('.chips');
      chips.innerHTML = '';
      const mics = activeMics();
      if (!mics.length) { chips.innerHTML = '<div class="empty">Enable mic tracks above first.</div>'; }
      mics.forEach(a => {
        const ch = document.createElement('div');
        ch.className = 'chip' + (c.speakers.indexOf(a) >= 0 ? ' on' : '');
        ch.textContent = micName(a);
        ch.addEventListener('click', () => {
          const i = c.speakers.indexOf(a);
          if (i >= 0) c.speakers.splice(i, 1); else c.speakers.push(a);
          ch.classList.toggle('on', i < 0);
          refreshCamRows(); saveCfg(); replan();
        });
        chips.appendChild(ch);
      });
    });
    $('mic-count').textContent = activeMics().length;
    refreshCamRows();
  }
  function refreshCamRows() {
    let n = 0;
    document.querySelectorAll('#cam-list .cam-block').forEach(block => {
      const c = S.cfg.cams[+block.dataset.v];
      const on = c.wide || c.speakers.length > 0;
      if (on) n++;
      block.querySelector('.row').classList.toggle('on', on);
    });
    $('cam-count').textContent = n;
  }

  function chipPicker(id, items, get, set, danger) {
    const box = $(id);
    box.innerHTML = '';
    if (!items.length) { box.innerHTML = '<div class="empty">—</div>'; return; }
    items.forEach(it => {
      const ch = document.createElement('div');
      ch.className = 'chip' + (danger ? ' danger' : '') + (get().indexOf(it.key) >= 0 ? ' on' : '');
      ch.textContent = it.label;
      ch.addEventListener('click', () => {
        const cur = get().slice(), i = cur.indexOf(it.key);
        if (i >= 0) cur.splice(i, 1); else cur.push(it.key);
        set(cur); ch.classList.toggle('on', i < 0); saveCfg(); replan();
      });
      box.appendChild(ch);
    });
  }

  function cameraTracks() {
    return Object.keys(S.cfg.cams).map(Number)
      .filter(v => S.info && S.info.video[v] && (S.cfg.cams[v].wide || S.cfg.cams[v].speakers.length));
  }
  function defaultZoomTracks() {
    const cams = cameraTracks();
    if (cams.length && S.cfg.steps.multicam) return cams;
    const v = tracksWithClips('video');
    return v.length ? [v[0].index] : [];
  }

  // ════════════════════════════════════════════════════════════════
  //  Sequence info
  // ════════════════════════════════════════════════════════════════
  async function refreshInfo(quiet) {
    if (!H.available) { $('seq-chip').textContent = 'not in Premiere'; buildTrackUI(); return null; }
    try {
      const info = await H.call('info', {});
      const changed = !S.info || S.info.id !== info.id;
      S.info = info;
      if (changed) {
        // Track mappings are kept by track index, so they carry over to
        // the edited copy and to other sequences with the same layout.
        S.analysis = null; S.plan = null;
        S.transcript = loadTranscriptCache(); S.flo = null;
        updateTranscriptStatus();
      }
      $('seq-chip').textContent = info.name + ' · ' + D.fmtDur(info.end);
      $('seq-chip').title = info.name;
      buildTrackUI();
      if (!quiet) log('Sequence "' + info.name + '": ' + D.fmtDur(info.end) + ', ' +
        tracksWithClips('video').length + ' video / ' + tracksWithClips('audio').length + ' audio tracks with clips, ' +
        info.fps.toFixed(3) + ' fps', 'log-blue');
      saveCfg();
      drawPreview();
      return info;
    } catch (e) {
      S.info = null;
      $('seq-chip').textContent = 'no sequence';
      buildTrackUI();
      if (!quiet) log(e.message, 'log-amber');
      return null;
    }
  }

  // ════════════════════════════════════════════════════════════════
  //  Audio analysis
  // ════════════════════════════════════════════════════════════════
  function ensureTools() {
    if (!M) throw new Error('Node.js is not available in this panel (check the manifest has --enable-nodejs).');
    if (!S.tools) {
      // the path in Settings, else one already on this PC, else MultiCut's own download
      S.tools = M.findFfmpeg($('set-ffmpeg').value.trim() || null) || (window.ASR && ASR.bundledFfmpeg && ASR.bundledFfmpeg() ? M.findFfmpeg(ASR.bundledFfmpeg()) : null);
      if (!S.tools) throw Object.assign(new Error('ffmpeg not found. Install ffmpeg (e.g. winget install Gyan.FFmpeg) or set its path in Settings.'), { code: 'NO_FFMPEG' });
      if (!$('set-ffmpeg').value) $('set-ffmpeg').placeholder = S.tools.ffmpeg;
    }
    return S.tools;
  }

  // Every audio clip as a "virtual clip" with a concrete media file,
  // flattening nests. Each clip gets a stream/channel selector when one
  // multichannel file feeds several tracks (e.g. a recorder poly-WAV).
  async function collectSources(info) {
    const vclips = [];   // { track, start, end, inPoint, speed, path, key }
    info.audio.forEach(t => {
      if (t.muted) return;
      t.clips.forEach(c => {
        if (c.disabled) return;
        if (c.nested) (c.inner || []).forEach(v => vclips.push(Object.assign({ track: t.index, key: t.index + '/' + v.nestedTrack }, v)));
        else if (c.path) {
          const v = Object.assign({ track: t.index, key: String(t.index) }, c);
          // across a crossfade both clips play: extend what we "hear"
          (t.transitions || []).forEach(x => {
            const sp = c.speed > 0 ? c.speed : 1;
            if (x.s < c.start - 1e-6 && c.start < x.e) { v.hearStart = x.s; v.hearIn = c.inPoint - (c.start - x.s) * sp; }
            if (x.s < c.end && c.end < x.e - 1e-6) v.hearEnd = x.e;
          });
          vclips.push(v);
        }
      });
    });
    const users = {};
    vclips.forEach(v => { (users[v.path] = users[v.path] || new Set()).add(v.key); });
    for (const p in users) {
      const keys = Array.from(users[p]).sort((a, b) => parseFloat(a) - parseFloat(b) || a.localeCompare(b));
      if (keys.length < 2) { vclips.filter(v => v.path === p).forEach(v => { v.sel = { stream: 0 }; }); continue; }
      const pr = await M.probe(S.tools, p);
      vclips.filter(v => v.path === p).forEach(v => {
        const rank = keys.indexOf(v.key);
        if (pr.streams.length >= keys.length) v.sel = { stream: rank };
        else if (pr.streams[0] && pr.streams[0].channels >= keys.length) v.sel = { stream: 0, channel: rank };
        else v.sel = { stream: 0 };
      });
      log(p.split(/[\\/]/).pop() + ' feeds ' + keys.length + ' tracks → split by ' +
        (pr.streams.length >= keys.length ? 'stream' : (pr.streams[0] && pr.streams[0].channels >= keys.length ? 'channel' : 'nothing (mixed)')), 'log-blue');
    }
    return vclips;
  }

  // onlyTracks: read just these audio tracks (subtitles) -- kept apart in
  // S.subAnalysis so the cutting tools never see a partial analysis
  async function analyze(onlyTracks) {
    const info = await refreshInfo(true);
    if (!info) throw new Error('No active sequence. Click on your timeline, then try again.');
    ensureTools();
    status('Reading audio\u2026', 'running');
    let vclips = await collectSources(info);
    if (onlyTracks) vclips = vclips.filter(v => onlyTracks.indexOf(v.track) >= 0);
    if (!vclips.length) throw new Error('No analysable audio clips (unmuted, with media files) in this sequence.');

    // Decode each unique source once (cached on disk across sessions),
    // three at a time
    const uniq = {};
    vclips.forEach(v => { uniq[v.path + '|' + JSON.stringify(v.sel)] = v; });
    const list = Object.values(uniq), frac = list.map(() => 0);
    let next = 0, finished = 0;
    const worker = async () => {
      while (next < list.length) {
        checkCancel();
        const i = next++, v = list[i], name = v.path.split(/[\\/]/).pop();
        status('Reading audio: ' + name + ' (' + (finished + 1) + '/' + list.length + ')', 'running');
        const t0 = Date.now();
        v.pcm = await M.decode(S.tools, v.path, v.sel, f => { frac[i] = f; progress(frac.reduce((x, y) => x + y, 0) / list.length * 0.8); });
        frac[i] = 1; finished++;
        const dt = (Date.now() - t0) / 1000;
        if (dt > 0.5) {
          log('Decoded ' + name + (v.sel.channel != null ? ' ch' + (v.sel.channel + 1) : v.sel.stream ? ' stream ' + (v.sel.stream + 1) : '') + ' in ' + dt.toFixed(1) + 's', 'log-blue');
          try { learnRate('decode', null, dt / Math.max(0.1, M.fs.statSync(v.pcm).size / 32000 / 60)); } catch (e) {}
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, list.length) }, worker));
    vclips.forEach(v => { v.pcm = uniq[v.path + '|' + JSON.stringify(v.sel)].pcm; });

    const A = { seqId: info.id, duration: info.end, fps: info.fps, vclips, trackEnv: {}, bandEnv: {}, bandKey: '', partial: onlyTracks || null, layout: {} };
    info.audio.forEach(t => { A.layout[t.index] = trackLayout(info, t.index); });
    const tracks = Array.from(new Set(vclips.map(v => v.track)));
    for (let i = 0; i < tracks.length; i++) {
      checkCancel();
      status('Measuring loudness A' + (tracks[i] + 1), 'running');
      A.trackEnv[tracks[i]] = await trackEnvelope(A, tracks[i], null);
      progress(0.8 + 0.2 * (i + 1) / tracks.length);
    }
    if (onlyTracks) S.subAnalysis = A; else S.analysis = A;
    log('Analysed ' + tracks.length + ' audio track(s), ' + list.length + ' source file(s).', 'log-green');
    return A;
  }

  async function trackEnvelope(A, track, band) {
    const clips = A.vclips.filter(v => v.track === track);
    const withEnv = [];
    for (const c of clips) withEnv.push(Object.assign({ env: await M.envelope(c.pcm, HOP, band || {}) }, c));
    return M.timelineEnvelope(withEnv, A.duration, HOP);
  }

  // Band-limited envelopes for the multicam mics (recomputed when the
  // HP/LP sliders move).
  async function micEnvelopes(A) {
    const band = { hp: sv('mc-hp'), lp: sv('mc-lp') };
    const key = band.hp + '/' + band.lp;
    if (A.bandKey !== key) { A.bandEnv = {}; A.bandKey = key; }
    const out = {};
    for (const a of activeMics()) {
      if (!A.trackEnv[a]) continue;
      if (!A.bandEnv[a]) A.bandEnv[a] = await trackEnvelope(A, a, band);
      out[a] = A.bandEnv[a];
    }
    return out;
  }

  function updateMeters() {
    const A = S.analysis;
    document.querySelectorAll('#mic-list .row').forEach(row => {
      const a = +row.dataset.a, i = row.querySelector('.meter i');
      if (!A || !A.trackEnv[a]) { i.style.width = '0'; return; }
      const env = A.trackEnv[a], thr = sv('mc-thresh');
      let n = 0; for (let h = 0; h < env.length; h++) if (env[h] >= thr) n++;
      i.style.width = Math.round(n / Math.max(1, env.length) * 100) + '%';
      row.querySelector('.meter').title = Math.round(n / Math.max(1, env.length) * 100) + '% of the time above the speech threshold';
    });
  }

  // ════════════════════════════════════════════════════════════════
  //  Planning (pure: analysis + settings -> edit plan)
  // ════════════════════════════════════════════════════════════════
  async function makePlan() {
    const A = S.analysis;
    if (!A) return null;
    const dur = A.duration, fps = A.fps;
    const steps = S.cfg.steps;
    const plan = { duration: dur, fps, remove: [], silence: [], fillers: [], segments: [], zoom: [], combined: null, warnings: [] };

    // Silence
    const srTracks = (S.cfg.srTracks || Object.keys(A.trackEnv).map(Number)).filter(a => A.trackEnv[a]);
    plan.combined = D.maxEnvelope(srTracks.map(a => A.trackEnv[a]), Math.ceil(dur / HOP));
    if (steps.silence) {
      if (!srTracks.length) plan.warnings.push('No audio tracks selected for silence analysis.');
      plan.silence = D.findSilence(plan.combined, HOP, {
        threshold: sv('sr-thresh'), minSilence: sv('sr-min'), padBefore: sv('sr-padbefore'), padAfter: sv('sr-padafter'),
        minKeep: sv('sr-minkeep'), maxSilence: sv('sr-maxsil')
      });
    }
    // Fillers (context-aware; the review list can override each one)
    plan.fillerCands = []; plan.bleeps = []; plan.censor = null; plan.trackMute = {};
    if (steps.fillers) {
      if (S.transcript) {
        if (S.transcript.ref) await refreshLive();
        plan.fillerCands = fillerCands();
        plan.fillers = D.mergeRegions(plan.fillerCands.filter(c => c.on && !c.action).map(liveRange).filter(Boolean));
        // bleeps cover just the word (+30 ms), not the pause after it
        plan.bleeps = D.mergeRegions(plan.fillerCands.filter(c => c.on && c.action && c.trackMute == null).map(c => {
          const w0 = S.transcript.words[c.i0], w1 = S.transcript.words[c.i1];
          const r = liveRange({ start: Math.max(0, w0.s - 0.03), end: w1.e + 0.03 });
          return r ? { start: D.snap(r.start, fps), end: D.snap(r.end, fps) } : null;
        }).filter(Boolean));
        plan.censor = plan.fillerCands.some(c => c.action === 'bleep') ? 'bleep' : (plan.bleeps.length ? 'mute' : null);
        plan.trackMute = {};
        plan.fillerCands.filter(c => c.on && c.trackMute != null).forEach(c => {
          const r = liveRange(c); if (!r) return;
          (plan.trackMute[c.trackMute] = plan.trackMute[c.trackMute] || []).push({ start: D.snap(r.start, fps), end: D.snap(r.end, fps) });
        });
      } else plan.warnings.push('Filler removal needs a transcript — it will be created when you Run.');
    }
    // Snap to frames and merge
    plan.remove = D.mergeRegions(D.clampRegions(plan.silence.concat(plan.fillers).concat(S.extraRemove || []), dur)
      .map(r => ({ start: D.snap(r.start, fps), end: D.snap(r.end, fps) })), 0.5 / fps)
      .filter(r => r.end - r.start >= 1 / fps);
    if (segVal('sr-action') === 'markers' || (!steps.silence && !steps.fillers && !(S.extraRemove || []).length)) plan.cutRemove = [];
    else plan.cutRemove = plan.remove;

    // Multicam
    if (steps.multicam) {
      const mics = await micEnvelopes(A);
      const cams = {}, camWeights = {};
      let wide = -1;
      Object.keys(S.cfg.cams).map(Number).forEach(v => {
        const c = S.cfg.cams[v];
        if (!S.info.video[v]) return;
        if (c.wide) wide = v;
        camWeights[v] = c.freq != null ? c.freq : 50;
        c.speakers.forEach(a => { if (mics[a]) (cams[a] = cams[a] || []).push(v); });
      });
      if (!Object.keys(cams).length) plan.warnings.push('Multicam: assign speakers to cameras (click the chips under each camera).');
      else {
        plan.segments = D.findSpeakerSegments(mics, cams, HOP, {
          threshold: sv('mc-thresh'), margin: sv('mc-margin'), react: sv('mc-react'), holdoff: sv('mc-holdoff'),
          minShot: sv('mc-minshot'), lead: -sv('mc-delay'), wideCam: wide, crosstalk: sv('mc-cross'),
          // with cuts, forced cutaways are placed on the edited timeline below
          maxShot: plan.cutRemove.length ? 0 : sv('mc-maxshot'), wideLen: sv('mc-widelen'), duration: dur, smooth: sv('mc-smooth'),
          camWeights: camWeights, reactAfter: sv('mc-reactafter'), reactLen: sv('mc-reactlen')
        }).map(s => Object.assign(s, { start: D.snap(s.start, fps), end: D.snap(s.end, fps) }))
          .filter(s => s.end > s.start);
        // cuts shorten shots: re-apply the minimum shot on the edited timeline
        plan.segments = D.enforceMinShotAfterCuts(plan.segments, plan.cutRemove, sv('mc-minshot'), Math.min(1, sv('mc-reactlen')));
        if (plan.cutRemove.length) {
          plan.segments = D.forceCutaways(plan.segments, plan.cutRemove, {
            maxShot: sv('mc-maxshot'), len: sv('mc-widelen'), wideCam: wide, camWeights,
            cams: Object.keys(camWeights).map(Number)
          }).map(s => Object.assign(s, { start: D.snap(s.start, fps), end: D.snap(s.end, fps) }));
        }
      }
    }
    // Zoom
    if (steps.zoom) {
      const keep = D.keepFromRemove(plan.cutRemove, dur);
      plan.zoom = D.zoomRangesPerShot(D.piecesForZoom(keep, plan.segments), {
        scale: sv('zm-scale'), every: sv('zm-every'), minLen: sv('zm-minlen')
      });
    }
    plan.stats = D.stats(plan.cutRemove, dur, plan.segments);
    return plan;
  }

  let replanTimer = null, replanBusy = false;
  function replan() {
    clearTimeout(replanTimer);
    replanTimer = setTimeout(async () => {
      if (!S.analysis || replanBusy || S.running) { drawPreview(); return; }
      replanBusy = true;
      try { S.plan = await makePlan(); } catch (e) { log('Preview: ' + e.message, 'log-amber'); }
      replanBusy = false;
      showPlan();
    }, 150);
  }
  function onSettingChanged(id) {
    if (id === 'mc-hp' || id === 'mc-lp') drawFreq();
    if (id === 'mc-thresh') updateMeters();
    if (id === 'set-ffmpeg') S.tools = null;
    if (id === 'set-python' || id === 'set-asr' || id === 'set-device') { S.python = null; S.asr = null; S.snd = null; }
    if (id === 'set-engine') updateEngineHint();
    if (id === 'fl-curse') updateCurseHint();
    if (id === 'set-rt-python' || id === 'set-rt-latentsync') { S.rt.found = null; rtStopWorker(); }
    if (id.indexOf('cp-fmt-') === 0 && !SUBS.EXPORT_FORMATS.some(x => $(x.field).checked)) {
      $(id).checked = true; S.cfg.fields[id] = true; saveCfg();     // an export needs a format
      log('Keep at least one export format ticked.', 'log-amber');
    }
    if (id.indexOf('fl-') === 0) renderFillers();
    replan();
  }

  function showPlan() {
    renderFillers();
    const p = S.plan;
    if (!p) { ['st-cuts', 'st-removed', 'st-length', 'st-shots'].forEach(id => $(id).textContent = '—'); drawPreview(); return; }
    $('st-cuts').textContent = p.stats.cuts;
    $('st-removed').textContent = D.fmtDur(p.stats.removed) + (p.stats.pct ? ' (' + Math.round(p.stats.pct) + '%)' : '');
    $('st-length').textContent = D.fmtDur(p.stats.newDuration);
    $('st-shots').textContent = p.segments.length ? p.segments.length : '—';
    $('pv-label').textContent = 'live · ' + (p.zoom.length ? p.zoom.length + ' zooms · ' : '') + (p.fillers.length ? p.fillers.length + ' fillers' : 'no fillers');
    drawPreview();
  }

  // ════════════════════════════════════════════════════════════════
  //  Drawing
  // ════════════════════════════════════════════════════════════════
  function fitCanvas(c) {
    const r = window.devicePixelRatio || 1, w = c.clientWidth || c.parentNode.clientWidth;
    const h = parseInt(c.getAttribute('height'), 10);
    if (c.width !== Math.round(w * r)) { c.width = Math.round(w * r); c.style.height = h + 'px'; }
    const ctx = c.getContext('2d');
    ctx.setTransform(c.width / w, 0, 0, c.width / w, 0, 0);
    return { ctx, W: w, H: h };
  }

  function drawFreq() {
    const c = $('freqCanvas');
    if (!c.clientWidth) return;
    const { ctx, W, H } = fitCanvas(c);
    const lmin = Math.log10(20), lmax = Math.log10(8000);
    const X = f => (Math.log10(f) - lmin) / (lmax - lmin) * W;
    ctx.clearRect(0, 0, W, H);
    ctx.strokeStyle = 'rgba(255,255,255,0.05)';
    [80, 300, 1000, 4000].forEach(f => { ctx.beginPath(); ctx.moveTo(X(f), 0); ctx.lineTo(X(f), H); ctx.stroke(); });
    const hp = X(sv('mc-hp')), lp = X(Math.min(7999, sv('mc-lp')));
    ctx.beginPath();
    ctx.moveTo(Math.max(0, hp - 16), H); ctx.quadraticCurveTo(hp, H, hp + 6, H * 0.2);
    ctx.lineTo(lp - 6, H * 0.2); ctx.quadraticCurveTo(lp, H * 0.2, Math.min(W, lp + 16), H);
    ctx.fillStyle = 'rgba(111,156,240,0.16)'; ctx.fill();
    ctx.strokeStyle = '#6f9cf0'; ctx.lineWidth = 1.5; ctx.stroke();
  }

  function drawPreview() {
    const c = $('pvCanvas');
    if (!c.clientWidth) return;
    const { ctx, W, H } = fitCanvas(c);
    ctx.clearRect(0, 0, W, H);
    const p = S.plan, A = S.analysis;
    if (!A || !p) {
      ctx.fillStyle = '#6a6a6a'; ctx.font = '11px "Segoe UI", system-ui, sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(S.info ? 'Press Analyze to preview the edit' : 'Open a sequence in Premiere', W / 2, H / 2 + 3);
      return;
    }
    const dur = p.duration, X = t => t / dur * W;
    const waveH = H - 16;
    // loudness
    const env = p.combined, per = env.length / W;
    ctx.fillStyle = 'rgba(200,200,200,0.4)';
    for (let x = 0; x < W; x++) {
      let m = -100;
      for (let h = Math.floor(x * per); h < Math.floor((x + 1) * per) && h < env.length; h++) if (env[h] > m) m = env[h];
      const v = Math.max(0, Math.min(1, (m + 70) / 64));
      const bh = Math.max(1, v * (waveH - 4));
      ctx.fillRect(x, (waveH - bh) / 2, 1, bh);
    }
    // threshold line
    if (S.cfg.steps.silence) {
      const tv = Math.max(0, Math.min(1, (sv('sr-thresh') + 70) / 64)) * (waveH - 4);
      ctx.strokeStyle = 'rgba(240,96,96,0.5)'; ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(0, (waveH - tv) / 2); ctx.lineTo(W, (waveH - tv) / 2); ctx.stroke();
      ctx.setLineDash([]);
    }
    // removals
    ctx.fillStyle = segVal('sr-action') === 'markers' ? 'rgba(240,192,64,0.25)' : 'rgba(240,96,96,0.35)';
    p.silence.forEach(r => ctx.fillRect(X(r.start), 0, Math.max(1, X(r.end) - X(r.start)), waveH));
    ctx.fillStyle = 'rgba(240,192,64,0.8)';
    p.fillers.forEach(r => ctx.fillRect(X(r.start), 0, Math.max(1.5, X(r.end) - X(r.start)), 4));
    // zoom marks
    ctx.fillStyle = 'rgba(192,124,240,0.9)';
    p.zoom.forEach(r => ctx.fillRect(X(r.start), waveH - 3, Math.max(1, X(r.end) - X(r.start)), 2));
    // camera strip
    const y = H - 12;
    if (p.segments.length) {
      p.segments.forEach(s => {
        ctx.fillStyle = CAM_COLORS[s.cam % CAM_COLORS.length];
        ctx.fillRect(X(s.start), y, Math.max(1, X(s.end) - X(s.start)), 10);
      });
    } else {
      ctx.fillStyle = '#2c2c2c'; ctx.fillRect(0, y, W, 10);
      ctx.fillStyle = '#6a6a6a'; ctx.font = '9px "Segoe UI", system-ui, sans-serif'; ctx.textAlign = 'left';
      ctx.fillText(S.cfg.steps.multicam ? 'no camera switches' : 'multicam off', 4, y + 8);
    }
  }
  window.addEventListener('resize', () => { drawFreq(); drawPreview(); });

  // ════════════════════════════════════════════════════════════════
  //  Transcription
  // ════════════════════════════════════════════════════════════════
  function transcriptKey() {
    if (!S.info) return null;
    const sel = (S.cfg.srTracks || []).join(',');
    const sig = sel + '#' + S.info.audio.map(t => t.muted ? 'm' : t.clips.map(c => [c.start, c.end, c.inPoint, c.path].join(',')).join(';')).join('|');
    let h = 0;
    for (let i = 0; i < sig.length; i++) h = (h * 31 + sig.charCodeAt(i)) | 0;
    return S.info.id.replace(/[^a-z0-9-]/gi, '') + '_' + (h >>> 0).toString(16);
  }
  function loadTranscriptCache() {
    if (!M) return null;
    const k = transcriptKey();
    if (!k) return null;
    const p = M.path.join(M.CACHE_DIR, 'tr_' + k + '.json');
    try {
      const j = JSON.parse(M.readText(p)); j.key = k;
      // older transcripts: layout still matches exactly, so link them now
      if (!j.ref) { try { rememberTranscript(j); } catch (e) {} }
      return j;
    } catch (e) {}
    // Edited since transcribing? Same sequence -> same transcript; fillers
    // are re-located through their source positions (see refreshLive).
    try {
      const k2 = localStorage.getItem(LS_KEY + '.trseq.' + S.info.id);
      if (k2) { const j = JSON.parse(M.readText(M.path.join(M.CACHE_DIR, 'tr_' + k2 + '.json'))); j.key = k2; j.live = true; return j; }
    } catch (e) {}
    // Any transcript of this same sequence (the fingerprint also covers
    // panel settings, which may have changed). Without source links, only
    // trust it if the sequence length still matches.
    try {
      const pre = 'tr_' + S.info.id.replace(/[^a-z0-9-]/gi, '') + '_';
      const fs = window.cep_node ? window.cep_node.require('fs') : null;
      const files = fs ? fs.readdirSync(M.CACHE_DIR).filter(f => f.indexOf(pre) === 0)
        .map(f => ({ f, t: fs.statSync(M.path.join(M.CACHE_DIR, f)).mtimeMs })).sort((a, b) => b.t - a.t) : [];
      for (const x of files) {
        const j = JSON.parse(M.readText(M.path.join(M.CACHE_DIR, x.f)));
        j.key = x.f.slice(3, -5);
        if (j.ref) { j.live = true; return j; }
        if (Math.abs((j.duration || 0) - S.info.end) < 1) { rememberTranscript(j); return j; }
      }
    } catch (e) { console.warn('[MultiCut] transcript lookup', e); }
    return null;
  }

  // Where each transcript moment lives in the SOURCE (nest or media under
  // the reference audio track), so fillers can be found again after edits.
  function buildRef() {
    if (!S.info) return null;
    const cand = (S.cfg.srTracks || S.info.audio.filter(t => !t.muted).map(t => t.index));
    const a = cand.find(i => S.info.audio[i] && S.info.audio[i].clips.length && S.info.audio[i].clips.every(c => c.nodeId));
    if (a == null) return null;
    return { track: a, clips: S.info.audio[a].clips.map(c => ({ s: c.start, e: c.end, i: c.inPoint, k: c.nodeId })) };
  }
  function rememberTranscript(res) {
    res.seqId = S.info.id;
    if (!res.ref) res.ref = buildRef();
    M.writeText(M.path.join(M.CACHE_DIR, 'tr_' + res.key + '.json'), JSON.stringify(res));
    try { localStorage.setItem(LS_KEY + '.trseq.' + S.info.id, res.key); } catch (e) {}
  }
  // the Captions status line shows the subtitles (Fillers has its own count)
  function updateTranscriptStatus() { updateSubtitleStatus(); }

  async function ensureTranscript(force) {
    if (!force && S.transcript && (S.transcript.key === transcriptKey() ||
        (S.transcript.ref && S.info && S.transcript.seqId === S.info.id))) return S.transcript;
    const A = S.analysis || await analyze();
    const asr = await speechEngine();
    const key = transcriptKey();
    const wav = M.path.join(M.ensureDir(M.CACHE_DIR), 'mix_' + key + '.wav');
    // A previous run may have finished writing words but never reported
    // back (e.g. the panel was reloaded) -- reuse it.
    const prevWords = wav.replace(/\.wav$/i, '') + '.words.json';
    if (!force && M.exists(prevWords)) {
      try {
        const res = JSON.parse(M.readText(prevWords));
        if (res.words && res.words.length) {
          res.key = key;
          rememberTranscript(res);
          S.transcript = res; S.flo = null;
          log('Reused finished transcript: ' + res.words.length + ' words.', 'log-green');
          updateTranscriptStatus();
          return res;
        }
      } catch (e) {}
    }
    status('Mixing timeline audio…', 'running');
    // Mix only the tracks chosen for analysis (skips camera scratch audio)
    const tracks = new Set(S.cfg.srTracks || Object.keys(A.trackEnv).map(Number));
    await M.mixTimelineWav(A.vclips.filter(v => tracks.has(v.track)), A.duration, wav, f => progress(f * 0.1));
    checkCancel();
    status('Transcribing (loading model)…', 'running');
    const t0 = Date.now();
    const res = await asr.transcribe(wav, {
      model: $('tr-model').value, language: $('tr-lang').value, device: $('set-device').value,
      onStatus: s => log('whisper: ' + s, 'log-blue')
    }, f => { progress(0.1 + f * 0.9); status('Transcribing… ' + Math.round(f * 100) + '%', 'running'); });
    checkCancel();
    res.key = key;
    rememberTranscript(res);
    S.transcript = res; S.flo = null;
    log('Transcribed ' + res.words.length + ' words in ' + ((Date.now() - t0) / 1000).toFixed(0) + 's (' + res.language + ').', 'log-green');
    updateTranscriptStatus();
    return res;
  }

  // ── subtitles: every chosen track (one person's mic) transcribed on its
  // own with the subtitle model, so each line knows who said it ──
  // How fast this PC is, learned from real runs (seconds per minute of audio)
  // speed is learned per engine: the CPU engine is ~10x slower than a GPU
  const asrTag = () => S.asr ? '@' + S.asr.kind + (S.asr.gpu === false ? '-cpu' : '') : '';
  function learnRate(kind, model, secPerMin) {
    if (!(secPerMin > 0) || !isFinite(secPerMin)) return;
    const p = S.cfg.perf || (S.cfg.perf = {});
    const k = model ? kind + ':' + model + (kind === 'whisper' ? asrTag() : '') : kind;
    p[k] = p[k] ? p[k] * 0.5 + secPerMin * 0.5 : secPerMin;
    saveCfg();
  }
  function rate(kind, model) {
    const p = S.cfg.perf || {}, k = model ? kind + ':' + model + (kind === 'whisper' ? asrTag() : '') : kind;
    if (p[k]) return p[k];
    if (kind === 'whisper' && S.asr && S.asr.gpu === false) return model === 'turbo' ? 15 : 40;   // whisper.cpp on a desktop CPU
    if (kind === 'whisper') return model === 'turbo' ? 0.5 : 1.0;   // RTX-class GPU, batched
    return 1.8;                                                     // decode, per source file
  }
  // seconds for subtitles of `tracks` (null = cached ones skipped by caller)
  function estimateSubtitles(nTracks, durSec, needDecode) {
    const model = $('cp-model').value || 'large-v3', mins = durSec / 60;
    return (nTracks ? 8 : 0) + nTracks * mins * rate('whisper', model) + nTracks * 2 +
           (needDecode ? Math.ceil(nTracks / 3) * mins * rate('decode') : 0);
  }
  const fmtLeft = s => s < 60 ? 'under a minute' : 'about ' + Math.round(s / 60) + ' min';
  function speakerName(a) {
    const m = S.cfg.mics && S.cfg.mics[a];
    return (m && m.name && m.name.trim()) || 'A' + (+a + 1);
  }
  function subtitleTracks() {
    const auds = S.info ? tracksWithClips('audio') : [];
    if (S.cfg.cpTracks) return S.cfg.cpTracks.filter(a => auds.some(t => t.index === a)).sort((x, y) => x - y);
    const mics = activeMics();
    return (mics.length ? mics : auds.filter(t => !t.muted).map(t => t.index)).sort((x, y) => x - y);
  }
  // Speech engine (js/asr.js): faster-whisper if installed, else the bundled
  // whisper.cpp (GPU build if downloaded), or MultiCut Cloud. Re-chosen
  // when the engine / Python / device settings or the sign-in change.
  function asrPrefs() {
    return { M, extDir: H.extensionPath() || '.', engine: $('set-asr').value || 'auto',
      cloudConsent: () => $('set-asr').value === 'cloud',
             python: $('set-python').value.trim() || null, device: $('set-device').value,
             cloud: window.MCCloud, tools: ensureTools() };
  }
  async function speechEngine() {
    if (S.asr && !S.asr.fallback) return S.asr;      // a fallback is re-chosen every run
    status('Choosing the speech engine\u2026', 'running');
    const t0 = Date.now();
    S.asr = await ASR.pick(asrPrefs());
    const took = (Date.now() - t0) / 1000;
    if (S.asr.python && !$('set-python').value) $('set-python').placeholder = S.asr.python;
    log('Speech engine: ' + S.asr.name + (took >= 5 ? ' (took ' + Math.round(took) + ' s to find)' : '') + '.', 'log-blue');
    if (S.asr.fallback)
      log('Using ' + S.asr.name + ' instead of faster-whisper: ' + S.asr.fallback + '. To always use faster-whisper, set Settings \u2192 Transcription engine to Python.', 'log-amber');
    if (S.asr.kind === 'cpp' && !S.asr.gpu && ASR.nvidia() && !ASR.gpuEngineInstalled())
      log('Tip: this PC has an NVIDIA GPU \u2014 Settings \u2192 Transcription \u2192 Install GPU engine makes transcription about 10\u00d7 faster.', 'log-blue');
    return S.asr;
  }
  async function soundEngine() {
    if (S.snd) return S.snd;
    S.snd = await ASR.pickSounds(asrPrefs());
    return S.snd;
  }
  // A track's clip layout as a short hash: cached words / audio are only
  // reused while it is unchanged (a ripple cut or slip makes them stale)
  function trackLayout(info, t) {
    const tr = info && info.audio.find(x => x.index === +t);
    if (!tr) return '';
    const txt = JSON.stringify([tr.muted, tr.clips.map(c => [c.start, c.end, c.inPoint, c.path, c.disabled, c.speed, (c.inner || []).map(v => [v.start, v.end, v.inPoint, v.path])])]);
    let h = 0; for (let i = 0; i < txt.length; i++) h = (h * 31 + txt.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }
  function subtitleSig() {
    const tracks = subtitleTracks();
    const model = $('cp-model').value || 'large-v3';
    const vocab = $('cp-vocab').value.split(',').map(x => x.trim()).filter(Boolean).join(', ');
    return S.info ? S.info.id + '|' + model + '|' + $('tr-lang').value + '|' + tracks.join(',') + '|' + vocab + '|' + tracks.map(t => trackLayout(S.info, t)).join('.') : '';
  }
  async function ensureSubtitles(force) {
    const tracks = subtitleTracks();
    if (!tracks.length) throw new Error('Pick at least one audio track for the subtitles (Captions tab).');
    const model = $('cp-model').value || 'large-v3';
    const vocab = $('cp-vocab').value.split(',').map(x => x.trim()).filter(Boolean).join(', ');
    const sig = subtitleSig();
    if (!force && S.subtitles && S.subtitles.sig === sig) return S.subtitles;
    // audio: a full analysis of this sequence if there is one, else just these tracks
    const covers = A => A && S.info && A.seqId === S.info.id && Math.abs(A.duration - S.info.end) < 0.01 && tracks.every(t => A.trackEnv[t] || !tracksWithClips('audio').some(x => x.index === t)) &&
      (!A.layout || tracks.every(t => A.layout[t] === undefined || A.layout[t] === trackLayout(S.info, t)));
    const needDecode = !covers(S.analysis) && !covers(S.subAnalysis);
    const asr = await speechEngine();
    log('Subtitles: ' + tracks.length + ' track(s) \u00d7 ' + D.fmtDur(S.info.end) + ' with ' + (model === 'turbo' ? 'Fast' : 'Best') + ' quality \u2014 ' + fmtLeft(estimateSubtitles(tracks.length, S.info.end, needDecode)) + ' (less for tracks already transcribed).', 'log-blue');
    const A = covers(S.analysis) ? S.analysis : covers(S.subAnalysis) ? S.subAnalysis : await analyze(tracks);
    const per = {}, jobs = [];
    for (const t of tracks) {
      const clips = A.vclips.filter(v => v.track === t);
      if (!clips.length) continue;
      const csig = clips.map(c => [c.start, c.end, c.inPoint, c.path].join(',')).join(';') + '|' + model + '|' + $('tr-lang').value + '|' + vocab;
      let h = 0; for (let i = 0; i < csig.length; i++) h = (h * 31 + csig.charCodeAt(i)) | 0;
      const base = M.path.join(M.ensureDir(M.CACHE_DIR), 'sub_' + S.info.id.replace(/[^a-z0-9-]/gi, '') + '_a' + t + '_' + (h >>> 0).toString(16));
      if (!force && M.exists(base + '.words.json')) {
        try { per[t] = JSON.parse(M.readText(base + '.words.json')).words || []; log('Subtitles: reused the ' + speakerName(t) + ' transcript.', 'log-blue'); continue; } catch (e) {}
      }
      jobs.push({ t, clips, input: base + '.wav', output: base + '.words.json' });
    }
    if (jobs.length) {
      for (let k = 0; k < jobs.length; k++) {
        status('Subtitles: preparing ' + speakerName(jobs[k].t) + '\u2026', 'running');
        await M.mixTimelineWav(jobs[k].clips, A.duration, jobs[k].input, f => progress((k + f) / jobs.length * 0.05));
        checkCancel();
      }
      const mins = A.duration / 60, t0 = Date.now();
      let jobStart = Date.now(), cur = 0;
      const left = (k, f) => (jobs.length - k - f) * mins * rate('whisper', model);
      await asr.transcribeMany(jobs.map(j => ({ input: j.input, output: j.output })), {
        model, language: $('tr-lang').value, device: $('set-device').value, verbatim: false, hotwords: vocab,
        onStatus: s => { if (!/^(transcribing|batched)/.test(s)) log('whisper: ' + s, 'log-blue'); },
        onJob: k => { cur = k; jobStart = Date.now(); },
        onJobDone: (k, n) => {
          const dt = (Date.now() - jobStart) / 1000;
          learnRate('whisper', model, dt / Math.max(0.1, mins));
          log('Subtitles: ' + speakerName(jobs[k].t) + ' \u2014 ' + n + ' words in ' + dt.toFixed(0) + 's.', 'log-green');
        }
      }, (k, f) => {
        progress(0.05 + (k + f) / jobs.length * 0.95);
        status('Subtitles: transcribing ' + speakerName(jobs[k].t) + ' (' + (k + 1) + '/' + jobs.length + ') \u2014 ' + fmtLeft(left(k, f)) + ' left', 'running');
      });
      checkCancel();
      jobs.forEach(j => {
        try { per[j.t] = JSON.parse(M.readText(j.output)).words || []; } catch (e) { per[j.t] = []; }
        try { M.fs.unlinkSync(j.input); } catch (e) {}
      });
      log('Subtitles: transcribed ' + jobs.length + ' track(s) in ' + D.fmtDur((Date.now() - t0) / 1000) + '.', 'log-green');
    }
    const env = {}; Object.keys(per).forEach(t => { env[t] = A.trackEnv[t]; });
    const prep = SUBS.prepareWords(per, env, HOP, { bleedDb: sv('cp-bleed') });
    const words = prep.words;
    if (Object.keys(per).length > 1) log('Subtitles: ' + words.length + ' words kept (each person\u2019s words from their own mic); ' +
      prep.dropped.length + ' removed (listed in the QA report), ' + words.filter(w => w.unsure).length + ' with an uncertain speaker.', 'log-blue');
    const names = {}; Object.keys(per).forEach(t => { names[t] = speakerName(t); });
    S.subtitles = { sig, seqId: S.info.id, words, names, dropped: prep.dropped, fixed: prep.fixed };
    updateSubtitleStatus();
    return S.subtitles;
  }
  function updateSubtitleStatus() {
    const el = $('tr-status'); if (!el) return;
    const st = S.subtitles;
    if (!st || !S.info || st.seqId !== S.info.id) {
      const n = subtitleTracks().length;
      el.textContent = S.info && n ? 'No subtitles yet. ' + n + ' track(s) \u00d7 ' + D.fmtDur(S.info.end) + ': ' + fmtLeft(estimateSubtitles(n, S.info.end, !S.analysis)) + ' (instant if already transcribed).'
        : 'No subtitles yet \u2014 Transcribe, or Make captions does it.';
      return;
    }
    const by = {}; st.words.forEach(w => { by[w.spk] = (by[w.spk] || 0) + 1; });
    el.textContent = 'Subtitles ready: ' + Object.keys(by).map(k => st.names[k] + ' ' + by[k] + ' words').join(', ') + '.';
  }
  function captionCues(words, remap, onlySpk) {
    const st = S.subtitles;
    const lines = parseInt(segVal('cp-lines'), 10) || 1, maxChars = sv('cp-chars');
    const opts = {
      maxChars, lines, maxTotal: Math.min(72, maxChars * lines), maxDur: sv('cp-dur'),
      cpsTarget: sv('cp-cps'), cpsMax: Math.max(25, sv('cp-cps') + 5), minDur: Math.max(0.5, sv('cp-mindur')),
      minGap: 2 / ((S.info && S.info.fps) || 25)
    };
    const style = onlySpk != null ? 'none' : $('cp-style').value, names = st ? st.names : {};
    let ws = st && st.words.length ? st.words : (words || []).map(w => Object.assign({ spk: 'all' }, w));
    if (onlySpk != null) ws = ws.filter(w => String(w.spk) === String(onlySpk));
    const rp = subtitleReplacements(), up = $('cp-upper').checked, strip = $('cp-strip').checked;
    ws = D.remapWords(ws, remap).map(w => {
      let t = String(w.w);
      for (const [x, y] of rp) t = t.replace(new RegExp('^' + x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?=[,.!?;:]?$)', 'i'), y);
      if (strip) t = t.replace(/[.,!?;:"]/g, '');
      if (up) t = t.toUpperCase();
      return Object.assign({}, w, { w: t });
    }).filter(w => w.w);
    const colors = style === 'colors' && st ? speakerColors() : null;
    return SUBS.buildCues(ws, opts).map(c => Object.assign(c, { text: SUBS.cueText(c, style, names, colors), lines: SUBS.cueLines(c, style, names) }));
  }
  // Merged: one set of cues for everyone. Separate: one set per speaker
  // (its own caption track / file). -> [{ spk, label, cues }]
  function captionSets(remap) {
    const st = S.subtitles;
    if ($('cp-layout').value !== 'separate' || !st) return [{ spk: null, label: null, cues: captionCues(null, remap) }];
    const sets = Object.keys(st.names).map(k => ({ spk: k, label: st.names[k], cues: captionCues(null, remap, k) })).filter(x => x.cues.length);
    // names that only differ in characters a file name can't hold ("Host: A",
    // "Host/ A") would write the same file: add the track number to those
    const safe = l => String(l).replace(/[\\/:*?"<>|]/g, '_').toLowerCase();
    sets.forEach(x => { if (sets.some(y => y !== x && safe(y.label) === safe(x.label))) x.label += ' (A' + (+x.spk + 1) + ')'; });
    return sets;
  }
  // the ticked export formats ([{ id, ext, colors }]; SRT when none is ticked)
  function exportFormats() {
    const f = {}; SUBS.EXPORT_FORMATS.forEach(x => { f[x.field] = $(x.field).checked; });
    return SUBS.exportFormats(f);
  }
  // Write the subtitle file(s) in every ticked format, side by side under
  // the same name (+ a TXT transcript)
  function saveSubtitleFiles(dir, remap, base) {
    requireLicense();
    const fmts = exportFormats(), cols = speakerColors();
    const lang = $('tr-lang').value === 'auto' ? 'en' : $('tr-lang').value;
    const qaParts = [];
    const written = captionSets(remap).map(set => {
      const one = set.spk != null ? { [set.spk]: cols[set.spk] } : cols;
      const render = id => id === 'ytt' ? D.toYTT(set.cues, one) : id === 'smi' ? D.toSAMI(set.cues, one, { title: base, lang }) : D.toSRT(set.cues);
      const out = SUBS.exportFiles(base, set.label, fmts).map(x => ({ id: x.id, file: M.path.join(dir, x.name), body: render(x.id) }));
      const file = out[0].file, ytt = out.find(x => x.id === 'ytt');
      if ($('cp-qa').checked) {
        // the previous SRT of this name (if any) is the baseline: regressions show as regressions
        // (read here, before this export overwrites it)
        let baseline = null;
        const prevSrt = file.replace(/\.(ytt|smi)$/i, '.srt');
        try { if (M.exists(prevSrt)) baseline = QA.check(QA.parseSRT(M.readText(prevSrt))); } catch (e) {}
        const lim = { maxChars: sv('cp-chars'), maxLines: parseInt(segVal('cp-lines'), 10) || 1, maxTotal: Math.min(72, sv('cp-chars') * 2), minDur: sv('cp-mindur'), cpsTarget: sv('cp-cps') };
        const r = QA.check(set.cues, lim);
        let txt = QA.report(r, baseline, M.path.basename(file));
        if (ytt) { const y = QA.checkYTT(ytt.body, set.cues, one); txt += '\nYOUTUBE RENDER CHECK: ' + (y.ok ? 'PASS' : 'FAIL') + (y.problems.length ? '\n  ' + y.problems.slice(0, 30).join('\n  ') : '') + '\n'; }
        qaParts.push({ txt, r });
      }
      return out.map(x => M.writeText(x.file, x.body));
    });
    const files = [].concat(...written);
    files.push(M.writeText(M.path.join(dir, base + '.txt'), subtitleText(remap)));
    if (qaParts.length) {
      const st = S.subtitles || {}, nm = st.names || {};
      const extra = '\nWORDS REMOVED (not supported by the audio, or only another mic\u2019s faint copy):\n' +
        ((st.dropped || []).map(d => '  ' + D.fmtDur(d.s) + '  ' + (nm[d.spk] || d.spk) + ': "' + d.w + '"  -- ' + d.why).join('\n') || '  none') +
        '\n\nTEXT CORRECTIONS:\n' + ((st.fixed || []).map(f => '  ' + D.fmtDur(f.s) + '  "' + f.from + '" -> "' + f.to + '"').join('\n') || '  none') +
        '\n\nFLAGGED FOR REVIEW (speaker? = the audio couldn\u2019t tell who said it; too-short/fast = no room to make it readable; late = shown after the words):\n' +
        [].concat(...captionSets(remap).map(set => set.cues.map((c, i) => c.flags && c.flags.length ? '  #' + (i + 1) + ' ' + D.fmtDur(c.start) + ' [' + c.flags.join(', ') + '] ' + JSON.stringify(c.text.replace(/<[^>]+>/g, '')) : null))).filter(Boolean).join('\n') + '\n';
      files.push(M.writeText(M.path.join(dir, base + ' QA.txt'), qaParts.map(q => q.txt).join('\n') + extra));
      const r0 = qaParts[0].r;
      log('QA: structure ' + (r0.structuralOk ? 'OK' : 'PROBLEMS') + '; readability: ' + r0.readability.under400ms + ' under 0.4 s, ' +
          r0.readability.cpsOverMax + ' too fast with room to fix, ' + r0.speakers.uncertain + ' uncertain speakers (see the QA file).', r0.structuralOk && r0.readabilityOk ? 'log-green' : 'log-amber');
    }
    const legend = fmts.some(x => x.colors) && S.subtitles ? ' Colours: ' + Object.keys(cols).map(k => S.subtitles.names[k] + ' ' + cols[k]).join(', ') + '.' : '';
    log('Saved ' + files.join(', ') + '.' + legend, 'log-green');
    return files;
  }
  // Caption track(s) on the ACTIVE sequence (+ the file next to the project)
  async function addCaptions(baseName, remap) {
    requireLicense();
    status('Creating captions\u2026', 'running');
    const safe = baseName.replace(/[\\/:*?"<>|]/g, '_');
    const dir = M.ensureDir(M.path.join(M.CACHE_DIR, 'captions', Date.now() + ''));
    let tracks = 0, total = 0;
    for (const set of captionSets(remap)) {
      const name = safe + (set.label ? ' - ' + set.label.replace(/[\\/:*?"<>|]/g, '_') : '') + '.srt';
      const p = M.writeText(M.path.join(dir, name), D.toSRT(set.cues));
      total += set.cues.length;
      try { const r = await H.call('captions', { path: p, name }); if (r.track) tracks++; }
      catch (e) { log('Captions saved to ' + p + ' but could not be attached: ' + e.message, 'log-amber'); }
    }
    log('Captions: ' + total + ' cue(s) ' + (tracks ? 'on ' + tracks + ' caption track(s).' : 'imported to the "MultiCut Captions" bin \u2014 drag onto the timeline.'), 'log-green');
    if ($('cp-autosave').checked) {
      try {
        const proj = await H.evalRaw('app.project.path');
        if (proj) saveSubtitleFiles(M.path.dirname(proj), remap, safe);
      } catch (e) { log('Could not save the subtitle file next to the project: ' + e.message, 'log-amber'); }
    }
  }
  // Captions only: no cut, so no copy -- the track goes on the open sequence
  async function captionsOnly(info) {
    await ensureSubtitles();
    await addCaptions(info.name, null);
    const summary = 'Done in ' + D.fmtDur((Date.now() - S.t0) / 1000) + '. Captions added to "' + info.name + '".';
    progress(1); log(summary, 'log-green'); status(summary, '');
  }
  // one colour per speaker (first speaker white), same in every format
  // A person keeps their colour in every project (remembered by name);
  // new people get the next free colour of the palette.
  const SPK_PALETTE = ['#FFFFFF', '#FFE066', '#7FDBFF', '#9BE58A', '#FF9F80', '#D7A6FF', '#FF80B5', '#B0B0B0'];
  function colorFor(name, i) {
    const map = S.cfg.spkColors || {}, key = String(name).trim().toLowerCase();
    if (map[key]) return map[key];
    const used = new Set(Object.values(map).map(c => c.toLowerCase()));
    return SPK_PALETTE.find(c => !used.has(c.toLowerCase())) || SPK_PALETTE[i % SPK_PALETTE.length];
  }
  function speakerColors() {
    const out = {};
    const names = (S.subtitles && S.subtitles.names) || {};
    Object.keys(names).forEach((k, i) => { out[k] = colorFor(names[k], i); });
    return out;
  }
  // ── colours: HEX / RGB / HSL ──
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  function hexToRgb(h) {
    const m = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(String(h).trim()); if (!m) return null;
    let x = m[1]; if (x.length === 3) x = x.split('').map(c => c + c).join('');
    return [0, 2, 4].map(i => parseInt(x.substr(i, 2), 16));
  }
  const rgbToHex = c => '#' + c.map(v => Math.round(clamp(v, 0, 255)).toString(16).padStart(2, '0')).join('').toUpperCase();
  function rgbToHsl([r, g, b]) {
    r /= 255; g /= 255; b /= 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
    let h = 0, s = 0;
    if (mx !== mn) {
      const d = mx - mn;
      s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
      h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
      h *= 60;
    }
    return [Math.round(h), Math.round(s * 100), Math.round(l * 100)];
  }
  function hslToRgb([h, s, l]) {
    s /= 100; l /= 100;
    const k = n => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
    const f = n => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
    return [f(0) * 255, f(8) * 255, f(4) * 255].map(Math.round);
  }
  const parseRgb = t => { const m = /(\d{1,3})\D+(\d{1,3})\D+(\d{1,3})/.exec(t); return m && [m[1], m[2], m[3]].every(v => +v <= 255) ? [+m[1], +m[2], +m[3]] : null; };
  const parseHsl = t => { const m = /(\d{1,3}(?:\.\d+)?)\D+(\d{1,3}(?:\.\d+)?)%?\D+(\d{1,3}(?:\.\d+)?)%?/.exec(t); return m && +m[1] <= 360 && +m[2] <= 100 && +m[3] <= 100 ? [+m[1], +m[2], +m[3]] : null; };
  const SUB_PRESETS = ['#FFFFFF', '#FFD54F', '#61E8FF', '#FF8B86', '#C9AAFF', '#A7EE79', '#FFB74D', '#F48FB1', '#80CBC4', '#B0BEC5', '#FFF59D', '#90CAF9'];

  // Speaker chips; clicking one opens a colour editor INSIDE the panel (the
  // browser's colour popup closes by itself in Premiere panels).
  let ceOpen = null;
  function buildColorPickers() {
    const box = $('cp-colors'); if (!box) return;
    box.innerHTML = '';
    const tracks = subtitleTracks();
    tracks.forEach((t, i) => {
      const name = speakerName(t), chip = document.createElement('button');
      chip.type = 'button'; chip.className = 'color-chip' + (ceOpen === name ? ' open' : '');
      chip.title = 'Change ' + name + '\u2019s subtitle colour (kept for every project)';
      chip.innerHTML = '<i></i><span></span>';
      chip.querySelector('i').style.background = colorFor(name, i);
      chip.querySelector('span').textContent = name;
      chip.addEventListener('click', () => { ceOpen = ceOpen === name ? null : name; buildColorPickers(); });
      box.appendChild(chip);
    });
    const ed = $('cp-color-editor');
    if (!ed) return;
    const i = tracks.findIndex(t => speakerName(t) === ceOpen);
    if (i < 0) { ed.innerHTML = ''; ed.style.display = 'none'; ceOpen = null; return; }
    ed.style.display = '';
    colorEditor(ed, ceOpen, colorFor(ceOpen, i));
  }
  function colorEditor(ed, name, start) {
    ed.innerHTML =
      '<div class="ce-preview"><span class="ce-name"></span><span class="ce-sample">This is how the subtitle looks.</span></div>' +
      '<div class="ce-slider"><span>H</span><input type="range" min="0" max="360" class="ce-h"><b class="ce-hv"></b></div>' +
      '<div class="ce-slider"><span>S</span><input type="range" min="0" max="100" class="ce-s"><b class="ce-sv"></b></div>' +
      '<div class="ce-slider"><span>L</span><input type="range" min="0" max="100" class="ce-l"><b class="ce-lv"></b></div>' +
      '<div class="ce-fields">' +
      '<label><span>HEX</span><input type="text" class="ce-hex" spellcheck="false"></label>' +
      '<label><span>RGB</span><input type="text" class="ce-rgb" spellcheck="false"></label>' +
      '<label><span>HSL</span><input type="text" class="ce-hsl" spellcheck="false"></label></div>' +
      '<div class="ce-presets"></div>' +
      '<div class="ce-foot"><button type="button" class="btn btn-ghost btn-xs ce-done">Done</button></div>';
    const q = c => ed.querySelector(c);
    let rgb = hexToRgb(start) || [255, 255, 255];
    const show = from => {
      const hex = rgbToHex(rgb), hsl = rgbToHsl(rgb);
      q('.ce-name').textContent = name + ':';
      q('.ce-preview').style.color = hex;
      if (from !== 'hex') q('.ce-hex').value = hex;
      if (from !== 'rgb') q('.ce-rgb').value = rgb.join(', ');
      if (from !== 'hsl') q('.ce-hsl').value = hsl[0] + ', ' + hsl[1] + '%, ' + hsl[2] + '%';
      if (from !== 'slider') { q('.ce-h').value = hsl[0]; q('.ce-s').value = hsl[1]; q('.ce-l').value = hsl[2]; }
      const h = +q('.ce-h').value, s = +q('.ce-s').value, l = +q('.ce-l').value;
      q('.ce-hv').textContent = h + '\u00b0'; q('.ce-sv').textContent = s + '%'; q('.ce-lv').textContent = l + '%';
      q('.ce-s').style.background = 'linear-gradient(to right, hsl(' + h + ',0%,' + l + '%), hsl(' + h + ',100%,' + l + '%))';
      q('.ce-l').style.background = 'linear-gradient(to right, #000, hsl(' + h + ',' + s + '%,50%), #fff)';
      ['.ce-hex', '.ce-rgb', '.ce-hsl'].forEach(c => q(c).classList.remove('bad'));
      (S.cfg.spkColors = S.cfg.spkColors || {})[name.trim().toLowerCase()] = hex;
      saveCfg();
      const chip = Array.from(document.querySelectorAll('#cp-colors .color-chip')).find(c => c.querySelector('span').textContent === name);
      if (chip) chip.querySelector('i').style.background = hex;
    };
    // typing: update everything else as soon as what's typed is a valid colour
    const field = (cls, parse, tag) => q(cls).addEventListener('input', () => {
      const v = parse(q(cls).value);
      if (v) { rgb = v; show(tag); } else q(cls).classList.add('bad');
    });
    field('.ce-hex', hexToRgb, 'hex');
    field('.ce-rgb', parseRgb, 'rgb');
    field('.ce-hsl', t => { const h = parseHsl(t); return h && hslToRgb(h); }, 'hsl');
    ['.ce-h', '.ce-s', '.ce-l'].forEach(c => q(c).addEventListener('input', () => {
      rgb = hslToRgb([+q('.ce-h').value, +q('.ce-s').value, +q('.ce-l').value]); show('slider');
    }));
    // leaving a box tidies its format -- unless the editor was closed (or
    // another colour applied) meanwhile, then it must not save anything
    ['.ce-hex', '.ce-rgb', '.ce-hsl'].forEach(c => q(c).addEventListener('blur', () => { if (ed.isConnected && ceOpen === name && ed.contains(q(c))) show(); }));
    SUB_PRESETS.forEach(p => {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'ce-swatch'; b.style.background = p; b.title = p;
      b.addEventListener('click', () => { rgb = hexToRgb(p); show(); });
      q('.ce-presets').appendChild(b);
    });
    q('.ce-done').addEventListener('click', () => { ceOpen = null; buildColorPickers(); });
    show();
  }
  // ── auto colours ──
  // People who are on screen together (one camera shows them) or who talk
  // over each other get the colours that look most different; colour
  // difference is measured in CIELAB (how different they LOOK, not hue
  // numbers). Everyone else still gets distinct colours.
  function rgbToLab(rgb) {
    const lin = rgb.map(v => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
    const X = (lin[0] * 0.4124 + lin[1] * 0.3576 + lin[2] * 0.1805) / 0.95047;
    const Y = lin[0] * 0.2126 + lin[1] * 0.7152 + lin[2] * 0.0722;
    const Z = (lin[0] * 0.0193 + lin[1] * 0.1192 + lin[2] * 0.9505) / 1.08883;
    const f = t => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
    return [116 * f(Y) - 16, 500 * (f(X) - f(Y)), 200 * (f(Y) - f(Z))];
  }
  const labDist = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
  // -> { colors: { track: hex }, why: [text] }
  function pickSpeakerColors(tracks, cams, words, palette) {
    const n = tracks.length, w = Array.from({ length: n }, () => new Array(n).fill(1)), why = [];
    // on screen together: a camera that shows several of them
    Object.values(cams || {}).forEach(c => {
      const idx = (c.speakers || []).map(t => tracks.indexOf(t)).filter(i => i >= 0);
      if (idx.length > 1) why.push(idx.map(i => speakerName(tracks[i])).join(', ') + ' share a camera');
      for (let x = 0; x < idx.length; x++) for (let y = x + 1; y < idx.length; y++) { w[idx[x]][idx[y]] += 6; w[idx[y]][idx[x]] += 6; }
    });
    // talking over each other: words of two people within 0.3 s
    if (words && words.length) {
      const cnt = Array.from({ length: n }, () => new Array(n).fill(0));
      const ws = words.slice().sort((p, q) => p.s - q.s);
      for (let i = 0; i < ws.length; i++) {
        const a0 = tracks.indexOf(+ws[i].spk); if (a0 < 0) continue;
        for (let j = i + 1; j < ws.length && ws[j].s < ws[i].e + 0.3; j++) {
          const b0 = tracks.indexOf(+ws[j].spk);
          if (b0 >= 0 && b0 !== a0) { cnt[a0][b0]++; cnt[b0][a0]++; }
        }
      }
      const mx = Math.max(1, ...cnt.map(r => Math.max(...r)));
      for (let x = 0; x < n; x++) for (let y = 0; y < n; y++) if (x !== y) w[x][y] += 4 * cnt[x][y] / mx;
      let best = [0, 1, 0];
      for (let x = 0; x < n; x++) for (let y = x + 1; y < n; y++) if (cnt[x][y] > best[2]) best = [x, y, cnt[x][y]];
      if (best[2]) why.push(speakerName(tracks[best[0]]) + ' and ' + speakerName(tracks[best[1]]) + ' talk over each other most');
    }
    const pal = palette.map(h => ({ h, lab: rgbToLab(hexToRgb(h)) }));
    const score = as => {
      let s = 0;
      for (let x = 0; x < n; x++) for (let y = x + 1; y < n; y++) s += w[x][y] * (1 - Math.exp(-labDist(pal[as[x]].lab, pal[as[y]].lab) / 35));
      return s;
    };
    let bestAs = null, bestS = -1;
    const P = pal.length;
    let perms = 1; for (let k = 0; k < n; k++) perms *= P - k;
    if (perms <= 300000) {
      const as = [], used = new Array(P).fill(false);
      const rec = k => {
        if (k === n) { const sc = score(as); if (sc > bestS) { bestS = sc; bestAs = as.slice(); } return; }
        for (let c = 0; c < P; c++) if (!used[c]) { used[c] = true; as[k] = c; rec(k + 1); used[c] = false; }
      };
      rec(0);
    } else {
      // many speakers: greedy, then improve by swaps / replacements
      bestAs = []; const used = new Set();
      for (let k = 0; k < n; k++) {
        let bc = -1, bs = -1;
        for (let c = 0; c < P; c++) if (!used.has(c)) { const sc = score(bestAs.concat([c]).concat(new Array(n - k - 1).fill(c))); if (sc > bs) { bs = sc; bc = c; } }
        bestAs.push(bc); used.add(bc);
      }
      bestS = score(bestAs);
      for (let improved = true; improved;) {
        improved = false;
        for (let k = 0; k < n; k++) for (let c = 0; c < P; c++) {
          const j = bestAs.indexOf(c), t = bestAs.slice();
          if (j >= 0) { t[j] = t[k]; } t[k] = c;
          const sc = score(t); if (sc > bestS + 1e-9) { bestS = sc; bestAs = t; improved = true; }
        }
      }
    }
    const colors = {}; tracks.forEach((t, i) => { colors[t] = pal[bestAs[i]].h; });
    return { colors, why };
  }
  function autoColors() {
    const tracks = subtitleTracks();
    if (tracks.length < 2) { log('Auto colours: pick at least two speaker tracks first.', 'log-amber'); return; }
    const st = S.subtitles && S.info && S.subtitles.seqId === S.info.id ? S.subtitles.words : null;
    const r = pickSpeakerColors(tracks, S.cfg.cams, st, SUB_PRESETS);
    S.cfg.spkColors = S.cfg.spkColors || {};
    tracks.forEach(t => { S.cfg.spkColors[speakerName(t).trim().toLowerCase()] = r.colors[t]; });
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    ceOpen = null;
    tracks.forEach(t => { S.cfg.spkColors[speakerName(t).trim().toLowerCase()] = r.colors[t]; });
    saveCfg(); buildColorPickers();
    log('Auto colours: ' + tracks.map(t => speakerName(t) + ' ' + r.colors[t]).join(', ') + '. Most different colours for: ' +
        (r.why.join('; ') || 'everyone equally') + (st ? '' : ' (transcribe first to also use who talks over whom)') + '.', 'log-green');
  }

  // "wrong=right" pairs, one per line or comma separated
  function subtitleReplacements() {
    return $('cp-replace').value.split(/[\n,]/).map(x => x.split('=')).filter(p => p.length === 2 && p[0].trim())
      .map(p => [p[0].trim(), p[1].trim()]);
  }
  // transcript text with speaker turns ("NAME: ...")
  function subtitleText(remap) {
    const st = S.subtitles; if (!st) return '';
    const rp = subtitleReplacements();
    const ws = D.remapWords(st.words, remap).sort((x, y) => x.s - y.s);
    const out = []; let cur = null;
    ws.forEach(w => {
      let t = String(w.w).trim();
      for (const [x, y] of rp) t = t.replace(new RegExp('^' + x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?=[,.!?;:]?$)', 'i'), y);
      if (!cur || cur.spk !== w.spk) { cur = { spk: w.spk, t: [] }; out.push(cur); }
      cur.t.push(t);
    });
    const multi = Object.keys(st.names).length > 1;
    return out.map(p => (multi ? st.names[p.spk] + ': ' : '') + p.t.join(' ').replace(/\s+([,.!?])/g, '$1')).join('\n\n') + '\n';
  }

  // ════════════════════════════════════════════════════════════════
  //  Run (edit a copy of the sequence)
  // ════════════════════════════════════════════════════════════════
  function chunk(arr, n) { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out; }

  // ── memory brake: edits that slice nested AUDIO make Premiere run the
  // whole nest's mix per slice and can eat all RAM. Check between steps.
  function premiereMemGB() {
    try {
      const cp = (window.cep_node ? window.cep_node.require : require)('child_process');
      return parseFloat(cp.execSync('powershell -NoProfile -Command "[math]::Round((Get-Process \'Adobe Premiere Pro\' | Select-Object -First 1).PrivateMemorySize64/1GB,2)"',
        { encoding: 'utf8', windowsHide: true, timeout: 8000 }));
    } catch (e) { return NaN; }
  }
  function memoryBrake(startGB) {
    const now = premiereMemGB();
    if (isNaN(now) || isNaN(startGB)) return;
    const total = M.os.totalmem() / 1073741824;
    if (now > total * 0.9) {
      throw new Error('Stopped to protect your system: Premiere is using ' + now.toFixed(1) + ' GB (was ' + startGB.toFixed(1) +
        ' GB). ' + NESTED_AUDIO_MSG);
    }
  }
  const NESTED_AUDIO_MSG = 'Premiere is close to running out of RAM. Save, restart Premiere (it frees its cache) and run again \u2014 ' +
    'already-cut fillers are skipped.';
  function nestedAudioTracks(info) { return info ? info.audio.filter(t => t.clips.some(c => c.nested)).length : 0; }

  // Remove plan.cutRemove with native Extract, left to right, adjusting
  // each region by what was already taken out (integer frames: no drift).
  async function extractRegions(plan, label) {
    const fps = plan.fps;
    const frames = [];
    let removedF = 0;
    for (const r of plan.cutRemove) {
      const a = Math.round(r.start * fps), b = Math.round(r.end * fps);
      if (b <= a) continue;
      frames.push([a - removedF, b - removedF]);
      removedF += b - a;
    }
    const heavy = nestedAudioTracks(S.info) > 0, per = heavy ? 10 : 40;
    const batches = chunk(frames, per);
    // Run works on a copy (the original is the undo), so keep Premiere's
    // per-edit project snapshots to a minimum while cutting
    const levels = await H.call('batchMode', { on: true });
    const mem0 = heavy ? premiereMemGB() : NaN;
    let removed = 0;
    const t0 = Date.now();
    try {
    for (let i = 0; i < batches.length; i++) {
      checkCancel();
      if (heavy) memoryBrake(mem0);
      const done = i * per, el = (Date.now() - t0) / 1000;
      const eta = done ? D.fmtDur(el / done * (frames.length - done)) + ' left' : '';
      status(label + ' ' + done + '/' + frames.length + (eta ? ' · ' + eta : ''), 'running');
      const r = await H.call('extract', { frames: batches[i] });
      removed += r.removed;
      progress(0.3 + 0.6 * (i + 1) / batches.length);
    }
    } finally { await H.call('batchMode', { restore: levels }); }
    const expect = removedF / fps;
    log('Extracted ' + frames.length + ' region(s), ' + D.fmtDur(removed) + ' removed in ' +
        D.fmtDur((Date.now() - t0) / 1000) + (Math.abs(removed - expect) > 1 / fps ? ' — WARNING expected ' + expect.toFixed(2) + 's' : ' (frame-exact)'),
        Math.abs(removed - expect) > 1 / fps ? 'log-amber' : 'log-green');
    return D.makeRemap(plan.cutRemove);
  }

  // Punch-in zooms after an extract: map ranges to the new timeline, cut
  // where a range edge isn't already an edit, then scale.
  async function zoomAfter(plan, remap, tracks) {
    if (!plan.zoom.length || !tracks.length) return;
    status('Adding punch-in zooms…', 'running');
    const ranges = plan.zoom.map(z => ({ start: D.snap(remap.mapClamp(z.start), plan.fps), end: D.snap(remap.mapClamp(z.end), plan.fps), scale: z.scale }))
                            .filter(z => z.end - z.start > 0.05);
    const pts = [];
    ranges.forEach(z => { pts.push(z.start, z.end); });
    for (const v of tracks) {
      for (const c of chunk(pts, 200)) await H.call('razor', { points: c, v: [v], a: [] });
    }
    const r = await H.call('scale', { v: tracks, ranges });
    log('Zoom: ' + r.scaled + ' clip(s) punched in to ' + sv('zm-scale') + '%' + (r.skipped ? ' (' + r.skipped + ' skipped: keyframed or no Motion)' : ''), 'log-green');
  }

  async function extractEngine(engine, info, plan, copy, zmV) {
    if (engine === 'nested') {
      status('Nesting the working copy…', 'running');
      const outerName = copy.sourceName + ($('set-suffix').value || ' [MultiCut]') + ' (nested)';
      const n = await H.call('nestActive', { name: outerName });
      if (!n.v || Math.abs(n.vStart) > 0.01 || Math.abs(n.vIn) > 0.01)
        throw new Error('Nest was not placed at 0 (start ' + n.vStart + ', in ' + n.vIn + ') — aborting before cutting.');
      log('Nested "' + copy.name + '" into "' + n.name + '" — cutting the nest (2 clips per cut, fast).', 'log-blue');
      const saved = await H.call('setupTargets', { protect: [] });
      let remap;
      try { remap = await extractRegions(plan, 'Cutting'); }
      finally { await H.call('restoreTargets', saved); }
      await zoomAfter(plan, remap, plan.zoom.length ? [0] : []);
      return remap;
    }
    // flat: extract on the working copy itself
    const saved = await H.call('setupTargets', { protect: Array.from(S.cfg.protect || []) });
    let remap;
    try { remap = await extractRegions(plan, 'Cutting (flat)'); }
    finally { await H.call('restoreTargets', saved); }
    await zoomAfter(plan, remap, zmV);
    return remap;
  }

  // XML engine: export -> transform (cuts + camera switching) -> import.
  async function xmlEngine(info, plan, camV, zmV, carry) {
    const t0 = Date.now();
    const dir = M.ensureDir(M.path.join(M.CACHE_DIR, 'xml'));
    const stamp = Date.now();
    const src = M.path.join(dir, stamp + '_src.xml'), dst = M.path.join(dir, stamp + '_edit.xml');
    status('Exporting sequence XML…', 'running');
    await H.call('exportXml', { path: src });
    progress(0.3);
    status('Building edited sequence…', 'running');
    const name = info.name + ($('set-suffix').value || ' [MultiCut]');
    let bleep = null;
    if (plan.censor === 'bleep' && plan.bleeps.length) {
      // Match the project's audio: the most common sample rate among the
      // sequence's audio files (so Premiere doesn't have to conform the tone)
      const counts = {};
      (M.readText(src).match(/<samplerate>(\d+)<\/samplerate>/g) || [])
        .forEach(m => { const r = +m.replace(/\D/g, ''); if (r >= 8000) counts[r] = (counts[r] || 0) + 1; });
      const rate = +(Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0] || 48000);
      // Outside the cache so "Clear cache" / temp cleanup can't take bleeps offline
      const bname = 'multicut_bleep_1khz_' + rate + '.wav';
      const bp = M.writeBeepWav(M.path.join(M.os.homedir(), 'Documents', 'MultiCut Pro', bname), { rate });
      bleep = { path: bp, name: bname, rate, sec: 10,
                pathurl: 'file://localhost/' + bp.replace(/\\/g, '/').split('/').map(seg => encodeURIComponent(seg).replace(/%3A/gi, '%3a')).join('/') };
    }
    const xmlOpts = {
      mute: plan.bleeps, bleep, trackMute: plan.trackMute,
      fps: plan.fps, remove: plan.cutRemove, segments: plan.segments, camTracks: camV,
      inactive: segVal('mc-inactive'), protect: Array.from(S.cfg.protect || []), name,
      nestTracks: $('set-nest').checked, liftGrades: $('set-liftgrades').checked,
      nestOnly: carry ? carry.nestOnly : [], drop: carry ? carry.drop : []
    };
    if (S.lastRun) { S.lastRun.xmlOpts = xmlOpts; S.lastRun.srcXml = src; }   // the test suite (and problem reports) replay these offline
    const res = window.MCXml.transform(M.readText(src), xmlOpts);
    M.writeText(dst, res.xml);
    log('XML: ' + res.stats.clips + ' clip(s) → ' + res.stats.pieces + ' piece(s), ' + res.stats.dropped + ' dropped' +
        (res.stats.disabled ? ', ' + res.stats.disabled + ' camera piece(s) disabled' : '') +
        (res.stats.transitionsShortened ? ', ' + res.stats.transitionsShortened + ' transition(s) shortened to fit a cut' : '') +
        (res.stats.transitionsDropped ? ', ' + res.stats.transitionsDropped + ' transition(s) removed' : '') +
        (res.stats.muted ? ', ' + res.stats.muted + ' audio piece(s) muted' : '') +
        (res.stats.bleeps ? ', ' + res.stats.bleeps + ' bleep(s) on a new audio track' : '') +
        (res.stats.nests ? ', ' + res.stats.nests + ' track nest(s)' + (res.stats.gradesLifted ? ', ' + res.stats.gradesLifted + ' grade copies moved onto the nests' : '') : ''), 'log-blue');
    progress(0.5);
    status('Importing into Premiere…', 'running');
    const imp = await H.call('importXml', { path: dst, name });
    // A LUT inside a clip's Lumetri is dropped by XML import; a LUT set on
    // the footage itself (Input LUT) is not -- recommend that once.
    if (res.stats.gradesLifted)
      log('If your Lumetri grades use a LUT, it won\u2019t survive the fast cut. Put the LUT on the footage instead ' +
          '(Project panel \u2192 right-click the clip \u2192 Modify \u2192 Color \u2192 Input LUT) and remove it from the clips \u2014 ' +
          'then every cut keeps it automatically.', 'log-amber');
    if (res.stats.nests) {
      try {
        localStorage.setItem(LS_KEY + '.build.' + imp.id, JSON.stringify({
          srcId: S.buildSrcId || info.id, srcName: info.name,
          silence: scopeSnapshot('silence'), multicam: scopeSnapshot('multicam'),
          steps: { silence: !!S.cfg.steps.silence, multicam: !!S.cfg.steps.multicam },
          extra: (S.extraRemove || []).concat(S.cfg.steps.fillers ? plan.fillers : []), removeAll: plan.cutRemove
        }));
      } catch (e) {}
    }
    S.lastImport = imp;
    try {
      const sf = await H.call('subframeFix', { srcId: info.id, dstId: imp.id });
      if (sf && sf.fixed) log('Speed-changed clips: ' + sf.fixed + ' piece(s) put back on their half-frame position.', 'log-blue');
    } catch (e) { log('Half-frame check skipped: ' + e.message, 'log-amber'); }
    const expect = info.end - plan.stats.removed;
    log('Imported "' + imp.name + '" in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's — ' + D.fmtDur(imp.end) +
        (Math.abs(imp.end - expect) > 2 / plan.fps ? ' (WARNING: expected ' + D.fmtDur(expect) + ')' : ''), 'log-green');
    progress(0.8);
    const remap = D.makeRemap(plan.cutRemove);
    if (carry && carry.video.length + carry.audio.length) await restoreEffects(carry, remap, plan.fps);
    await carrySourceLUTs(S.lastImport && S.lastImport.id);
    await cleanupCopies(false);
    await zoomAfter(plan, remap, zmV);
    return remap;
  }

  // LUTs set on the footage (Modify > Color > Input LUT) travel with every
  // cut -- but an XML import may link the cut to an older duplicate of the
  // footage. The MultiCut Bridge (UXP) puts each file's LUT on every copy.
  let bridgeHinted = false;
  async function carrySourceLUTs(cutId) {
    const B = window.MCBridge;
    if (!B || !B.connected()) {
      if (!bridgeHinted) { bridgeHinted = true; log('Tip: open Window → UXP Plugins → MultiCut Bridge (it can stay docked) so LUTs set on your footage always carry into cuts.', 'log-blue'); }
      return;
    }
    const r = await B.call('propagateLUTs', {}, 20000);
    if (r && r.ok && r.value.updated) log('Source LUTs: put on ' + r.value.updated + ' duplicate footage item(s) so the cut keeps its look.', 'log-green');
    else if (r && !r.ok) log('Source LUTs: bridge error (' + r.error + ').', 'log-amber');
    // Premiere transcripts: copies of transcribed audio get transcribed by
    // Premiere in the background (minutes) -- don't hold up the cut for it.
    B.call('transcribeCopies', { sequenceId: cutId }, 60 * 60 * 1000).then(t => {
      if (!t) return;
      if (t.ok && t.value.copies) log('Premiere transcript: re-created on ' + t.value.copies + ' audio cop' + (t.value.copies > 1 ? 'ies' : 'y') +
        ' used by the cut (' + t.value.results.join('; ') + ') — the Text panel can use it now.', 'log-green');
      else if (!t.ok) log('Premiere transcript: ' + t.error, 'log-amber');
    });
  }

  // Effects the XML couldn't carry, back on the new sequence: each original
  // clip's stretch of the cut timeline gets one adjustment layer with its
  // effects (keyframes moved through the cut); audio gets track effects.
  async function restoreEffects(carry, remap, fps) {
    status('Putting effects back…', 'running');
    const t0 = Date.now();
    const snap = t => Math.round(t * fps) / fps;
    const video = carry.video.map(job => ({
      track: job.track, where: job.where,
      items: job.clips.map(c => {
        const a = snap(remap.mapClamp(c.start)), b = snap(remap.mapClamp(c.end));
        // keyframe times: clip media time -> original timeline -> cut timeline -> layer time
        const comps = c.comps.filter(x => x.ok).map(x => Object.assign({}, x, { props: x.props.map(p => p.k ? Object.assign({}, p, {
          k: p.k.map(([t, v]) => [Math.max(0, remap.mapClamp(c.start + (t - c.inPoint)) - a), v]) }) : p) }));
        return { start: a, end: b, comps };
      }).filter(it => it.end - it.start >= 1 / fps)
    }));
    const tmpl = M.path.join(M.path.dirname(decodeURI(window.location.pathname).replace(/^\/([A-Za-z]:)/, '$1')), 'assets', 'multicut_assets.prproj');
    const r = await H.call('applyCarry', { template: tmpl, video, audio: carry.audio });
    log('Effects put back in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's: ' + r.effects + ' video effect(s) on ' + r.layers + ' adjustment layer(s), ' +
        r.audio + ' audio track effect(s)' + (r.failed.length ? ' — could not restore: ' + r.failed.join(', ') : '') + '.', r.failed.length ? 'log-amber' : 'log-green');
  }

  function buildMeta(id) { try { return JSON.parse(localStorage.getItem(LS_KEY + '.build.' + id)); } catch (e) { return null; } }

  // Cutting a nested sequence MultiCut built: slicing the nests at every cut
  // makes Premiere render nested audio per slice (memory, stalls). "Inside
  // the nests" rebuilds from the flat source instead: the build's own
  // settings, with the requested tools re-run using the CURRENT tab settings
  // (silence threshold, camera mapping) and fillers added as extra cuts.
  // The previous version is kept.
  function buildMeta(id) { try { return JSON.parse(localStorage.getItem(LS_KEY + '.build.' + id)); } catch (e) { return null; } }
  const WHERE = { silence: 'sr-where', multicam: 'mc-where', fillers: 'fl-where' };
  const insideSteps = steps => Object.keys(WHERE).filter(k => steps[k] && $(WHERE[k]).value === 'inside');
  async function rebuildNested(info, meta, want) {
    if (!S.analysis || S.analysis.seqId !== info.id) await analyze();
    if (want.fillers) await ensureTranscript();
    const oldT = S.transcript && S.transcript.words && S.transcript.words.length ? S.transcript : null;
    let regs = [];
    if (want.fillers) {
      await refreshLive();
      const cands = fillerCands().filter(c => c.on && !c.action);
      regs = D.mergeRegions(cands.map(liveRange).filter(Boolean));
      if (!regs.length && !want.silence && !want.multicam) throw new Error('No ticked fillers left to cut.');
    }
    // nested-sequence time -> media time (through the audio pieces in the nests)
    const A = S.analysis, refTrack = oldT && oldT.ref ? oldT.ref.track : Math.min(...A.vclips.map(v => v.track));
    const pieces = A.vclips.filter(v => v.track === refTrack).sort((a, b) => a.start - b.start);
    // media time -> flat source time
    status('Opening the source sequence…', 'running');
    await H.call('openSeq', { id: meta.srcId });
    const src = await H.call('info', { flatten: false });
    const flat = (src.audio[refTrack] || { clips: [] }).clips;
    const M2S = D.rangeMapper(pieces, flat);
    const extra = []; let lost = 0;
    regs.forEach(r => { const parts = M2S.range(r.start, r.end); if (!parts.length) lost++; else extra.push(...parts); });
    const what = [want.silence && 'silences (current settings)', want.multicam && 'camera switching (current settings)',
                  want.fillers && extra.length + ' filler cut(s)' + (lost ? ' (' + lost + ' could not be located)' : '')].filter(Boolean).join(', ');
    log('Rebuilding from "' + src.name + '" with ' + what + ' — cut inside the nests, so playback stays light.', 'log-blue');
    // remember the words in SOURCE time so the transcript survives the rebuild
    const wordsSrc = oldT ? oldT.words.map(w => { const p = M2S.range(w.s, w.e)[0]; return p ? Object.assign({}, w, { s: p.start, e: p.end }) : null; }) : null;
    // the build's settings, except the tools being re-run now
    const keep = { silence: scopeSnapshot('silence'), multicam: scopeSnapshot('multicam'), steps: Object.assign({}, S.cfg.steps),
                   nest: $('set-nest').checked, lift: $('set-liftgrades').checked, engine: $('set-engine').value };
    if (!want.silence) applySnapshot(meta.silence);
    if (!want.multicam) applySnapshot(meta.multicam);
    S.cfg.steps = { silence: !!(meta.steps.silence || want.silence), multicam: !!(meta.steps.multicam || want.multicam), fillers: false, zoom: false, captions: false };
    $('set-nest').checked = true; $('set-liftgrades').checked = true; $('set-engine').value = 'xml';
    S.extraRemove = (meta.extra || []).concat(extra);
    S.buildSrcId = meta.srcId;
    S.rebuilding = true;
    try { await runPipeline(); }
    finally {
      S.rebuilding = false; S.extraRemove = null; S.buildSrcId = null;
      applySnapshot(keep.silence); applySnapshot(keep.multicam);
      S.cfg.steps = keep.steps; syncSteps();
      $('set-nest').checked = keep.nest; $('set-liftgrades').checked = keep.lift; $('set-engine').value = keep.engine;
      saveCfg();
    }
    const imp = S.lastImport;
    const cutList = (S.plan && S.plan.cutRemove) || (S.lastRun && S.lastRun.plan.remove) || [];
    await refreshInfo(true);
    if (wordsSrc) {
      // carry the transcript over: source time -> new timeline
      const remap = D.makeRemap(cutList);
      const idx = [], words = [];
      wordsSrc.forEach((w, i) => { if (!w || remap.inside((w.s + w.e) / 2)) return; idx[i] = words.length; words.push(Object.assign({}, w, { s: remap.mapClamp(w.s), e: remap.mapClamp(w.e) })); });
      const nt = { language: oldT.language, duration: S.info.end, words, key: transcriptKey() };
      rememberTranscript(nt);
      // carry your ticks/unticks over (keyed by word time + kind)
      const oldCands = D.findFillers(oldT.words, fillerOpts()), newFlo = {};
      oldCands.forEach(c => { if (S.flo && S.flo[c.key] != null && idx[c.i0] != null) newFlo[Math.round(words[idx[c.i0]].s * 100) + ':' + c.kind] = S.flo[c.key]; });
      S.transcript = nt; S.flo = newFlo; saveFlo();
    }
    log('Done: "' + imp.name + '" is cut inside the nests. The previous version "' + info.name +
        '" is kept — delete it yourself once you’re happy.', 'log-green');
    updateTranscriptStatus(); await refreshFillers();
  }

  // "Inside the nests" on a nested sequence: rebuild if MultiCut built it,
  // otherwise fall back to outer cuts (there's no flat source to rebuild from).
  function cutInside(info, want) {
    const meta = buildMeta(info.id);
    if (!meta) {
      log('"Inside the nests" needs a nested sequence MultiCut built (it rebuilds from the flat source) — this one wasn\u2019t, so it\u2019s cut with outer cuts instead.', 'log-amber');
      return null;
    }
    return rebuildNested(info, meta, want);
  }

  // A LUT inside a clip's Lumetri is lost by the fast engine; a LUT set on
  // the footage (Input LUT) travels with every cut. Before cutting, LUT-only
  // Lumetri effects are moved onto the footage (same look, kept in cuts).
  // Lumetri effects with other adjustments are left alone. The same LUT
  // stacked in several Lumetri effects needs one LUT with the combined look:
  // MultiCut bakes it (file next to the original) for a one-time registration.
  const lutKey = p => String(p || '').toLowerCase();
  const lutBase = p => lutKey(p).split(/[\\/]/).pop();
  // LUTs Premiere has registered are stored in the project file (id + file name)
  async function projectLUTs() {
    const out = {};
    try {
      const p = await H.evalRaw('app.project.path');
      const zlib = window.cep_node.require('zlib');
      const xml = zlib.gunzipSync(M.fs.readFileSync(p)).toString('utf8');
      const re = /<LUTAsset\b[^>]*>\s*<Id>([^<]+)<\/Id>[\s\S]*?<Filename>([^<]+)<\/Filename>/g;
      let m; while ((m = re.exec(xml))) out[lutBase(m[2])] = m[1];
    } catch (e) {}
    return out;
  }
  // a .cube applied n times, as one .cube (trilinear lookup of the 3D table)
  function bakeStackedLUT(src, n) {
    const txt = M.fs.readFileSync(src, 'utf8'), rows = [];
    let size = 0, lo = [0, 0, 0], hi = [1, 1, 1];
    const head = [];
    txt.split(/\r?\n/).forEach(l => {
      const t = l.trim(); if (!t || t[0] === '#') return;
      let m;
      if ((m = /^LUT_3D_SIZE\s+(\d+)/i.exec(t))) { size = +m[1]; return; }
      if ((m = /^DOMAIN_MIN\s+(\S+)\s+(\S+)\s+(\S+)/i.exec(t))) { lo = m.slice(1).map(Number); head.push(t); return; }
      if ((m = /^DOMAIN_MAX\s+(\S+)\s+(\S+)\s+(\S+)/i.exec(t))) { hi = m.slice(1).map(Number); head.push(t); return; }
      if (/^[A-Z_]/i.test(t)) return;
      const v = t.split(/\s+/).map(Number); if (v.length === 3 && v.every(isFinite)) rows.push(v);
    });
    if (!size || rows.length !== size * size * size) throw new Error('not a 3D .cube LUT');
    const at = (r, g, b) => rows[r + g * size + b * size * size];
    const look = c => {
      const f = c.map((x, i) => Math.min(size - 1, Math.max(0, (x - lo[i]) / (hi[i] - lo[i]) * (size - 1))));
      const i0 = f.map(Math.floor), i1 = i0.map(x => Math.min(size - 1, x + 1)), d = f.map((x, i) => x - i0[i]);
      const out = [0, 0, 0];
      for (let k = 0; k < 8; k++) {
        const r = k & 1 ? i1[0] : i0[0], g = k & 2 ? i1[1] : i0[1], b = k & 4 ? i1[2] : i0[2];
        const w = (k & 1 ? d[0] : 1 - d[0]) * (k & 2 ? d[1] : 1 - d[1]) * (k & 4 ? d[2] : 1 - d[2]);
        const v = at(r, g, b); out[0] += w * v[0]; out[1] += w * v[1]; out[2] += w * v[2];
      }
      return out;
    };
    const lines = ['TITLE "' + M.path.basename(src, '.cube') + ' x' + n + ' (MultiCut)"'].concat(head, ['LUT_3D_SIZE ' + size]);
    for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) {
      let c = at(r, g, b);
      for (let k = 1; k < n; k++) c = look(c);
      lines.push(c.map(x => x.toFixed(6)).join(' '));
    }
    const dst = src.replace(/\.cube$/i, '') + '_x' + n + '.cube';
    if (!M.fs.existsSync(dst)) M.fs.writeFileSync(dst, lines.join('\n') + '\n');
    return dst;
  }
  async function moveClipLUTs(info) {
    let scan = [];
    try { scan = await H.call('lumetriScan', {}); } catch (e) { log('LUT check skipped: ' + e.message, 'log-amber'); return; }
    if (!scan.length) return;
    const B = window.MCBridge;
    if (!B || !B.connected()) {
      log('Clip LUTs found, but the MultiCut Bridge isn\u2019t running, so they can\u2019t be moved to the footage \u2014 the cut will lose them. Open Window \u2192 UXP Plugins \u2192 MultiCut Bridge.', 'log-amber');
      return;
    }
    const fl = await B.call('footageLUTs', {}, 20000);
    const footage = fl && fl.ok ? fl.value : {};
    const ids = S.cfg.lutIds || (S.cfg.lutIds = {});
    // one entry per clip: its LUT Lumetri effects
    const clips = {};
    scan.forEach(x => { const k = x.track + '@' + x.start.toFixed(3); (clips[k] = clips[k] || []).push(x); });
    const groups = Object.values(clips);
    // learn: footage with an Input LUT next to a single clip Lumetri holding this LUT file
    groups.forEach(g => { if (g.length === 1) { const f = footage[lutKey(g[0].media)]; if (f && !ids[lutKey(g[0].lut)]) ids[lutKey(g[0].lut)] = f; } });
    const want = (lut, n) => n > 1 ? lutKey(lut) + ' x' + n : lutKey(lut);
    const lookup = (lut, n) => {
      const k = want(lut, n); if (ids[k]) return ids[k];
      const b = k.split(/[\\/]/).pop(), hit = Object.keys(ids).find(x => x.split(/[\\/]/).pop() === b);
      return hit ? ids[hit] : null;
    };
    if (groups.some(g => !lookup(g[0].lut, g.length))) {
      const reg = await projectLUTs();          // registered in this project
      groups.forEach(g => {
        const b = lutBase(g[0].lut), n = g.length;
        const id = n > 1 ? reg[b.replace(/\.cube$/, '') + '_x' + n + '.cube'] : reg[b];
        if (id && !lookup(g[0].lut, n)) ids[want(g[0].lut, n)] = id;
      });
    }
    saveCfg();
    const moves = [], kept = [], unknown = new Set(), baked = new Set();
    const lutName = p => String(p).split(/[\\/]/).pop();
    groups.forEach(g => {
      const n = g.length, lut = g[0].lut;
      if (!g.every(x => x.lutOnly && lutKey(x.lut) === lutKey(lut))) { kept.push(...g); return; }
      const id = lookup(lut, n), f = footage[lutKey(g[0].media)];
      if (!id) {
        if (n > 1) {
          try { baked.add(lutName(bakeStackedLUT(lut, n)) + ' (' + lutName(lut) + ' applied ' + n + '\u00d7, on ' + g[0].name + ')'); }
          catch (e) { unknown.add(lutName(lut) + ' \u00d7' + n + ' (' + g[0].name + ')'); }
        } else unknown.add(lutName(lut) + ' (' + g[0].name + ')');
        return;
      }
      if (f && f !== id) { kept.push(...g); return; }            // footage already has a different LUT
      g.forEach(x => moves.push({ track: x.track, start: x.start, comp: x.comp, path: x.media, id }));
    });
    if (moves.length) {
      const r = await B.call('moveLUTs', { sequenceId: info.id, moves }, 30000);
      if (r && r.ok) log('LUTs moved to the footage: ' + r.value.lumetriRemoved + ' clip Lumetri effect(s) replaced by the footage\u2019s Input LUT (same look; the cut keeps it). Undo with Ctrl+Z.', 'log-green');
      else log('Moving LUTs to the footage failed: ' + (r ? r.error : 'no reply'), 'log-amber');
      await refreshInfo(true);
    }
    if (kept.length) log(kept.length + ' Lumetri effect(s) also have other adjustments (or the footage has another LUT) \u2014 left on the clips; their LUT won\u2019t survive the fast cut.', 'log-amber');
    const howTo = 'Once per LUT file: Project panel \u2192 right-click the clip \u2192 Modify \u2192 Color \u2192 Input LUT \u2192 Add LUTs\u2026 and pick it. MultiCut takes it from there on the next run.';
    if (unknown.size) log('Not registered with Premiere yet: ' + Array.from(unknown).join(', ') + '. ' + howTo, 'log-amber');
    if (baked.size) log('The same LUT is stacked in several Lumetri effects, so one LUT with the combined look is needed. Made: ' + Array.from(baked).join(', ') +
      ' (next to the original LUT). Register it once \u2014 ' + howTo, 'log-amber');
  }

  async function runPipeline() {
    requireLicense();
    const steps = S.cfg.steps;
    if (!Object.values(steps).some(Boolean)) throw new Error('Turn on at least one step (Multicam, Silence, Fillers, Zoom, Captions).');
    const info = await refreshInfo(true);
    if (!S.rebuilding && nestedAudioTracks(info)) {
      // a tool set to "Inside the nests" takes the whole run inside
      const inside = insideSteps(steps);
      if (inside.length) {
        const want = { silence: !!steps.silence, multicam: !!steps.multicam, fillers: !!steps.fillers };
        const outer = Object.keys(want).filter(k => want[k] && inside.indexOf(k) < 0);
        if (outer.length) log('Running everything inside the nests (' + outer.join(', ') + ' is set to outer cuts, but one run can only do one).', 'log-blue');
        const job = cutInside(info, want);
        if (job) return job;
      }
    } else if (!S.rebuilding && info && insideSteps(steps).length && !$('set-nest').checked) {
      // no nests yet: "inside the nests" = cut, then nest each track
      $('set-nest').checked = true;
      log('This timeline has no nests yet, so it’s cut and then each track is nested — the cuts end up inside the nests.', 'log-blue');
    }
    if (!info) throw Object.assign(new Error('No active sequence.'), { code: 'NO_SEQUENCE' });
    if (steps.captions && !steps.silence && !steps.multicam && !steps.fillers && !steps.zoom && !S.rebuilding) return captionsOnly(info);
    if (!S.analysis || S.analysis.seqId !== info.id || Math.abs(S.analysis.duration - info.end) > 0.01) await analyze();
    checkCancel();
    if (steps.fillers) await ensureTranscript();
    if (steps.fillers && $('fl-coughs').checked) await ensureSounds();
    if (steps.captions) await ensureSubtitles();
    checkCancel();
    status('Planning…', 'running');
    const plan = S.plan = await makePlan();
    showPlan();
    plan.warnings.forEach(w => log(w, 'log-amber'));
    const action = segVal('sr-action');
    const cutting = plan.cutRemove.length > 0;
    const nTrackMute = Object.keys(plan.trackMute || {}).length;
    if (!cutting && !plan.bleeps.length && !nTrackMute && !plan.segments.length && !plan.zoom.length && !steps.captions && !(action === 'markers' && plan.remove.length)) {
      throw new Error('Nothing to do with the current settings (no silences / switches found). Adjust thresholds and Analyze again.');
    }

    // Which tracks do we touch?
    const protect = new Set(S.cfg.protect || []);
    const lockedWarn = [];
    const pick = (kind, t) => {
      if (!t.clips.length) return false;
      if (protect.has(kind + t.index)) return false;
      if (t.locked) lockedWarn.push((kind === 'v' ? 'V' : 'A') + (t.index + 1));
      return true;
    };
    const cutV = info.video.filter(t => pick('v', t)).map(t => t.index);
    const cutA = info.audio.filter(t => pick('a', t)).map(t => t.index);
    // Locked tracks are cut too: leaving them whole would push them out of
    // sync with everything after the first cut. "Don't cut" is the opt-out.
    if (lockedWarn.length) log('Locked track(s) ' + Array.from(new Set(lockedWarn)).join(', ') + ' are cut too so they stay in sync ' +
      '(they stay locked). To leave a track alone, add it to "Don’t cut".', 'log-blue');
    const camV = plan.segments.length ? cameraTracks().filter(v => !info.video[v].locked) : [];
    const zmV = plan.zoom.length ? (S.cfg.zmTracks || defaultZoomTracks()).filter(v => info.video[v] && !info.video[v].locked) : [];
    S.lastRun = { srcId: info.id, plan: { fps: plan.fps, remove: plan.cutRemove, segments: plan.segments, camV, fillers: plan.fillers, bleeps: plan.bleeps } };

    // Engine: nested / flat use Premiere's native Extract (one edit per
    // removed region); 'razor' is the classic razor+delete+move path, also
    // used for the Gaps / Disable actions which Extract can't express.
    let engine = $('set-engine').value || 'xml';
    // XML import can't point at existing nested sequences: it recreates every
    // nest (with its whole inner edit), and hundreds of slices of nests make
    // Premiere render nested audio per clip -- tens of GB of memory, playback
    // and waveforms stall. Sequences with nests are cut in place instead.
    const nestTracks = info.video.concat(info.audio).filter(t => t.clips.some(c => c.nested)).length;
    if (nTrackMute && (nestTracks || engine !== 'xml')) {
      log('Coughs while someone else talks are muted on that one mic, which needs the fast engine on a flat (un-nested) sequence \u2014 ' +
          'skipped here (the coughs nobody talked over are still cut).', 'log-amber');
      plan.trackMute = {};
    }
    if (nestTracks && (engine === 'xml' || plan.bleeps.length)) {
      if (engine === 'xml') engine = 'flat';
      log('This sequence has nested clips on ' + nestTracks + ' track(s), so it is cut in place with Premiere’s Extract ' +
          '(XML would duplicate every nest and overload Premiere). This is slower than the XML engine — Premiere makes one edit per cut.', 'log-amber');
      if (plan.bleeps.length) {
        log('Bleeps aren’t available on nested sequences — run them on the flat sequence before nesting. Skipped.', 'log-amber');
        if (!cutting && !plan.segments.length && !plan.zoom.length && !steps.captions)
          throw new Error('Only bleeps were requested, and they need the flat (un-nested) sequence.');
      }
    }
    // The XML round trip drops most effects and turns adjustment layers into
    // black clips. Plan to put them back after the fast cut (applyCarry):
    // one adjustment layer per original clip (inside the track's nest) and
    // one track effect per audio track. Only what can't be carried falls
    // back to Premiere's Extract.
    if (engine === 'xml' && !nestTracks && cutting && $('set-movelut').checked) await moveClipLUTs(info);
    let carry = null;
    if (engine === 'xml' && !nestTracks && ((cutting && action === 'ripple') || plan.bleeps.length)) {
      let dump = null;
      try { dump = await H.call('effectDump', {}); } catch (e) { log('Effect check failed (' + e.message + ') — continuing with the XML engine.', 'log-amber'); }
      if (dump && (dump.video.length || dump.audio.length)) {
        carry = { video: [], audio: [], drop: [], nestOnly: [], why: [] };
        const names = new Set();
        dump.video.forEach(t => {
          const clipFx = t.clips.filter(c => !c.adj && c.comps.length), adjs = t.clips.filter(c => c.adj);
          t.clips.forEach(c => c.comps.forEach(x => { names.add(x.name); if (!x.ok) carry.why.push(x.name + ' (V' + (t.track + 1) + ')'); }));
          if (clipFx.length) { carry.nestOnly.push('v' + t.track); carry.video.push({ track: t.track, where: 'nest', clips: clipFx }); }
          if (adjs.length) {
            if (clipFx.length) carry.why.push('adjustment layer and clip effects on the same track V' + (t.track + 1));
            adjs.forEach(c => carry.drop.push({ kind: 'v', idx: t.track, startF: Math.round(c.start * plan.fps) }));
            carry.video.push({ track: t.track, where: 'outer', clips: adjs });
          }
        });
        dump.audio.forEach(t => {
          // one track effect stands in for every clip: needs the same chain on all of them
          const sig = c => JSON.stringify(c.comps.map(x => [x.matchName, x.props.map(p => [p.v, p.k ? 1 : 0])]));
          t.clips.forEach(c => c.comps.forEach(x => { names.add(x.name); if (!x.ok) carry.why.push(x.name + ' (A' + (t.track + 1) + ')'); }));
          if (t.clips.length !== t.all || t.clips.some(c => sig(c) !== sig(t.clips[0])))
            carry.why.push('different audio effects on clips of A' + (t.track + 1));
          else if (t.clips[0].comps.some(x => x.props.some(p => p.k))) carry.why.push('keyframed audio effects on A' + (t.track + 1));
          else carry.audio.push({ track: t.track, comps: t.clips[0].comps });
        });
        carry.names = Array.from(names);
        if (carry.why.length && $('set-unsafe').value !== 'fast' && !plan.bleeps.length) {
          engine = 'flat';
          log('Using the safe engine (Premiere’s Extract): ' + carry.why.join('; ') + ' can’t be carried through the fast engine. Slower, but every effect is kept.', 'log-amber');
          if ($('set-nest').checked) log('Workflow step "Nest each track" needs the fast engine, so this run leaves the tracks un-nested.', 'log-amber');
          carry = null;
        } else if (carry.why.length) {
          log('The fast engine will DROP ' + carry.why.join('; ') + '. The rest is put back after the cut.', 'log-amber');
        }
        if (carry) log('Effects the XML can’t carry (' + carry.names.join(', ') + ') will be put back after the cut' +
          (carry.nestOnly.length && !$('set-nest').checked ? ' — ' + carry.nestOnly.map(x => 'V' + (+x.slice(1) + 1)).join(', ') + ' will be delivered as a nest (open it to see the cut pieces)' : '') + '.', 'log-blue');
      }
      if (dump && dump.transitions && engine === 'xml') log(dump.transitions + ' transition(s): the fast engine keeps or shortens the ones it can; transitions whose edit point is cut away are removed.', 'log-blue');
    }
    const useExtract = cutting && action === 'ripple' && (engine === 'nested' || engine === 'flat');
    // Bleeps/mutes are built in the XML pass (new tone track + muted audio)
    const useXml = !nestTracks && ((engine === 'xml' && cutting && action === 'ripple') || (plan.bleeps.length && (!cutting || action === 'ripple')));
    if (useXml && plan.bleeps.length && engine !== 'xml') log('Bleeps use the XML engine for this run.', 'log-blue');
    if (plan.bleeps.length && cutting && action !== 'ripple') log('Bleeps need the Ripple action — skipped this run.', 'log-amber');
    if (useExtract && engine === 'nested' && protect.size) log('Nested engine cuts every track inside the nest — "Don\'t cut" tracks are ignored. Use the Flat engine to protect tracks.', 'log-amber');

    let remap = null;
    if (useXml) {
      remap = await xmlEngine(info, plan, camV, zmV, carry);
    } else {
    // 1 · work on a copy
    status('Duplicating sequence…', 'running');
    const copy = await H.call('prepareCopy', { suffix: $('set-suffix').value || ' [MultiCut]' });
    log('Working on copy "' + copy.name + '" (original untouched).', 'log-blue');

    // 2 · razor everything we need, in original time.
    // Points are pre-filtered against the ORIGINAL clip layout (the copy is
    // identical), so Premiere never has to read the timeline per cut.
    const eps = 0.5 / plan.fps;
    const spans = (clips, t) => {
      let lo = 0, hi = clips.length - 1;
      while (lo <= hi) {
        const m = (lo + hi) >> 1;
        if (clips[m].end - eps <= t) lo = m + 1;
        else if (clips[m].start + eps >= t) hi = m - 1;
        else return true;
      }
      return false;
    };
    const need = {};     // 'v3' -> Set(points)
    const addPts = (kind, tracks, pts) => tracks.forEach(i => {
      const clips = info[kind === 'v' ? 'video' : 'audio'][i].clips;
      const k = kind + i; need[k] = need[k] || new Set();
      pts.forEach(t => { if (spans(clips, t)) need[k].add(+t.toFixed(6)); });
    });
    const silencePts = [];
    if (cutting && !useExtract) plan.cutRemove.forEach(r => { silencePts.push(+r.start.toFixed(6), +r.end.toFixed(6)); });
    addPts('v', cutV, silencePts); addPts('a', cutA, silencePts);
    if (camV.length) addPts('v', camV, plan.segments.map(s => s.start));
    if (zmV.length && !useExtract) { const pts = []; plan.zoom.forEach(r => { pts.push(r.start, r.end); }); addPts('v', zmV, pts); }

    // One sequence-level razor per point cuts every track at once -- only
    // safe when every track with clips is being cut (nothing protected or
    // locked). Tried on the first batch, verified, else per-track.
    const allV = info.video.filter(t => t.clips.length).map(t => t.index);
    const allA = info.audio.filter(t => t.clips.length).map(t => t.index);
    const seqWide = cutting && !useExtract && cutV.length === allV.length && cutA.length === allA.length && !lockedWarn.length;
    const jobs = [];
    const covered = {};  // points handled by sequence-wide jobs, per track
    if (seqWide) {
      const union = new Set();
      Object.keys(need).forEach(k => { if (cutV.indexOf(+k.slice(1)) >= 0 || k[0] === 'a') silencePts.forEach(t => { if (need[k].has(t)) union.add(t); }); });
      const pts = Array.from(union).sort((x, y) => x - y);
      chunk(pts, 200).forEach(c => jobs.push({ seqWide: true, pts: c }));
      Object.keys(need).forEach(k => { covered[k] = union; });
    }
    const perTrackJobs = (filterCovered) => {
      const out = [];
      Object.keys(need).forEach(k => {
        const pts = Array.from(need[k]).filter(t => !(filterCovered && covered[k] && covered[k].has(t))).sort((x, y) => x - y);
        chunk(pts, 200).forEach(c => out.push({ kind: k[0], idx: +k.slice(1), pts: c }));
      });
      return out;
    };
    jobs.push(...perTrackJobs(true));

    const totalPts = Object.values(need).reduce((a, set) => a + set.size, 0);
    let doneCalls = 0, jobIdx = 0;
    const razorT0 = Date.now();
    while (jobIdx < jobs.length) {
      checkCancel();
      const j = jobs[jobIdx++];
      const pct = Math.round(jobIdx / jobs.length * 100);
      status((j.seqWide ? 'Cutting all tracks… ' : 'Cutting ' + j.kind.toUpperCase() + (j.idx + 1) + '… ') + pct + '%', 'running');
      const r = await H.call('razor', j.seqWide
        ? { points: j.pts, v: cutV, a: cutA, seqWide: true }
        : { points: j.pts, v: j.kind === 'v' ? [j.idx] : [], a: j.kind === 'a' ? [j.idx] : [] });
      doneCalls += r.calls;
      if (j.seqWide && !r.seqRazor) {
        // Sequence razor unavailable: that batch was cut per-track already;
        // turn the remaining sequence-wide batches into per-track batches.
        const rest = jobs.slice(jobIdx).filter(x => x.seqWide);
        if (rest.length) {
          const restPts = new Set(); rest.forEach(x => x.pts.forEach(t => restPts.add(t)));
          const others = jobs.slice(jobIdx).filter(x => !x.seqWide);
          jobs.length = jobIdx;
          Object.keys(need).forEach(k => {
            const pts = Array.from(need[k]).filter(t => restPts.has(t)).sort((x, y) => x - y);
            chunk(pts, 200).forEach(c => jobs.push({ kind: k[0], idx: +k.slice(1), pts: c }));
          });
          jobs.push(...others);
        }
      }
      progress(0.05 + 0.45 * jobIdx / jobs.length);
    }

    // Verify every cut landed (one timeline read per track); retry misses.
    if (totalPts) {
      for (let attempt = 0; attempt < 2; attempt++) {
        status('Verifying cuts…', 'running');
        const chk = await H.call('checkCuts', { tracks: Object.keys(need).map(k => ({ t: k[0], i: +k.slice(1), points: Array.from(need[k]) })) });
        if (!chk.count) break;
        log(chk.count + ' cut(s) did not land' + (attempt ? ' after retry' : ' — retrying per track'), 'log-amber');
        if (attempt) throw new Error(chk.count + ' razor cut(s) failed even after retry, e.g. ' +
          chk.missing.slice(0, 3).map(m => m.t.toUpperCase() + (m.i + 1) + ' @ ' + m.p.toFixed(2) + 's').join(', ') +
          '. Stopped before deleting anything so nothing gets out of sync.');
        const byTrack = {};
        chk.missing.forEach(m => { (byTrack[m.t + m.i] = byTrack[m.t + m.i] || []).push(m.p); });
        for (const k of Object.keys(byTrack)) {
          await H.call('razor', { points: byTrack[k], v: k[0] === 'v' ? [+k.slice(1)] : [], a: k[0] === 'a' ? [+k.slice(1)] : [] });
        }
      }
      log('Razor: ' + totalPts + ' cut(s) verified in ' + ((Date.now() - razorT0) / 1000).toFixed(0) + 's (' + doneCalls + ' razor calls).', 'log-blue');
    }

    // 3 · camera switching
    if (camV.length) {
      status('Switching cameras…', 'running');
      const r = await H.call('setCameras', { v: camV, segments: plan.segments.map(s => ({ start: s.start, end: s.end, cam: s.cam })), mode: segVal('mc-inactive') });
      log('Multicam: ' + plan.segments.length + ' shots — ' + r.active + ' active, ' + r.hidden + ' ' + (segVal('mc-inactive') === 'delete' ? 'deleted' : 'disabled') + (r.failed ? ', ' + r.failed + ' failed' : ''), 'log-green');
    }
    progress(0.6);

    // 4 · punch-in zooms (extract engines zoom after cutting, in new time)
    if (zmV.length && !useExtract) {
      status('Adding punch-in zooms…', 'running');
      const r = await H.call('scale', { v: zmV, ranges: plan.zoom });
      log('Zoom: ' + r.scaled + ' clip(s) punched in to ' + sv('zm-scale') + '%' + (r.skipped ? ' (' + r.skipped + ' skipped: keyframed or no Motion)' : ''), 'log-green');
    }
    progress(0.65);

    // 5 · remove / disable, then ripple
    if (useExtract) {
      remap = await extractEngine(engine, info, plan, copy, zmV);
    } else if (cutting) {
      const mode = action === 'disable' ? 'disable' : 'delete';
      let removed = 0, failed = 0;
      const tr = cutV.map(i => ['v', i]).concat(cutA.map(i => ['a', i]));
      for (let i = 0; i < tr.length; i++) {
        checkCancel();
        status((mode === 'disable' ? 'Disabling' : 'Removing') + ' silent parts ' + tr[i][0].toUpperCase() + (tr[i][1] + 1), 'running');
        const r = await H.call('removeRanges', { ranges: plan.cutRemove, v: tr[i][0] === 'v' ? [tr[i][1]] : [], a: tr[i][0] === 'a' ? [tr[i][1]] : [], mode });
        removed += r.removed; failed += r.failed;
        progress(0.65 + 0.1 * (i + 1) / tr.length);
      }
      log((mode === 'disable' ? 'Disabled ' : 'Removed ') + removed + ' clip piece(s)' + (failed ? ', ' + failed + ' failed' : ''), failed ? 'log-amber' : 'log-blue');

      if (action === 'ripple') {
        status('Reading clip positions…', 'running');
        const now = await H.call('starts', { v: cutV, a: cutA });
        const items = [];
        ['v', 'a'].forEach(t => Object.keys(now[t]).forEach(i => now[t][i].forEach((s0, k) => items.push({ t, i: +i, k, s: s0 }))));
        // Global left-to-right order: a clip moves only after everything to
        // its left on every track has moved, so linked partners never collide.
        items.sort((a, b) => a.s - b.s || (a.t === b.t ? 0 : a.t === 'v' ? -1 : 1));
        const batches = chunk(items, 400);
        let moved = 0, mfail = 0, missing = 0;
        for (let i = 0; i < batches.length; i++) {
          checkCancel();
          status('Closing gaps… ' + Math.round(i / batches.length * 100) + '%  (' + D.fmtDur((Date.now() - S.t0) / 1000) + ')', 'running');
          const r = await H.call('ripple', { ranges: plan.cutRemove, items: batches[i] });
          moved += r.moved; mfail += r.failed; missing += r.missing;
          progress(0.75 + 0.2 * (i + 1) / batches.length);
          if (i === 0 && r.moved === 0 && r.failed > 0) throw new Error('Clips could not be moved (trackItem.move unsupported). The pieces were removed but gaps remain — use Sequence › Close Gap, or set Action to Gaps.');
        }
        log('Ripple: moved ' + moved + ' clip(s)' + (mfail ? ', ' + mfail + ' failed' : '') + (missing ? ', ' + missing + ' not found' : ''), mfail ? 'log-amber' : 'log-blue');
        remap = D.makeRemap(plan.cutRemove);
      }
    }

    } // end in-place engines

    // 6 · markers
    if (action === 'markers' && plan.remove.length && (steps.silence || steps.fillers)) {
      const fillerSet = plan.fillers;
      const ranges = plan.remove.map(r => ({ start: r.start, end: r.end,
        name: fillerSet.some(f => f.start < r.end && f.end > r.start) ? 'Filler' : 'Silence' }));
      const r = await H.call('markers', { ranges, color: parseInt($('set-marker-color').value, 10) });
      log('Added ' + r.markers + ' marker(s) for review.', 'log-green');
    }

    // 7 · captions
    if (steps.captions && S.subtitles) await addCaptions(info.name + ($('set-suffix').value || ' [MultiCut]'), remap);

    progress(1);
    const st = plan.stats;
    const summary = 'Done in ' + D.fmtDur((Date.now() - S.t0) / 1000) + '. ' +
      (cutting ? (action === 'ripple' ? D.fmtDur(info.end) + ' → ' + D.fmtDur(st.newDuration) + ' (−' + Math.round(st.pct) + '%). ' : st.cuts + ' region(s) ' + action + '. ') : '') +
      (plan.segments.length ? plan.segments.length + ' camera shots. ' : '');
    log(summary, 'log-green', summary);
    status(summary, '');
  }

  async function guarded(fn) {
    if (S.running) return;
    S.logScope = toolTab();      // messages of this run go to the tab that started it
    setRunning(true);
    try {
      try { await fn(); }
      catch (e) {
        // no ffmpeg on this PC: get MultiCut's own copy once, then run again
        if (e.code !== 'NO_FFMPEG' || !(window.ASR && ASR.installFfmpeg) || S.cancelled) throw e;
        log('ffmpeg isn\u2019t installed on this PC \u2014 downloading it once (77 MB).', 'log-blue');
        let shown = -1;
        await ASR.installFfmpeg(s => status('ffmpeg: ' + s + '\u2026', 'running'),
          f => { progress(f); const pct = Math.floor(f * 10) * 10; if (pct !== shown) { shown = pct; status('ffmpeg: downloading\u2026 ' + pct + '%', 'running'); } });
        S.tools = null;
        log('ffmpeg installed.', 'log-green');
        await fn();
      }
    }
    catch (e) {
      log((S.cancelled ? '' : 'ERROR: ') + e.message, S.cancelled ? 'log-amber' : 'log-red',
        S.cancelled ? 'Cancelled' : 'Error: ' + (FB ? FB.errorCode(e.code) : 'RUN_FAILED'));
      status(e.message, S.cancelled ? 'idle' : 'error');
      console.error(e);
      if (!S.cancelled) {
        S.lastError = { code: e.code, message: e.message, at: new Date().toISOString(), tab: S.logScope };
        if (!S.reportHinted) { S.reportHinted = true; log('If this looks wrong: Settings → Report a problem sends us what we need to fix it (no media).', 'log-blue'); }
      }
    } finally {
      setRunning(false);
      S.logScope = null;
      setTimeout(() => progress(0), 1500);
    }
  }

  // ════════════════════════════════════════════════════════════════
  //  Buttons
  // ════════════════════════════════════════════════════════════════
  $('btn-analyze').addEventListener('click', () => guarded(async () => {
    await analyze();
    if (S.cfg.steps.fillers) await ensureTranscript();
    if (S.cfg.steps.captions) await ensureSubtitles();
    S.plan = await makePlan();
    showPlan();
    updateMeters();
    S.plan.warnings.forEach(w => log(w, 'log-amber'));
    const p = S.plan;
    log('Preview: ' + p.stats.cuts + ' cut(s), ' + D.fmtDur(p.stats.removed) + ' removed' +
      (p.segments.length ? ', ' + p.segments.length + ' camera shots' : '') + '. Adjust settings — the preview updates live.', 'log-green');
    status('Analysed — adjust settings, then Run', '');
  }));

  $('btn-run').addEventListener('click', () => guarded(async () => {
    const tab = toolTab();
    if (tab === 'retake') return rtGenerate();
    if (!testStepsLocked()) {
      S.cfg.steps = stepsFor(tab);
      // nesting: a workflow step, or the tab's own "Nest each track afterwards"
      $('set-nest').checked = tab === 'workflow' ? !!S.cfg.workflow.nest
        : tab === 'silence' ? $('sr-nest').checked : tab === 'multicam' ? $('mc-nest').checked : tab === 'fillers' ? $('fl-nest').checked : false;
    }
    if (!Object.values(S.cfg.steps).some(Boolean)) throw new Error('Tick at least one step in the workflow.');
    log('Run: ' + (tab === 'workflow' ? 'Workflow: ' + WF_ORDER.filter(k => S.cfg.workflow[k]).map(k => WF_NAMES[k]).join(' \u2192 ') : TAB_ACTIONS[tab]) +
        ' on "' + ((S.info && S.info.name) || 'the open sequence') + '"', 'log-blue', 'Run: ' + tab);
    try { await runPipeline(); }
    catch (e) { if (!S.cancelled) teleRun(tab, false, e); throw e; }
    teleRun(tab, true);
  }));
  $('btn-cancel').addEventListener('click', () => { S.cancelled = true; if (S.rt && S.rt.lipsProc) { try { S.rt.lipsProc.kill(); } catch (e) {} }
    if (S.rt && S.rt.worker && (Object.keys(S.rt.worker.pending).length || !S.rt.worker.isReady)) rtStopWorker(); if (M) M.cancel(); if (S.asr) S.asr.cancel(); if (S.snd && S.snd.cancel) S.snd.cancel(); if (window.ASR && ASR.cancelDownload) ASR.cancelDownload(); status('Cancelling after the current step…', 'running'); });
  $('btn-refresh').addEventListener('click', () => { if (!S.running) refreshInfo(false); });

  $('btn-auto-thresh').addEventListener('click', () => {
    if (!S.plan || !S.plan.combined) { log('Analyze first, then Auto threshold.', 'log-amber'); return; }
    const t = D.autoThreshold(S.plan.combined);
    sliders['sr-thresh'].set(t); saveCfg(); replan();
    log('Silence threshold set to ' + t + ' dB from your audio.', 'log-blue');
  });

  $('btn-mc-defaults').addEventListener('click', () => {
    ['mc-hp', 'mc-lp', 'mc-thresh', 'mc-margin', 'mc-react', 'mc-smooth', 'mc-holdoff', 'mc-minshot', 'mc-delay', 'mc-cross', 'mc-maxshot', 'mc-widelen', 'mc-reactafter', 'mc-reactlen']
      .forEach(id => sliders[id].set(sliders[id].def));
    saveCfg(); drawFreq(); replan();
  });

  $('btn-transcribe').addEventListener('click', () => guarded(async () => {
    // re-transcribes on purpose (e.g. after changing the model or tracks)
    S.subtitles = null;
    await refreshInfo(true);
    await ensureSubtitles(true);
    status('Subtitles ready', '');
  }));
  $('btn-fl-transcribe').addEventListener('click', () => guarded(async () => {
    S.transcript = null;
    await ensureTranscript(true);
    if ($('fl-coughs').checked) await ensureSounds();
    loadFlo(); renderFillers(); replan();
    status('Transcript ready', '');
  }));

  // ════════════════════════════════════════════════════════════════
  //  Filler review list
  // ════════════════════════════════════════════════════════════════
  const CURSE_HINTS = {
    off: '',
    filler: 'Cuts curses only where the sentence still reads fine: intensifiers ("that was f***ing crazy" → "that was crazy") and interjections ("F***, that’s wild"). Uses that carry the meaning ("I don’t give a f***") are kept.',
    bleep: 'Bleeps every curse word: the audio underneath is muted on all tracks and a 1 kHz tone goes on a new audio track. Nothing is cut, so sentences keep their flow. (Runs through the XML engine.)',
    mute: 'Silences every curse word on all tracks without a tone. Nothing is cut. (Runs through the XML engine.)',
    all: '⚠ Cuts every curse word. Where the word carries the meaning ("I don’t give a f***", "he f***ed it up") the sentence will probably sound broken — those are marked amber in Review so you can untick them. For a clean version without breaking flow, bleeping usually works better.'
  };
  function updateCurseHint() { const el = $('fl-curse-hint'); if (el) { el.textContent = CURSE_HINTS[$('fl-curse').value] || ''; el.style.display = el.textContent ? '' : 'none'; } }

  function fillerOpts() {
    const list = v => v.split(',').map(x => x.trim()).filter(Boolean);
    return {
      single: $('fl-sounds').checked ? list($('fl-words').value) : [],
      youKnow: $('fl-youknow').checked, iMean: $('fl-imean').checked, like: $('fl-like').checked,
      repeats: $('fl-repeats').checked,
      // bleep/mute treat every curse as a candidate; makePlan routes them
      curse: /^(bleep|mute)$/.test($('fl-curse').value) ? 'all' : $('fl-curse').value,
      custom: list($('fl-custom').value),
      pad: sv('fl-pad'), closeGap: $('fl-closegap').checked
    };
  }
  function floKey() { return S.transcript ? LS_KEY + '.flo.' + S.transcript.key : null; }
  function loadFlo() { S.flo = {}; try { const k = floKey(); if (k) S.flo = JSON.parse(localStorage.getItem(k)) || {}; } catch (e) {} }
  function saveFlo() { try { const k = floKey(); if (k) localStorage.setItem(k, JSON.stringify(S.flo || {})); } catch (e) {} }
  function fillerCands() {
    if (!S.transcript) return [];
    if (!S.flo) loadFlo();
    const c = D.findFillers(S.transcript.words, fillerOpts());
    const censor = /^(bleep|mute)$/.test($('fl-curse').value) ? $('fl-curse').value : null;
    if (censor) c.forEach(x => { if (x.kind === 'curse') { x.action = censor; x.on = true; x.conf = Math.max(x.conf, 0.9); x.why = censor === 'bleep' ? 'bleeped (nothing cut)' : 'muted (nothing cut)'; } });
    // Cutting time cuts every track: a filler said while someone else is
    // talking would chop their sentence. Use the per-mic loudness to spot
    // overlap (a mic counts as talking if it's above threshold and within
    // 8 dB of the loudest mic -- bleed sits well below that).
    const A = S.analysis, mics = activeMics().filter(a => A && A.trackEnv[a]);
    const T = S.transcript;
    const fresh = A && !T.live && (!T.seqId || A.seqId === T.seqId);
    if (!fresh && T.ovl) c.forEach(x => { if (T.ovl[x.key] && !x.action) { x.on = false; x.conf = Math.min(x.conf, 0.45); x.why = 'overlaps another speaker — cutting would chop their words'; } });
    if (fresh && mics.length > 1) {
      T.ovl = {};
      const thr = sv('mc-thresh');
      c.forEach(x => {
        const h0 = Math.floor(x.start / HOP), h1 = Math.ceil(x.end / HOP);
        let both = 0, tot = 0;
        for (let h = h0; h < h1; h++) {
          let loud = -100;
          mics.forEach(a => { const v = A.trackEnv[a][h]; if (v > loud) loud = v; });
          let n = 0;
          mics.forEach(a => { const v = A.trackEnv[a][h]; if (v > thr && v > loud - 8) n++; });
          if (n >= 2) both++;
          tot++;
        }
        if (tot && both / tot > 0.3) T.ovl[x.key] = 1;
        if (tot && both / tot > 0.3 && !x.action) { x.on = false; x.conf = Math.min(x.conf, 0.45); x.why = 'overlaps another speaker — cutting would chop their words'; }
      });
    }
    // Cut edges from the audio, not just Whisper's word times (which run late
    // and would clip the next word's start). Remembered per filler, so it
    // still applies when the audio analysis is of another timeline.
    if (fresh) {
      const envs = (mics.length ? mics : Object.keys(A.trackEnv).map(Number)).map(a => A.trackEnv[a]).filter(Boolean);
      if (envs.length) {
        const env = D.maxEnvelope(envs, Math.max(...envs.map(e => e.length)));
        T.trim = {};
        c.forEach(x => {
          if (x.action || x.i0 == null) return;
          const nb = i => { const w = T.words[i]; return w ? { s: w.s, e: w.e, n: String(w.w).replace(/[^a-z0-9]/gi, '').length } : null; };
          const r = D.trimCutToSpeech({ start: x.start, end: x.end, s: T.words[x.i0].s, e: T.words[x.i1].e, prev: nb(x.i0 - 1), next: nb(x.i1 + 1) }, env, HOP);
          T.trim[x.key] = r; x.start = r.start; x.end = r.end;
        });
      }
    } else if (T.trim) c.forEach(x => { const r = T.trim[x.key]; if (r && !x.action) { x.start = r.start; x.end = r.end; } });
    if ($('fl-coughs').checked) c.push(...soundCands());
    c.forEach(x => { x.auto = x.on; if (S.flo[x.key] != null) x.on = S.flo[x.key]; });
    return c.sort((p, q) => p.start - q.start);
  }
  // Coughs / throat clears / sneezes (found per mic, see ensureSounds):
  // cut when nobody else is talking, otherwise muted on that mic only.
  const SOUND_NAMES = { cough: 'cough', throat: 'throat clear', sneeze: 'sneeze' };
  function soundCands() {
    const st = S.sounds;
    if (!st || !S.info || st.seqId !== S.info.id) return [];
    return st.events.map(ev => {
      const kind = SOUND_NAMES[ev.label] || ev.label, who = speakerName(ev.track);
      return {
        key: 'snd:' + Math.round(ev.s * 100) + ':' + ev.track, kind, conf: ev.score, on: ev.score >= 0.5,
        start: Math.max(0, ev.s - 0.05), end: ev.e + 0.05, text: '(' + kind + ')', context: { pre: who, post: '' },
        track: +ev.track, action: ev.over ? 'mute mic' : null, trackMute: ev.over ? +ev.track : null,
        why: ev.over ? 'someone else is talking \u2014 only ' + who + '\u2019s mic is muted here' : who + ', nobody else talking \u2014 cut'
      };
    });
  }
  async function ensureSounds(force) {
    const A = (S.analysis && S.analysis.seqId === S.info.id) ? S.analysis : await analyze();
    const mics = activeMics().length ? activeMics() : tracksWithClips('audio').filter(t => !t.muted).map(t => t.index);
    const sig = S.info.id + '|' + mics.join(',');
    if (!force && S.sounds && S.sounds.sig === sig) return S.sounds;
    const snd = await soundEngine();
    const per = {};
    for (let k = 0; k < mics.length; k++) {
      const t = mics[k], clips = A.vclips.filter(v => v.track === t);
      if (!clips.length) continue;
      const csig = clips.map(c => [c.start, c.end, c.inPoint, c.path].join(',')).join(';');
      let h = 0; for (let i = 0; i < csig.length; i++) h = (h * 31 + csig.charCodeAt(i)) | 0;
      const base = M.path.join(M.ensureDir(M.CACHE_DIR), 'snd_' + S.info.id.replace(/[^a-z0-9-]/gi, '') + '_a' + t + '_' + (h >>> 0).toString(16));
      if (!force && M.exists(base + '.sounds.json')) { try { per[t] = JSON.parse(M.readText(base + '.sounds.json')).events || []; continue; } catch (e) {} }
      status('Listening for coughs: ' + speakerName(t) + '\u2026', 'running');
      await M.mixTimelineWav(clips, A.duration, base + '.wav', f => progress((k + f * 0.2) / mics.length));
      checkCancel();
      const res = await snd.detectSounds(base + '.wav',
        { device: $('set-device').value, onStatus: s => log('sounds (' + speakerName(t) + '): ' + s, 'log-blue') },
        f => progress((k + 0.2 + f * 0.8) / mics.length));
      checkCancel();
      per[t] = res.events || [];
      try { M.fs.unlinkSync(base + '.wav'); } catch (e) {}
    }
    const env = {}; mics.forEach(t => { if (A.trackEnv[t]) env[t] = A.trackEnv[t]; });
    const events = D.attributeSounds(per, env, HOP);
    S.sounds = { sig, seqId: S.info.id, events };
    const nOver = events.filter(e => e.over).length;
    log('Coughs & co: ' + events.length + ' found' + (nOver ? ' (' + nOver + ' while someone else talks \u2014 those are muted on that mic, not cut)' : '') + '.', 'log-green');
    return S.sounds;
  }
  // ── live review: locate each filler on the CURRENT timeline ──
  S.live = null;
  async function refreshLive() {
    const t = S.transcript;
    if (!t || !t.ref || !H.available) { S.live = null; return null; }
    let lay;
    try { lay = await H.call('layout', { a: t.ref.track }); } catch (e) { S.live = null; return null; }
    const ref = t.ref.clips.slice().sort((a, b) => a.s - b.s);
    const byKey = {};
    lay.clips.forEach(c => { (byKey[c.k] = byKey[c.k] || []).push(c); });
    const map = tt => {
      let lo = 0, hi = ref.length - 1, rc = null;
      while (lo <= hi) { const m = (lo + hi) >> 1; if (tt < ref[m].s) hi = m - 1; else if (tt >= ref[m].e) lo = m + 1; else { rc = ref[m]; break; } }
      if (!rc) return null;
      const src = rc.i + (tt - rc.s), list = byKey[rc.k];
      if (!list) return null;
      for (const nc of list) if (src >= nc.i - 1e-4 && src < nc.i + (nc.e - nc.s) - 1e-4) return nc.s + (src - nc.i);
      return null;
    };
    S.live = { map, fps: lay.fps, seqId: lay.id };
    return S.live;
  }
  // Locate by the middle of the word: frame-snapped cuts can nibble a
  // frame off either edge, but a cut filler never keeps its middle.
  function liveRange(c) {
    if (!S.live) return { start: c.start, end: c.end };
    const mid = (c.start + c.end) / 2, m = S.live.map(mid);
    if (m == null) return null;
    return { start: m - (mid - c.start), end: m + (c.end - mid) };
  }
  async function refreshFillers() { await refreshLive(); renderFillers(); }

  // Cut in place on the sequence you're editing.
  //  - one filler: a normal Premiere edit, Ctrl+Z works.
  //  - a batch: Premiere keeps a full project copy per undo level, which on
  //    nested projects eats tens of GB. So: instant backup copy of the
  //    sequence first (nests are shared, only the outer timeline copies),
  //    undo levels down to 2 while cutting, then back to your setting.
  //    "Undo last cut" swaps the backup back in.
  async function cutNow(list) {
    requireLicense();
    if (!H.available) throw Object.assign(new Error('Not connected to Premiere.'), { code: 'NOT_CONNECTED' });
    await refreshLive();
    const fps = (S.live && S.live.fps) || (S.info && S.info.fps) || 30;
    const regs = D.mergeRegions(list.map(liveRange).filter(Boolean)
      .map(r => ({ start: D.snap(r.start, fps), end: D.snap(r.end, fps) })).filter(r => r.end > r.start));
    if (!regs.length) { log('Nothing to cut — already cut, or not in this sequence.', 'log-amber'); return; }
    const frames = regs.map(r => [Math.round(r.start * fps), Math.round(r.end * fps)]).sort((a, b) => b[0] - a[0]);
    const batch = frames.length > 1;
    const heavy = nestedAudioTracks(S.info) > 0;
    if (batch && heavy && $('fl-where').value === 'inside') { const job = cutInside(S.info, { fillers: true }); if (job) return job; }
    let backup = null, levels = null;
    if (batch) {
      status('Backing up the sequence…', 'running');
      backup = await H.call('backupSeq', { suffix: ' (before filler cut)' });
      levels = await H.call('batchMode', { on: true });
      log('Backup "' + backup.name + '" made. Batch mode on (undo levels 2, rendering optimized for memory) until the cut finishes.', 'log-blue');
    }
    const mem0 = heavy ? premiereMemGB() : NaN;
    const before = batch ? null : await H.call('undoIndex', {});
    const saved = await H.call('setupTargets', { protect: Array.from(S.cfg.protect || []) });
    let removed = 0, done = 0;
    try {
      // right to left: earlier positions stay valid while we cut
      for (const b of chunk(frames, heavy ? 10 : 40)) {
        checkCancel();
        if (heavy) memoryBrake(mem0);
        status('Cutting fillers ' + done + '/' + frames.length, 'running');
        const r = await H.call('extract', { frames: b });
        removed += r.removed; done += b.length;
        progress(done / frames.length);
      }
    } finally {
      await H.call('restoreTargets', saved);
      if (levels) await H.call('batchMode', { restore: levels });
      if (batch && done < frames.length) log('Stopped after ' + done + '/' + frames.length + ' — "Undo last cut" restores the backup.', 'log-amber');
      if (batch && done) S.lastCut = { backup, cutId: S.info && S.info.id, n: done };
      if (batch && done) $('btn-fl-undo').disabled = false;
    }
    if (batch) {
      const info = await H.call('info', { flatten: false });
      S.lastCut = { backup, cutId: info.id, expectClips: info.video.concat(info.audio).reduce((n, t) => n + t.clips.length, 0), n: frames.length };
    } else {
      S.lastCut = { to: before, after: await H.call('undoIndex', {}), n: 1 };
    }
    $('btn-fl-undo').disabled = false;
    S.analysis = null; S.plan = null;
    log('Cut ' + frames.length + ' filler(s) in place (' + removed.toFixed(1) + ' s).' +
        (batch ? ' "Undo last cut" swaps the backup back in.' : ' Ctrl+Z or "Undo last cut" to undo.'), 'log-green');
    status('Cut ' + frames.length + ' filler(s)', '');
    await refreshInfo(true); await refreshFillers(); showPlan();
  }
  async function undoLastCut() {
    requireLicense();
    const L = S.lastCut;
    if (!L) return;
    if (L.backup) {
      const r = await H.call('restoreBackup', { cutId: L.cutId, backupId: L.backup.id, expectClips: L.expectClips });
      // the restored copy is a new sequence: keep its transcript linked
      try { if (S.transcript) localStorage.setItem(LS_KEY + '.trseq.' + r.id, S.transcript.key); } catch (e) {}
      log('Undid the last cut: "' + r.name + '" is back as it was before the ' + L.n + ' filler cut(s). The cut version is kept as "' + r.kept + '" in the MultiCut Backups bin' +
          (r.edited ? ' — it has edits you made after the cut, copy anything you need from it' : '') + '.', r.edited ? 'log-amber' : 'log-green');
    } else {
      const now = await H.call('undoIndex', {});
      if (now !== L.after) {
        log('You\u2019ve made other edits since that cut \u2014 use Ctrl+Z in Premiere so you can see what you undo.', 'log-amber');
        return;
      }
      const r = await H.call('undoTo', { to: L.to });
      log('Undid the last cut (' + r.undone + ' history step(s)).', 'log-green');
    }
    S.lastCut = null; $('btn-fl-undo').disabled = true;
    S.analysis = null; S.plan = null;
    // a cut undone right away = its settings were wrong (stats only)
    if (TELE && S.lastRunAt) TELE.add('undo', { after: Math.round((Date.now() - S.lastRunAt) / 1000) });
    await refreshInfo(true); await refreshFillers(); showPlan();
  }

  const esc = t => String(t).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  let flCache = [], flShown = [];
  function renderFillers() {
    const box = $('fl-list');
    if (!box) return;
    if (!S.transcript) { $('fl-count').textContent = '—'; box.innerHTML = '<div class="empty">Transcribe (or Analyze with Fillers on) to see candidates.</div>'; return; }
    flCache = fillerCands();
    const label = c => c.action ? c.action : c.kind;
    // type dropdown lists what's actually in this transcript, with counts
    const kindSel = $('fl-kind'), curKind = kindSel.value, counts = {};
    flCache.forEach(c => { counts[label(c)] = (counts[label(c)] || 0) + 1; });
    kindSel.innerHTML = '<option value="">All types (' + flCache.length + ')</option>' +
      Object.keys(counts).sort().map(k => '<option value="' + esc(k) + '">' + esc(k) + ' (' + counts[k] + ')</option>').join('');
    kindSel.value = counts[curKind] ? curKind : '';
    const f = $('fl-filter').value, kind = kindSel.value, q = $('fl-search').value.trim().toLowerCase();
    const shown = flCache.filter(c =>
      (f === 'all' || (f === 'review' && c.conf < 0.6 && c.conf >= 0.3) || (f === 'on' && c.on) || (f === 'off' && !c.on)) &&
      (!kind || label(c) === kind) &&
      (!q || (c.context.pre + ' ' + c.text + ' ' + c.context.post).toLowerCase().indexOf(q) >= 0));
    flShown = shown;
    flCache.forEach(c => { c.now = liveRange(c); });
    const nGone = flCache.filter(c => !c.now).length;
    const nOn = flCache.filter(c => c.on && c.now).length, nRev = flCache.filter(c => c.now && c.conf < 0.6 && c.conf >= 0.3).length;
    $('fl-count').textContent = nOn + ' ticked · ' + nRev + ' uncertain' + (nGone ? ' · ' + nGone + ' gone' : '');
    if (!shown.length) { box.innerHTML = '<div class="empty">Nothing here.</div>'; return; }
    if (nGone === flCache.length && flCache.length) { box.innerHTML = '<div class="empty">None of these are in the open sequence — open the sequence you transcribed (or one cut from it), then press Refresh.</div>'; return; }
    box.innerHTML = shown.slice(0, 1500).map(c => {
      const gone = !c.now, t = gone ? '' : c.now.start;
      return '<div class="fl-item ' + (gone ? 'gone' : (c.on ? 'on' : 'off')) + (!gone && c.conf < 0.6 && c.conf >= 0.3 ? ' review' : '') + '" data-k="' + esc(c.key) + '">' +
        '<input type="checkbox"' + (c.on ? ' checked' : '') + (gone ? ' disabled' : '') + '>' +
        '<span class="fl-time"' + (gone ? '' : ' data-t="' + t + '"') + '>' + (gone ? 'cut' : D.fmtDur(t)) + '</span>' +
        '<span class="fl-ctx"' + (gone ? '' : ' data-t="' + t + '"') + '>…' + esc(c.context.pre) + ' <b>' + esc(c.text) + '</b> ' + esc(c.context.post) + '…</span>' +
        '<span class="fl-kind" title="' + esc(c.why) + '">' + esc(c.action || c.kind) + ' ' + Math.round(c.conf * 100) + '%</span>' +
        (gone || c.action ? '' : '<button class="fl-cut" title="Cut this one now (Ctrl+Z to undo)">Cut</button>') + '</div>';
    }).join('') +
      (shown.length > 1500 ? '<div class="empty">… ' + (shown.length - 1500) + ' more</div>' : '');
  }
  $('fl-list').addEventListener('change', e => {
    const item = e.target.closest('.fl-item');
    if (!item) return;
    if (!S.flo) S.flo = {};
    S.flo[item.dataset.k] = e.target.checked;
    saveFlo();
    item.classList.toggle('on', e.target.checked); item.classList.toggle('off', !e.target.checked);
    const nOn = fillerCands().filter(c => c.on).length;
    $('fl-count').textContent = nOn + ' cut · ' + $('fl-count').textContent.split('·')[1].trim();
    if (S.analysis) { clearTimeout(replanTimer); replanTimer = setTimeout(async () => { S.plan = await makePlan(); const keep = $('fl-list').scrollTop; showPlan(); $('fl-list').scrollTop = keep; }, 300); }
  });
  $('fl-list').addEventListener('click', e => {
    const cutBtn = e.target.closest('.fl-cut');
    if (cutBtn) {
      const c = flCache.find(x => x.key === cutBtn.closest('.fl-item').dataset.k);
      if (c) guarded(() => cutNow([c]));
      return;
    }
    const t = e.target.closest('[data-t]');
    if (!t || !H.available) return;
    H.call('seek', { t: Math.max(0, parseFloat(t.dataset.t) - 1.5) }).catch(err => log('Seek: ' + err.message, 'log-amber'));
  });
  $('fl-filter').addEventListener('change', renderFillers);
  $('fl-kind').addEventListener('change', renderFillers);
  let searchTimer = null;
  $('fl-search').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(renderFillers, 150); });
  function setShown(on) {
    if (!S.flo) S.flo = {};
    flShown.forEach(c => { S.flo[c.key] = on; });
    saveFlo(); renderFillers(); replan();
    log((on ? 'Ticked ' : 'Unticked ') + flShown.length + ' shown item(s).', 'log-blue');
  }
  $('btn-fl-all').addEventListener('click', () => setShown(true));
  $('btn-fl-none').addEventListener('click', () => setShown(false));
  $('btn-fl-reset').addEventListener('click', () => { S.flo = {}; saveFlo(); renderFillers(); replan(); });
  $('btn-fl-cutnow').addEventListener('click', () => guarded(async () => {
    requireLicense();
    await refreshLive();
    const list = fillerCands().filter(c => c.on && !c.action && liveRange(c));
    const review = TELE ? fillerReview() : null;
    await cutNow(list);
    if (TELE) { TELE.add('fillers', { kinds: review, how: 'cutnow' }); S.lastRunAt = Date.now(); }
  }));
  $('btn-fl-undo').addEventListener('click', () => guarded(undoLastCut));
  $('btn-fl-refresh').addEventListener('click', () => guarded(async () => { await refreshInfo(true); await refreshFillers(); }));
  document.querySelector('.tab[data-tab=fillers]').addEventListener('click', () => { if (!S.running) refreshFillers(); });
  document.querySelector('.tab[data-tab=captions]').addEventListener('click', () => updateSubtitleStatus());
  ['cp-model', 'cp-vocab'].forEach(id => $(id).addEventListener('change', () => updateSubtitleStatus()));

  $('btn-export-srt').addEventListener('click', () => guarded(async () => {
    requireLicense();
    await refreshInfo(true);
    await ensureSubtitles();
    const base = (S.info ? S.info.name : 'transcript').replace(/[\\/:*?"<>|]/g, '_');
    let dir = M.path.join(M.os.homedir(), 'Desktop');
    try { const proj = await H.evalRaw('app.project.path'); if (proj) dir = M.path.dirname(proj); } catch (e) {}
    try {
      const r = window.cep.fs.showOpenDialogEx(false, true, 'Choose a folder for the subtitle file', dir);
      if (r && r.data && r.data.length) dir = r.data[0];
      else if (r && r.err === 0 && (!r.data || !r.data.length)) return;     // cancelled
    } catch (e) {}
    saveSubtitleFiles(dir, null, base);
  }));

  // ════════════════════════════════════════════════════════════════
  //  Retake: redo a line in the speaker's own (cloned) voice
  // ════════════════════════════════════════════════════════════════
  const RT = window.RETAKE;
  S.rt = { line: null, takes: [], worker: null, found: null, used: -1 };
  const tc = s => { const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + (x < 10 ? '0' : '') + x.toFixed(1); };
  const fileUrl = p => 'file:///' + encodeURI(String(p).replace(/\\/g, '/')).replace(/#/g, '%23');

  // ── what's installed (conda environments + a LatentSync folder) ──
  function rtEnvList() {
    const home = M.os.homedir(), out = [];
    try { M.readText(M.path.join(home, '.conda', 'environments.txt')).split(/\r?\n/).forEach(l => { if (l.trim()) out.push(l.trim()); }); } catch (e) {}
    ['miniconda3', 'anaconda3', 'miniforge3', 'mambaforge'].forEach(d => {
      const envs = M.path.join(home, d, 'envs');
      try { M.fs.readdirSync(envs).forEach(n => out.push(M.path.join(envs, n))); } catch (e) {}
    });
    return Array.from(new Set(out));
  }
  function rtDetect(force) {
    if (S.rt.found && !force) return S.rt.found;
    if (!M) { $('rt-engines').textContent = $('rt-lips-status').textContent = 'needs Premiere'; return { engines: {}, lips: null }; }
    const ex = p => M.exists(p), found = { engines: {}, lips: null };
    const envs = rtEnvList();
    RT.ENGINES.forEach(en => {
      const own = en.id === 'qwen3' ? $('set-rt-python').value.trim() : '';
      found.engines[en.id] = own && ex(own) ? own : RT.findEngine(en, envs, ex);
    });
    const roots = [$('set-rt-latentsync').value.trim(), M.path.join(M.os.homedir(), 'LatentSync'), M.path.join(M.os.homedir(), 'models', 'latentsync')];
    for (let c = 67; c <= 90; c++) { const d = String.fromCharCode(c) + ':\\'; roots.push(d + 'models\\latentsync', d + 'LatentSync'); }
    found.lips = RT.findLatentSync(roots, ex);
    S.rt.found = found;
    const sel = $('rt-engine'), keep = S.cfg.fields['rt-engine'] || 'qwen3';
    sel.innerHTML = '';
    RT.ENGINES.forEach(en => {
      const o = document.createElement('option');
      o.value = en.id; o.textContent = en.name + (found.engines[en.id] ? '' : ' (not found)'); o.disabled = !found.engines[en.id];
      sel.appendChild(o);
    });
    sel.value = found.engines[keep] ? keep : (RT.ENGINES.find(e => found.engines[e.id]) || RT.ENGINES[0]).id;
    $('rt-engines').textContent = RT.ENGINES.map(en => en.name + ': ' + (found.engines[en.id] || 'not found — install it in a conda env named "' + en.envs[0] + '"')).join(' · ');
    $('rt-lips-status').textContent = found.lips ? 'ready (' + found.lips.root + ')' : 'not installed — run tools\\install_latentsync.ps1 on a LatentSync clone';
    rtPicHint();
    return found;
  }

  // ── the voice worker: one Python process, model loaded once ──
  function rtWorker() {
    const w = S.rt.worker;
    const py = rtDetect().engines[$('rt-engine').value];
    if (!py) throw new Error('No voice engine found. Install Qwen3-TTS (Settings → Retake shows where it looks).');
    if (w && w.alive && w.py === py) return w;
    if (w) rtStopWorker();
    const ff = ensureTools();
    if (!ff || !ff.ffmpeg) { const e = new Error('ffmpeg not found'); e.code = 'NO_FFMPEG'; throw e; }
    const cp = window.cep_node ? window.cep_node.require('child_process') : require('child_process');
    const script = M.path.join(H.extensionPath() || '.', 'tools', 'retake.py');
    const p = cp.spawn(py, ['-u', script, '--engine', $('rt-engine').value, '--ffmpeg', ff.ffmpeg], { windowsHide: true });
    const nw = { py, p, alive: true, seq: 1, pending: {}, buf: '', err: '', ready: null, isReady: false };
    nw.ready = new Promise((res, rej) => { nw._ready = () => { nw.isReady = true; clearTimeout(nw.startTimer); res(); }; nw._fail = rej; });
    nw.ready.catch(() => {});
    // Python that never gets as far as "ready" (broken env, antivirus scan):
    // give up instead of leaving the panel busy forever
    nw.startTimer = setTimeout(() => { if (!nw.isReady) { nw.err += ' | no answer within 90 s of starting'; try { p.kill(); } catch (e) {} } }, 90000);
    p.stdout.on('data', d => {
      nw.buf += d.toString();
      let i;
      while ((i = nw.buf.indexOf('\n')) >= 0) {
        const line = nw.buf.slice(0, i).trim(); nw.buf = nw.buf.slice(i + 1);
        if (!line) continue;
        let m; try { m = JSON.parse(line); } catch (e) { continue; }
        if (m.ready) { nw._ready(); continue; }
        const job = nw.pending[m.id];
        if (!job) continue;
        if (m.progress != null && m.ok === undefined) { if (job.onProgress) job.onProgress(m.progress, m.status); continue; }
        delete nw.pending[m.id];
        if (m.ok) job.resolve(m); else job.reject(new Error(m.error || 'voice engine failed'));
      }
    });
    p.stderr.on('data', d => { nw.err = (nw.err + d.toString()).slice(-6000); });
    const dead = code => {
      if (!nw.alive) return;
      nw.alive = false;
      const tail = nw.err.trim().split(/\r?\n/).filter(l => !/warn/i.test(l)).slice(-2).join(' | ');
      const e = new Error('The voice engine stopped (exit ' + code + ')' + (tail ? ': ' + tail : '.'));
      nw._fail(e);
      Object.keys(nw.pending).forEach(k => nw.pending[k].reject(e));
      nw.pending = {};
      if (S.rt.worker === nw) S.rt.worker = null;
    };
    p.on('exit', code => setTimeout(() => dead(code), 150));
    p.on('error', e => { nw.err += String(e); dead('?'); });
    S.rt.worker = nw;
    return nw;
  }
  async function rtSend(cmd, args, onProgress) {
    const w = rtWorker();
    await w.ready;
    const id = w.seq++;
    return new Promise((resolve, reject) => {
      w.pending[id] = { resolve, reject, onProgress };
      try { w.p.stdin.write(JSON.stringify(Object.assign({ id, cmd }, args)) + '\n'); }
      catch (e) { delete w.pending[id]; reject(e); }
    });
  }
  function rtStopWorker() {
    const w = S.rt.worker; S.rt.worker = null;
    if (!w) return;
    clearTimeout(w.startTimer);
    // whoever waits on it (start-up or a job) hears about it now, not never
    const e = new Error('Cancelled.');
    w.alive = false;
    try { w._fail(e); } catch (x) {}
    Object.keys(w.pending).forEach(k => w.pending[k].reject(e));
    w.pending = {};
    try { w.p.stdin.write(JSON.stringify({ id: 0, cmd: 'quit' }) + '\n'); } catch (e) {}
    setTimeout(() => { try { w.p.kill(); } catch (e) {} }, 3000);
  }
  window.addEventListener('beforeunload', rtStopWorker);

  // ── audio preview (one player for the whole tab) ──
  const rtAudio = new Audio();
  let rtPlaying = null;
  function rtPlay(btn, file) {
    if (rtPlaying === btn) { rtAudio.pause(); return; }
    if (rtPlaying) rtPlaying.classList.remove('playing');
    rtAudio.src = fileUrl(file);
    rtAudio.currentTime = 0;
    rtPlaying = btn; btn.classList.add('playing'); btn.innerHTML = '&#10073;&#10073;';
    rtAudio.play().catch(e => { log('Could not play ' + file + ': ' + e.message, 'log-amber'); rtAudio.onpause(); });
  }
  rtAudio.onpause = rtAudio.onended = () => { if (rtPlaying) { rtPlaying.classList.remove('playing'); rtPlaying.innerHTML = '&#9654;'; } rtPlaying = null; };

  // ── where retake media lives: next to the project (it's used by the project) ──
  async function rtDir() {
    let base = M.path.join(M.os.homedir(), 'Documents');
    try { const proj = await H.evalRaw('app.project.path'); if (proj) base = M.path.dirname(proj); } catch (e) {}
    const safe = ((S.info && S.info.name) || 'sequence').replace(/[\\/:*?"<>|]/g, '_');
    return M.ensureDir(M.path.join(base, 'MultiCut Retakes', safe));
  }
  // ── 1. the line: a selected clip or In/Out on one track ──
  // Only this track and ~45 s around the line are read and transcribed: the
  // voice is cloned from the same mic, the same moment, the same room.
  function rtTrackList() {
    const sel = $('rt-track'), keep = sel.value || (S.cfg.fields['rt-track'] != null ? String(S.cfg.fields['rt-track']) : '');
    const auds = S.info ? S.info.audio.filter(t => t.clips.length) : [];
    sel.innerHTML = '<option value="">From the selected clip</option>' + auds.map(t => '<option value="' + t.index + '">A' + (t.index + 1) + ' — ' + escH(speakerName(t.index)) + '</option>').join('');
    sel.value = auds.some(t => String(t.index) === keep) ? keep : '';
  }
  async function rtGrab() {
    const info = await refreshInfo(true);
    if (!info) throw new Error('Open a sequence in the timeline first.');
    rtTrackList();
    const sel = await H.call('retakeSelection', {});
    const fps = sel.fps || info.fps;
    const picked = $('rt-track').value === '' ? null : +$('rt-track').value;
    const auds = sel.clips.filter(c => c.kind === 'a');
    const track = picked != null ? picked : auds.length ? auds[0].track : null;
    if (track == null) throw new Error('Select the clip with the line on the speaker’s track (or mark In/Out and pick the track below), then click Use selection.');
    let a, b;
    if (sel.set) { a = sel['in']; b = sel.out; }
    else {
      const mine = auds.filter(c => c.track === track);
      if (!mine.length) throw new Error('Select the clip with the line on A' + (track + 1) + ', or mark In and Out around it.');
      a = Math.min.apply(null, mine.map(c => c.start)); b = Math.max.apply(null, mine.map(c => c.end));
    }
    if (b - a < 0.3) throw new Error('That selection is too short to be a line.');
    if (b - a > 30) throw new Error('That selection is ' + Math.round(b - a) + ' s long — Retake is for a line or two (up to 30 s). Mark In/Out around just the line.');
    a = Math.round(a * fps) / fps; b = Math.round(b * fps) / fps;
    ensureTools();
    const clips = (await collectSources(info)).filter(v => v.track === track);
    const pieces = RT.sourcePieces(clips, track, a, b);
    if (!RT.covered(pieces, b - a)) throw new Error('A' + (track + 1) + ' has a gap inside the selection — pick a part where its clip runs the whole way.');
    // the surroundings: up to 45 s each side, as far as this track has audio
    const r0 = Math.max(0, a - 45), r1 = Math.min(info.end, b + 45);
    status('Retake: listening around the line…', 'running');
    const prep = await rtSend('prepare', { region: { pieces: RT.sourcePieces(clips, track, r0, r1), len: r1 - r0 }, span: [a - r0, b - r0],
      lang: $('tr-lang').value === 'auto' ? '' : $('tr-lang').value }, (f, msg) => { progress(f); status('Retake: ' + msg + '…', 'running'); });
    const sp = prep.speech ? [Math.max(0, prep.speech[0] - (a - r0)), Math.min(b - a, prep.speech[1] - (a - r0))] : [0.05, Math.max(0.1, b - a - 0.05)];
    const refs = (prep.refs || []).map(r => ({ start: r0 + r.start, end: r0 + r.end, text: r.text }));
    // a pause after the line a longer take may run into (up to 3 s, where the clip goes on)
    let after = Math.max(0, Math.min(3, prep.after == null ? 0 : prep.after));
    while (after > 0.05 && !RT.covered(RT.sourcePieces(clips, track, b, b + after), after)) after -= 0.25;
    const line = { spk: String(track), start: a, end: b, fps, seqId: info.id, clips, pieces, speech: sp, text: prep.text || '',
      refs, ref: refs.length ? { start: refs[0].start, end: refs[refs.length - 1].end, text: refs.map(r => r.text).join(' ') } : null,
      tone: (prep.tone || []).map(g => ({ start: r0 + g.start, end: r0 + g.end })), quiet: !!prep.quiet, after: Math.max(0, after) };
    line.pic = RT.picture(info, S.cfg.cams, line.spk, line);
    S.rt.line = line; S.rt.takes = []; S.rt.used = -1;
    $('rt-text').value = line.text;
    rtRenderLine(); rtRenderTakes(); rtPicHint();
    status(line.ref ? 'Type the new words, then Generate takes.' : 'Not enough of this voice nearby to clone it.', line.ref ? 'done' : 'error');
    log('Line: A' + (track + 1) + ' (' + speakerName(track) + ') at ' + tc(a) + ' — "' + line.text + '"; voice learned from ' + refs.length + ' nearby phrase(s).', 'log-blue',
      'Retake source at ' + tc(a) + (line.ref ? '' : ' (no voice reference)'));
  }
  function rtRenderLine() {
    const L = S.rt.line;
    $('rt-line').style.display = L ? '' : 'none';
    $('rt-line-badge').textContent = L ? 'A' + (+L.spk + 1) : 'none';
    $('btn-rt-gen').disabled = !L || !L.ref;
    if (!L) return;
    $('rt-who').textContent = 'A' + (+L.spk + 1) + ' · ' + speakerName(L.spk);
    $('rt-when').textContent = tc(L.start) + ' – ' + tc(L.end) + '  (' + (L.end - L.start).toFixed(1) + ' s)';
    $('rt-old').textContent = '“' + (L.text || 'no words heard') + '”';
    const warn = [];
    if (!L.ref) warn.push('Not enough of this voice in the 45 s around the line to learn it from (needs about 3 s of clear speech).');
    if (L.quiet) warn.push('This line is much quieter than what A' + (+L.spk + 1) + ' usually hears — it may be someone else picked up by this mic. Select the line on the speaker’s own track.');
    if (!L.tone.length) warn.push('No quiet moment nearby to take room tone from: the gap around the new words will be silent.');
    $('rt-warn').textContent = warn.join(' ');
    $('rt-ref').textContent = L.ref ? 'Voice learned from ' + L.refs.length + ' nearby phrase' + (L.refs.length > 1 ? 's' : '') + ' (' +
      L.refs.reduce((x, r) => x + r.end - r.start, 0).toFixed(1) + ' s): “' + L.ref.text.slice(0, 90) + (L.ref.text.length > 90 ? '…' : '') + '”' : '';
  }
  function rtRenderTakes() {
    const box = $('rt-takes'); box.innerHTML = '';
    const T = S.rt.takes, best = RT.bestTake(T);
    $('rt-gen-hint').textContent = T.length ? 'Again adds more takes below.' : '';
    $('btn-rt-gen').textContent = T.length ? 'More takes' : 'Generate takes';
    T.forEach((t, i) => {
      const row = document.createElement('div');
      row.className = 'rt-take' + (i === best && T.length > 1 ? ' best' : '') + (i === S.rt.used ? ' used' : '');
      const play = document.createElement('button'); play.className = 'rt-play'; play.innerHTML = '&#9654;'; play.title = 'Play this take (with the room tone around it)';
      play.addEventListener('click', () => rtPlay(play, t.file));
      const name = document.createElement('span'); name.className = 'rt-name'; name.textContent = 'Take ' + (i + 1);
      const meta = document.createElement('span'); meta.className = 'rt-meta';
      const note = RT.fitNote(t);
      meta.innerHTML = '<b>' + t.len.toFixed(1) + ' s</b> · ' + (t.fits ? note : '<span class="rt-bad">' + note + '</span>') +
        (t.match != null ? ' · voice ' + Math.round(t.match * 100) + '%' : '') +
        (i === best && T.length > 1 ? ' <span class="rt-star">★ closest</span>' : '') +
        (t.text !== S.rt.line.text && T.some(x => x.text !== t.text) ? '<br>“' + escH(t.text) + '”' : '');
      const use = document.createElement('button'); use.className = 'btn btn-sm ' + (i === best ? 'btn-primary' : 'btn-ghost'); use.textContent = i === S.rt.used ? 'Used' : 'Use';
      use.disabled = !t.fits || S.rt.used >= 0;
      use.title = t.fits ? 'Put this take on the timeline' : 'Too long for the gap: shorten the words, or mark a wider In/Out';
      use.addEventListener('click', () => guarded(() => rtUse(i)));
      row.append(play, name, meta, use);
      box.appendChild(row);
    });
  }

  // ── 2. takes ──
  async function rtGenerate() {
    requireLicense();
    const L = S.rt.line;
    if (!L) throw new Error('Grab a line first (step 1).');
    if (!L.ref) throw new Error('Not enough clean speech of ' + speakerName(L.spk) + ' to learn the voice.');
    const text = $('rt-text').value.trim();
    if (!text) throw new Error('Type the new words first.');
    if (S.info && S.info.id !== L.seqId) throw new Error('The open sequence changed: grab the line again.');
    const track = +L.spk, clips = L.clips;
    const piece = (a, b) => ({ pieces: RT.sourcePieces(clips, track, a, b), len: b - a });
    // the reference phrases back to back, a short pause between them
    let at = 0;
    const refPieces = [];
    L.refs.forEach(r => { RT.sourcePieces(clips, track, r.start, r.end).forEach(p => refPieces.push(Object.assign(p, { at: at + p.at }))); at += r.end - r.start + 0.3; });
    const job = {
      text, lang: $('tr-lang').value === 'auto' ? '' : $('tr-lang').value,
      n: parseInt(segVal('rt-n'), 10) || 3, variety: sv('rt-variety'), maxRate: 1 + sv('rt-maxrate'),
      ref: { pieces: refPieces, len: at, text: L.ref.text },
      orig: piece(L.start, L.end + L.after), spanLen: L.end - L.start, fps: L.fps, speech: L.speech,
      tone: L.tone.map(g => piece(g.start, g.end)).filter(x => RT.covered(x.pieces, x.len)),
      outDir: await rtDir()
    };
    status('Retake: starting the voice engine…', 'running');
    const t0 = Date.now();
    const r = await rtSend('takes', job, (f, msg) => { progress(f); status('Retake: ' + msg + '…', 'running'); });
    r.takes.forEach(t => { t.text = text; S.rt.takes.push(t); });
    rtRenderTakes();
    const ok = r.takes.filter(t => t.fits).length;
    log('Retake: ' + r.takes.length + ' take(s) in ' + Math.round((Date.now() - t0) / 1000) + ' s' + (ok < r.takes.length ? ' — ' + (r.takes.length - ok) + ' too long for the gap (shorten the words or widen In/Out)' : '') + '.', ok ? 'log-green' : 'log-amber');
    status('Listen to the takes, then Use the best one.', 'done');
  }
  async function rtOriginal(btn) {
    const L = S.rt.line;
    if (!L) return;
    if (!L.origFile) {
      btn.disabled = true;
      try {
        const out = M.path.join(M.ensureDir(M.path.join(M.CACHE_DIR, 'retake')), 'orig_' + Date.now() + '.wav');
        await rtSend('original', { pieces: L.pieces, len: L.end - L.start, out });
        L.origFile = out;
      } catch (e) { log('Original: ' + e.message, 'log-red'); return; }
      finally { btn.disabled = false; }
    }
    rtPlay(btn, L.origFile);
  }

  // ── 3. picture ──
  // seconds of LatentSync per second of video (learned; ~43 on a 5090 with 4K footage)
  const lipsSecs = len => 20 + len * (S.cfg.perf && S.cfg.perf.lips || 45);
  function rtPicChoice() {
    const L = S.rt.line, lips = S.rt.found && S.rt.found.lips;
    if (!L || !$('rt-lips').checked) return { mode: 'none', why: '' };
    const p = L.pic || { kind: 'none' }, cam = p.track != null ? 'V' + (p.track + 1) : '';
    if (p.kind === 'none') return { mode: 'none', error: 'No video over this line — only the audio changes.', soft: true };
    if (p.kind === 'nested') return { mode: 'none', error: 'The camera here is a nested sequence: lip sync needs the camera clip itself.' };
    if (!p.whole) return { mode: 'none', error: 'The clip on screen (' + cam + ') changes during the line: lip sync needs one clip over the whole line.' };
    if (!lips) return { mode: 'none', error: 'Lip sync isn’t installed (Settings → Retake).' };
    return { mode: 'lips', track: p.track, why: 'Re-syncs the face on ' + cam + ' (the clip on top), ' + fmtLeft(lipsSecs(L.end - L.start)) + '.' +
      (p.kind === 'other' ? ' Careful: the Cameras tab says someone else is on ' + cam + '.' : p.kind === 'wide' ? ' Wide shot: it syncs the biggest face.' : '') };
  }
  function rtPicHint() {
    const c = rtPicChoice();
    $('rt-pic-hint').textContent = !$('rt-lips').checked ? 'Only the audio changes.' : S.rt.line ? (c.error || c.why || '') : 'Pick a line first.';
    $('rt-pic-hint').style.color = c.error && !c.soft ? 'var(--yellow)' : '';
  }

  // ── use a take ──
  async function rtUse(k) {
    requireLicense();
    const L = S.rt.line, t = S.rt.takes[k];
    if (!L || !t) return;
    await refreshInfo(true);
    if (!S.info || S.info.id !== L.seqId) throw new Error('The open sequence changed: open the one with this line again.');
    L.pic = RT.picture(S.info, S.cfg.cams, L.spk, L);
    const pic = rtPicChoice();
    if (pic.error && !pic.soft) throw new Error(pic.error);
    if (pic.error) log(pic.error + ' Audio only this time.', 'log-amber');
    const name = speakerName(L.spk), end = L.start + (t.spanLen || (L.end - L.start)), items = [{ kind: 'a', track: +L.spk, path: t.file, name: 'Retake ' + name + ' ' + tc(L.start) }];
    // the picture
    if (pic.mode === 'lips') {
      const L2 = S.rt.found.lips, vt = S.info.video.find(v => v.index === pic.track);
      const vp = RT.videoPieces(vt, L.start, end);
      if (!RT.covered(vp, end - L.start)) throw new Error('The camera clip doesn’t cover the whole line.');
      // free the voice model's memory for LatentSync
      if (S.rt.worker && S.rt.worker.alive) { try { await rtSend('unload', {}); } catch (e) {} }
      const mp4 = t.file.replace(/\.wav$/i, '_lips.mp4'), jobFile = mp4.replace(/\.mp4$/, '.json');
      M.writeText(jobFile, JSON.stringify({ root: L2.root, ffmpeg: ensureTools().ffmpeg, video: vp, len: end - L.start, fps: L.fps,
        audio: t.file, out: mp4, steps: 20, guidance: 1.5 }));
      status('Retake: lip sync — loading…', 'running');
      const t0 = Date.now();
      let err = '';
      await M.run(L2.python, ['-u', M.path.join(H.extensionPath() || '.', 'tools', 'lipsync.py'), jobFile], {
        onLine: l => {
          const m = /^PROGRESS ([\d.]+) (.*)$/.exec(l);
          if (m) { progress(+m[1]); status('Retake: ' + m[2] + '…', 'running'); }
          else if (/^ERROR /.test(l)) err = l.slice(6);
        }, onSpawn: p => { S.rt.lipsProc = p; }
      }).catch(e => { throw new Error('Lip sync failed: ' + (err || e.message)); });
      if (!M.exists(mp4)) throw new Error('Lip sync failed: ' + (err || 'no video written'));
      const took = (Date.now() - t0) / 1000;
      learnRate('lips', null, Math.max(1, took - 20) / Math.max(0.5, end - L.start));
      log('Retake: lips synced in ' + Math.round(took) + ' s.', 'log-green');
      items.push({ kind: 'v', track: pic.track, path: mp4, name: 'Retake lips ' + name + ' ' + tc(L.start) });
    }
    status('Retake: placing on the timeline…', 'running');
    const undo = await H.call('undoIndex', {});
    const r = await H.call('retakePlace', { seqId: L.seqId, fps: L.fps, start: L.start, end, items, cams: null,
      marker: $('rt-marker').checked ? { name: 'Retake: ' + t.text.slice(0, 60), comment: 'Was: ' + L.text + '\nNow: ' + t.text } : null });
    const after = await H.call('undoIndex', {});
    if (!r.items || !r.items[0] || !r.items[0].ok)
      throw new Error('Premiere couldn’t place the take on ' + name + '’s track' + (r.failed.length ? ' (' + r.failed.join('; ') + ')' : '') + '. Nothing else was changed.');
    S.rt.used = k;
    // the transcript now says the new words (timed across the take)
    if (S.subtitles) {
      const keep = S.subtitles.words.filter(w => !(String(w.spk) === String(L.spk) && w.e > L.start && w.s < end));
      const nw = t.text.split(/\s+/).filter(Boolean), a0 = L.start + t.at, step = t.len / Math.max(1, nw.length);
      // unsure: the new words are never used as a voice reference (the audio
      // analysis still points at the old media under them)
      nw.forEach((w, i) => keep.push({ s: a0 + i * step, e: a0 + (i + 0.9) * step, w, spk: String(L.spk), p: 1, unsure: true, retake: true }));
      S.subtitles.words = keep.sort((x, y) => x.s - y.s);
    }
    // this edit is ours and the words are patched: keep the caches (re-reading
    // every touched track would mean minutes of transcription per retake)
    try {
      await refreshInfo(true);
      if (S.subtitles && S.subtitles.seqId === S.info.id) S.subtitles.sig = subtitleSig();
      [S.analysis, S.subAnalysis].forEach(A => { if (A && A.seqId === S.info.id && A.layout) items.forEach(it => { if (it.kind === 'a') A.layout[it.track] = trackLayout(S.info, it.track); }); });
    } catch (e) {}
    rtHistAdd({ seqId: L.seqId, start: L.start, end, spk: L.spk, old: L.text, text: t.text, undo, after, when: Date.now(), lips: pic.mode });
    rtRenderTakes();
    (r.notes || []).forEach(n => log('Retake: ' + n, 'log-amber'));
    if (r.failed && r.failed.length) log('Retake: not carried over to the new clip(s): ' + r.failed.join(', ') + ' — copy them with Paste Attributes.', 'log-amber');
    log('Retake used: ' + name + ' at ' + tc(L.start) + ' — "' + t.text + '" (' + r.placed + ' clip(s)' + (r.effects ? ', ' + r.effects + ' effect(s) carried over' : '') +
        (pic.mode === 'lips' ? ', lips synced' : '') + (t.extended > 0.05 ? ', ran ' + t.extended.toFixed(1) + ' s into the pause after' : '') + ').', 'log-green',
      'Retake placed at ' + tc(L.start) + ' (' + r.placed + ' clips)');
    if (pic.mode === 'lips') log('Retake: Lumetri and Motion were copied to the lip-synced clip. A LUT set on the camera footage itself (Modify → Color → Input LUT) can’t be copied by a script: set it on the retake clip too if this camera uses one.', 'log-blue');
    status('Retake placed. Undo retake (below) puts the original back.', 'done');
    try { await H.call('seek', { t: Math.max(0, L.start - 1) }); } catch (e) {}
  }

  // ── history / undo ──
  const RT_HIST = () => LS_KEY + '.retakes.' + ((S.info && S.info.id) || '');
  function rtHist() { try { return JSON.parse(localStorage.getItem(RT_HIST())) || []; } catch (e) { return []; } }
  function rtHistSave(h) { try { localStorage.setItem(RT_HIST(), JSON.stringify(h.slice(-50))); } catch (e) {} rtRenderHist(); }
  function rtHistAdd(e) { const h = rtHist(); h.push(e); rtHistSave(h); }
  function rtRenderHist() {
    const h = rtHist(), box = $('rt-hist');
    $('rt-hist-wrap').style.display = h.length ? '' : 'none';
    box.innerHTML = '';
    h.slice().reverse().forEach((e, ri) => {
      const row = document.createElement('div'); row.className = 'rt-hist-row';
      const when = document.createElement('span'); when.className = 'rt-when'; when.textContent = tc(e.start);
      const who = document.createElement('b'); who.textContent = speakerName(e.spk);
      const txt = document.createElement('span'); txt.className = 'rt-hist-text'; txt.textContent = '“' + e.text + '”'; txt.title = 'Was: ' + e.old + '\nNow: ' + e.text;
      const go = document.createElement('button'); go.className = 'btn btn-ghost btn-xs'; go.textContent = 'Go to';
      go.addEventListener('click', () => H.call('seek', { t: e.start }).catch(() => {}));
      row.append(when, who, txt, go);
      if (ri === 0) {
        const un = document.createElement('button'); un.className = 'btn btn-ghost btn-xs'; un.textContent = 'Undo retake';
        un.addEventListener('click', () => guarded(() => rtUndo(e)));
        row.appendChild(un);
      }
      box.appendChild(row);
    });
  }
  async function rtUndo(e) {
    requireLicense();
    const now = await H.call('undoIndex', {});
    if (now > e.after && !window.confirm('You’ve edited the timeline since this retake. Undo retake also undoes those later edits. Go ahead?')) return;
    if (now < e.after) { log('This retake was already undone (or Premiere’s undo history moved on). Remove the clip by hand if it’s still there.', 'log-amber'); }
    else {
      const r = await H.call('undoTo', { to: e.undo });
      log('Retake undone (' + r.undone + ' step(s)): ' + speakerName(e.spk) + ' at ' + tc(e.start) + ' is the original again.', 'log-green');
    }
    rtHistSave(rtHist().filter(x => x.when !== e.when));
    if (S.rt.line && Math.abs(S.rt.line.start - e.start) < 0.01) { S.rt.used = -1; rtRenderTakes(); }
    S.subtitles = null;     // words went back to the old ones
  }

  $('btn-rt-grab').addEventListener('click', () => guarded(rtGrab));
  $('rt-track').addEventListener('change', () => { S.cfg.fields['rt-track'] = $('rt-track').value === '' ? null : +$('rt-track').value; saveCfg(); });
  $('rt-lips').addEventListener('change', rtPicHint);
  $('btn-rt-gen').addEventListener('click', () => guarded(rtGenerate));
  $('btn-rt-orig').addEventListener('click', e => rtOriginal(e.currentTarget));
  $('btn-rt-seek').addEventListener('click', () => { if (S.rt.line) H.call('seek', { t: S.rt.line.start }).catch(() => {}); });
  $('btn-rt-detect').addEventListener('click', () => { rtStopWorker(); rtDetect(true); log('Retake engines: ' + $('rt-engines').textContent + '. Lip sync: ' + $('rt-lips-status').textContent + '.', 'log-blue'); });
  $('rt-engine').addEventListener('change', () => { S.cfg.fields['rt-engine'] = $('rt-engine').value; saveCfg(); rtStopWorker(); });
  $('rt-text').addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); if (!$('btn-rt-gen').disabled) guarded(rtGenerate); } });
  document.querySelector('.tab[data-tab=retake]').addEventListener('click', () => { rtDetect(); rtRenderHist(); rtTrackList(); rtPicHint(); });
  document.querySelector('.tab[data-tab=settings]').addEventListener('click', () => rtDetect());

  // What can this PC run? GPU + CUDA for Whisper -> local is fast; no GPU ->
  // transcription runs on the CPU, many times slower.
  $('btn-auto-colors').addEventListener('click', () => autoColors());

  // ── Check this cut: sync + continuity against the original ──
  let lastCheck = null;
  const escH = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  async function checkCut() {
    status('Checking the cut\u2026 (reading both timelines)', 'running');
    const srcId = $('ck-src').value || null;
    const d = await H.call('timelineDump', { srcId });
    const sel = $('ck-src');
    sel.innerHTML = '<option value="">Find automatically</option>' + (d.candidates || []).map(c => '<option value="' + c.id + '">' + escH(c.name) + '</option>').join('');
    sel.value = srcId || '';
    if (!d.src) throw new Error('Couldn\u2019t find the original this was cut from \u2014 pick it under "Original" and check again.');
    const names = {};
    d.v.forEach((t, i) => { names['v' + i] = 'V' + (i + 1); });
    d.a.forEach((t, i) => { names['a' + i] = 'A' + (i + 1) + (S.cfg.mics && S.cfg.mics[i] && S.cfg.mics[i].name ? ' (' + S.cfg.mics[i].name + ')' : ''); });
    const r = TL.check(d, { names });
    // speech that went missing (needs a transcript of the original)
    const words = srcWords(d.srcId);
    if (words) {
      const F = D.findFillers(words, fillerOpts()), fset = new Set();
      F.forEach(f => { for (let i = f.i0; i <= f.i1; i++) fset.add(i); });
      r.lost = TL.lostSpeech(d, words, { isFiller: i => fset.has(i) });
    } else log('To also check for cut-off speech, transcribe "' + d.srcName + '" once (open it, Captions or Fillers \u2192 Analyze).', 'log-amber');
    lastCheck = { d, r, seqId: d.id };
    const items = TL.describe(r);
    const box = $('ck-results');
    box.innerHTML = items.length ? '' : '<div class="empty">All tracks in sync and the content runs in order.</div>';
    items.forEach((it, k) => {
      const row = document.createElement('div');
      row.className = 'ck-item ck-' + it.kind;
      row.innerHTML = '<span class="ck-text"></span><button class="btn btn-ghost btn-xs ck-go">Go</button>' +
        (it.kind === 'block' ? '<button class="btn btn-primary btn-xs ck-fix" title="Makes a copy of the sequence and removes this block from the copy (all tracks, ripple)">Remove on a copy</button>' : '') +
        (it.kind === 'lost' ? '<button class="btn btn-primary btn-xs ck-put" title="Makes a copy of the sequence and puts the missing part back there (all tracks; your clips, grades and edits stay)">Put back on a copy</button>' : '');
      row.querySelector('.ck-text').textContent = it.text;
      row.querySelector('.ck-go').addEventListener('click', () => H.call('seek', { t: it.at }).catch(() => {}));
      const fx = row.querySelector('.ck-fix');
      if (fx) fx.addEventListener('click', () => guarded(() => removeBlock(r.blocks.find(b => Math.abs(b.from - it.at) < 1e-6))));
      const pb = row.querySelector('.ck-put');
      if (pb) pb.addEventListener('click', () => guarded(() => putBack(r.lost.find(l => Math.abs(l.at - it.at) < 1e-6))));
      box.appendChild(row);
    });
    const nb = r.blocks.length, nd = r.desync.length, nl = (r.lost || []).length;
    log('Check "' + d.name + '" against "' + d.srcName + '": ' + (nb || nd ? nb + ' inserted block(s), ' + nd + ' out-of-sync stretch(es)' : 'in sync, content in order') +
        (nl ? '; ' + nl + ' place(s) where speech is cut (cuts you made yourself show up too \u2014 put back only the ones you didn\u2019t mean)' : '') +
        (r.moves.length ? '; ' + r.moves.length + ' jump(s) to another part (fine if you moved sections on purpose)' : '') + '.', nb || nd ? 'log-amber' : 'log-green',
      'Timeline check: ' + nb + ' inserted blocks, ' + nd + ' sync issues, ' + nl + ' missing speech spans, ' + r.moves.length + ' jumps');
    status('Check done', '');
  }
  // the block's edges, snapped to the real clip edges there
  function snapEdge(d, t) {
    let best = t, bd = 0.4;
    d.v.concat(d.a).forEach(tr => tr.forEach(c => [c[0], c[1]].forEach(e => { if (Math.abs(e - t) < bd) { bd = Math.abs(e - t); best = e; } })));
    return best;
  }
  async function removeBlock(b) {
    requireLicense();
    if (!lastCheck || !b) return;
    const info = await refreshInfo(true);
    if (!info || info.id !== lastCheck.seqId) throw new Error('Open the sequence you checked first.');
    const d = lastCheck.d, fps = d.fps || info.fps;
    const s = snapEdge(d, b.from), e = snapEdge(d, b.to);
    const copy = await H.call('cloneSeq', { suffix: ' (fixed)' });
    await new Promise(r => setTimeout(r, 1200));
    const res = await H.call('extract', { frames: [[Math.round(s * fps), Math.round(e * fps)]] });
    log('Removed ' + res.removed.toFixed(2) + ' s (' + TL.tc(s) + '\u2013' + TL.tc(e) + ') from the copy "' + copy.name + '". Your sequence is unchanged. Checking the copy\u2026', 'log-green');
    await refreshInfo(true);
    $('ck-src').value = d.srcId || '';
    await checkCut();
  }
  // the original's transcript: the loaded one, else the newest cached one
  function srcWords(srcId) {
    if (!srcId) return null;
    if (S.transcript && S.transcript.seqId === srcId && !S.transcript.live && S.transcript.words) return S.transcript.words;
    try {
      const fs = window.cep_node ? window.cep_node.require('fs') : M.fs, pre = 'tr_' + srcId.replace(/[^a-z0-9-]/gi, '') + '_';
      const f = fs.readdirSync(M.CACHE_DIR).filter(x => x.indexOf(pre) === 0)
        .map(x => ({ x, t: fs.statSync(M.path.join(M.CACHE_DIR, x)).mtimeMs })).sort((p, q) => q.t - p.t)[0];
      if (f) return JSON.parse(M.readText(M.path.join(M.CACHE_DIR, f.x))).words || null;
    } catch (e) {}
    return null;
  }
  // Put missing original material back, on a copy. l: a lostSpeech item;
  // ranges: [[s, e]] original-time pieces to put back (default: all of it).
  // The last frame before the cut is replaced too, so there is always an
  // existing clip to carry the restored part (and its grade).
  async function putBack(l, ranges) {
    requireLicense();
    if (!lastCheck || !l) return;
    const info = await refreshInfo(true);
    if (!info || info.id !== lastCheck.seqId) throw new Error('Open the sequence you checked first.');
    const d = lastCheck.d, fps = d.fps || info.fps, fr = t => Math.round(t * fps) / fps, f1 = 1 / fps;
    const A = fr(l.at) - f1, A2 = fr(l.at2);
    const rs = (ranges || [[l.srcFrom, l.srcTo]]).map(([s, e]) => [fr(s), fr(e)]).filter(([s, e]) => e - s > f1 / 2);
    rs[0][0] -= f1;
    const len = rs.reduce((acc, [s, e]) => acc + (e - s), 0), net = len - (A2 - A);
    const nests = [], span = [];
    for (const kind of ['v', 'a']) {
      d[kind].forEach((tr, idx) => {
        const c = (tr || []).find(c => !c[5] && c[0] <= A + f1 / 4 && c[1] > A + f1 / 2);
        if (!c) return;
        const name = (kind === 'v' ? 'V' : 'A') + (idx + 1);
        const src = (d.src[kind][idx] || []).filter(x => !x[5] && !x[3]);
        const items = []; let off = 0;
        rs.forEach(([s, e]) => {
          src.forEach(x => {
            const lo = Math.max(s, x[0]), hi = Math.min(e, x[1]);
            if (hi - lo > f1 / 2) items.push({ path: x[4], m: x[2] + (lo - x[0]), len: hi - lo, off: off + (lo - s) });
          });
          off += e - s;
        });
        if (!items.length) throw new Error(name + ': the original has nothing there to put back.');
        if (!c[3]) {
          if (items.length > 1) throw new Error(name + ' is a plain clip and the missing part comes from several pieces \u2014 not supported yet.');
          span.push({ kind, idx, m: items[0].m });
          return;
        }
        const n = d.nests[c[4]] || {};
        let tt = n[kind] || []; if (tt.length && typeof tt[0][0] === 'number') tt = [tt];
        const nt = c[2] + (A - c[0]);
        const inner = Math.max(0, tt.findIndex(t => t.some(ic => ic[0] <= nt + 1e-3 && nt < ic[1])));
        nests.push({ node: c[4], kind, track: inner, items });
        span.push({ kind, idx, node: c[4] });
      });
    }
    status('Putting ' + len.toFixed(1) + ' s back on a copy\u2026', 'running');
    const copy = await H.call('cloneSeq', { suffix: ' (speech restored)' });
    await new Promise(r => setTimeout(r, 1200));
    const rep = await H.call('restoreSpan', { fps, at: A, at2: A2, len, net, nests, span });
    log('Put back ' + len.toFixed(2) + ' s at ' + TL.tc(l.at) + ' (' + rs.length + ' piece(s), ' + rep.pieces + ' placed in ' + rep.nests + ' nest(s), ' + rep.moved + ' later clip(s) moved) on the copy "' + copy.name + '". Your sequence is unchanged.' +
        (rep.failed.length ? ' Problems: ' + rep.failed.slice(0, 6).join('; ') : ''), rep.failed.length ? 'log-amber' : 'log-green');
    await refreshInfo(true);
    $('ck-src').value = d.srcId || '';
    await checkCut();
    return rep;
  }
  $('btn-check-cut').addEventListener('click', () => guarded(checkCut));
  $('btn-syscheck').addEventListener('click', () => guarded(async () => {
    status('Checking this PC\u2026', 'running');
    const r = ASR.sysCheck(H.extensionPath() || '.');
    const hw = (r.gpu ? r.gpu + ' (' + r.vram_gb + ' GB)' : 'no NVIDIA GPU') + ', ' + r.cores + ' CPU threads, ' + r.ram_gb + ' GB RAM';
    let verdict, cls = 'log-green';
    const gpuOk = r.gpu && r.vram_gb >= 4;
    if (gpuOk && r.gpu_engine) verdict = r.vram_gb >= 6 ? 'Runs locally, fast: about 1 minute per hour of audio.' : 'Runs locally on the GPU: use Fast quality (turbo); Best may run out of GPU memory.';
    else if (gpuOk) { verdict = 'NVIDIA GPU found \u2014 click Install GPU engine (one-time ' + '650 MB download) for about 10\u00d7 faster transcription. Until then it runs on the CPU.'; cls = 'log-amber'; }
    else if (!r.cpu_engine) { verdict = 'The speech engine is missing from the panel folder \u2014 reinstall MultiCut Pro.'; cls = 'log-red'; }
    else { verdict = 'No NVIDIA GPU: transcription runs on the CPU, roughly 5\u201320 minutes per hour of audio with Fast quality depending on the CPU. MultiCut Cloud is faster here.'; cls = 'log-amber'; }
    const signed = window.MCCloud && MCCloud.signedIn();
    const extra = signed ? '' : ' Cough detection runs in MultiCut Cloud (sign in under Account).';
    $('syscheck').textContent = hw + '. ' + verdict + extra;
    log('This PC: ' + hw + '. ' + verdict + extra, cls);
    if (!(gpuOk && r.gpu_engine) || r.vram_gb < 6) { $('cp-model').value = 'turbo'; $('tr-model').value = 'turbo'; S.cfg.fields['cp-model'] = S.cfg.fields['tr-model'] = 'turbo'; saveCfg(); log('Transcription quality set to Fast for this PC.', 'log-blue'); }
    updateGpuButton();
    status('Ready', '');
  }));

  // \u2500\u2500 NVIDIA engine (one-time download) \u2500\u2500
  function updateGpuButton() {
    const b = $('btn-gpu-engine'); if (!b || !window.ASR || !M) return;
    const have = ASR.gpuEngineInstalled(), nv = ASR.nvidia();
    b.style.display = nv ? '' : 'none';
    b.disabled = have;
    b.textContent = have ? 'GPU engine installed' : 'Install GPU engine (650 MB)';
  }
  $('btn-gpu-engine').addEventListener('click', () => guarded(async () => {
    await ASR.installGpuEngine(s => status('GPU engine: ' + s + '\u2026', 'running'), f => progress(f));
    S.asr = null; updateGpuButton();
    log('GPU engine installed \u2014 transcription now runs on ' + (ASR.nvidia() || {}).name + '.', 'log-green');
    status('Ready', '');
  }));

  // \u2500\u2500 MultiCut Cloud account \u2500\u2500
  function fmtHours(s) { return s >= 3600 ? (s / 3600).toFixed(1) + ' h' : Math.round(s / 60) + ' min'; }
  function showAccount(a) {
    const C = window.MCCloud, on = C && C.signedIn && C.signedIn();
    $('acct-out').style.display = on ? 'none' : '';
    $('acct-in').style.display = on ? '' : 'none';
    a = a || (C && C.cached && C.cached());
    const lic = licenseNow();
    $('acct-status').textContent = lic.text + (on && a && lic.allowed
      ? ' Cloud time left this month: ' + fmtHours(a.left_s) + ' of ' + fmtHours(a.quota_s) + '.' : '');
    $('btn-buy').style.display = lic.mode === 'licensed' || lic.mode === 'dev' || lic.mode === 'free' ? 'none' : '';
    $('license-banner').style.display = lic.allowed ? 'none' : '';
    $('license-banner-text').textContent = lic.text;
  }

  // \u2500\u2500 license (js/license.js decides; Analyze / preview are always free) \u2500\u2500
  function licenseNow() {
    try {
      if (devCopy()) return { mode: 'dev', allowed: true, text: 'Developer install — no license needed.' };
      if (window.MCLicense && window.MCLicense.FREE) return { mode: 'free', allowed: true, text: 'MultiCut Pro is free and open source.' };
      const C = window.MCCloud, L = window.MCLicense;
      if (L && C && C.licenseState && C.noteTrialStart) {
        const st = C.licenseState();
        if (!st || st.signedIn !== false) return L.evaluate(st);
        const now = Date.now(), key = LS_KEY + '.trial';
        const valid = t => Number.isFinite(t) && t > 0 && t <= now;
        let start = valid(st.trialStart) ? st.trialStart : null;
        try {
          const mirror = Number(localStorage.getItem(key));
          if (valid(mirror)) start = start === null ? mirror : Math.min(start, mirror);
          if (start !== null) localStorage.setItem(key, String(start));
        } catch (e) {}
        if (start !== null) C.noteTrialStart(start);
        return L.evaluate(Object.assign({}, st, { now, trialStart: start }));
      }
    } catch (e) {}
    return { mode: 'unavailable', allowed: false, text: 'License state is unavailable. Reopen MultiCut Pro or check Settings → Account.' };
  }
  function requireLicense() {
    const lic = licenseNow();
    if (!lic.allowed) {
      try { showAccount(); } catch (e) {}
      throw Object.assign(new Error(lic.text), { code: 'LICENSE_REQUIRED' });
    }
    if (lic.mode === 'trial' && lic.daysLeft <= 3) log(lic.text, 'log-amber');
  }
  function openUrl(u) {
    if (!u) { log('The store link isn’t set in this build yet.', 'log-amber'); return; }
    try { window.cep.util.openURLInDefaultBrowser(u); } catch (e) { log(u, 'log-blue'); }
  }
  $('btn-buy').addEventListener('click', () => openUrl(window.MCLicense && MCLicense.BUY_URL));
  $('btn-banner-buy').addEventListener('click', () => openUrl(window.MCLicense && MCLicense.BUY_URL));
  // keep the license confirmed (every 6 h while open) and say when a new version is out
  async function recheckLicense() {
    if (!window.MCCloud || !MCCloud.signedIn || !MCCloud.signedIn()) return;
    try { await MCCloud.me(); } catch (e) { if (e.code === 'inactive') log(e.message, 'log-amber'); }
    showAccount();
  }
  async function checkForUpdate() {
    try {
      const v = await MCCloud.latestVersion();
      const newer = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; };
      if (v && v.latest && newer(v.latest, PANEL_VERSION)) {
        log('MultiCut Pro ' + v.latest + ' is out' + (v.notes ? ': ' + v.notes : '') + ' \u2014 ' + (v.url || MCLicense.BUY_URL), 'log-blue');
        $('update-banner').style.display = ''; $('update-banner-text').textContent = 'MultiCut Pro ' + v.latest + ' is available.';
        $('btn-update').onclick = () => openUrl(v.url || MCLicense.BUY_URL);
      }
    } catch (e) { /* offline: try next launch */ }
  }
  if ((typeof __MC_DEV__ === 'undefined' || __MC_DEV__) && devCopy()) {
    $('acct-server').hidden = false;
    $('acct-server').style.display = '';
    $('acct-api').disabled = false;
  }
  $('btn-signin').addEventListener('click', () => guarded(async () => {
    const key = $('acct-key').value.trim();
    if (!key) throw new Error('Paste your license key first.');
    status('Signing in\u2026', 'running');
    const a = (typeof __MC_DEV__ === 'undefined' || __MC_DEV__) && devCopy()
      ? await MCCloud.signIn(key, $('acct-api').value.trim()) : await MCCloud.signIn(key);
    $('acct-key').value = '';
    S.asr = null; S.snd = null; showAccount(a);
    log('Signed in: ' + a.plan_name + '.', 'log-green');
    status('Ready', '');
  }));
  $('btn-signout').addEventListener('click', () => { MCCloud.signOut(); S.asr = null; S.snd = null; showAccount(); });
  $('btn-acct-refresh').addEventListener('click', () => guarded(async () => { showAccount(await MCCloud.me()); }));
  try { showAccount(); updateGpuButton(); } catch (e) { console.error(e); }
  setTimeout(() => { recheckLicense(); checkForUpdate(); }, 4000);
  setInterval(recheckLicense, 6 * 3600e3);

  $('btn-detect-ffmpeg').addEventListener('click', () => {
    S.tools = M && M.findFfmpeg(null);
    $('set-ffmpeg').value = S.tools ? S.tools.ffmpeg : '';
    S.cfg.fields['set-ffmpeg'] = $('set-ffmpeg').value; saveCfg();
    log(S.tools ? 'ffmpeg: ' + S.tools.ffmpeg : 'ffmpeg not found.', S.tools ? 'log-green' : 'log-red');
  });
  $('btn-detect-python').addEventListener('click', () => {
    log('Looking for Python with faster-whisper…', 'log-blue');
    setTimeout(() => {
      S.python = M && M.findPython(null);
      $('set-python').value = S.python || '';
      S.cfg.fields['set-python'] = $('set-python').value; saveCfg();
      log(S.python ? 'Python: ' + S.python : 'No Python with faster-whisper found (pip install faster-whisper).', S.python ? 'log-green' : 'log-red');
    }, 30);
  });

  function updateCacheSize() { if (M) $('cache-size').textContent = 'Audio cache: ' + M.cacheSizeMB().toFixed(0) + ' MB  (' + M.CACHE_DIR + ')'; }
  $('btn-clear-cache').addEventListener('click', () => {
    if (!M || S.running) return;
    const n = M.clearCache(); S.analysis = null; S.plan = null; S.transcript = null;
    updateCacheSize(); showPlan(); updateTranscriptStatus();
    log('Cleared ' + n + ' cached file(s).', 'log-blue');
  });

  // Duplicate media items that XML imports leave in "MultiCut Imports" and
  // nothing uses any more: removed so the project stays light to open.
  async function cleanupCopies(verbose) {
    requireLicense();
    let r = null;
    try { r = await H.call('cleanupImports', {}); } catch (e) { log('Cleanup of unused copies failed: ' + e.message, 'log-amber'); return; }
    if (r.removed) log('Removed ' + r.removed + ' unused duplicate media item(s) from "MultiCut Imports" (nothing used them).', 'log-blue');
    else if (verbose) log('No unused copies in "MultiCut Imports" (' + r.kept + ' still in use).', 'log-blue');
  }
  $('btn-cleanup').addEventListener('click', () => guarded(() => cleanupCopies(true)));

  $('btn-selftest').addEventListener('click', () => guarded(async () => {
    log('Self-test…', 'log-blue');
    log('Node: ' + (M ? 'ok' : 'MISSING') + ', CEP bridge: ' + (H.available ? 'ok' : 'MISSING'), M && H.available ? 'log-green' : 'log-red');
    try { const t = ensureTools(); log('ffmpeg: ' + t.ffmpeg, 'log-green'); } catch (e) { log(e.message, 'log-red'); }
    // speech: which engine a run would use, and (if its model is already
    // here) a real two-second transcription through it
    try {
      const sc = ASR.sysCheck(H.extensionPath() || '.');
      log('Speech engine files: CPU ' + (sc.cpu_engine ? 'ok' : 'MISSING') + ', GPU ' + (sc.gpu_engine ? 'installed' : sc.gpu ? 'not installed (Settings → Install GPU engine)' : 'n/a (no NVIDIA GPU)') +
          ', models: ' + (sc.models.length ? sc.models.join(', ') : 'none yet (downloaded on first use)'), sc.cpu_engine ? 'log-green' : 'log-red');
      S.asr = null;
      const eng = await speechEngine();
      if (eng.kind === 'cpp' && !sc.models.length) log('Speech test skipped: no model downloaded yet.', 'log-amber');
      else if (eng.kind === 'cloud') log('Speech test skipped: MultiCut Cloud is selected (a test would use your cloud time).', 'log-amber');
      else {
        const wav = M.path.join(M.ensureDir(M.CACHE_DIR), 'selftest.wav');
        try { M.fs.unlinkSync(wav); } catch (e) {}
        M.writeBeepWav(wav, { freq: 440, sec: 2, rate: 16000, db: -20 });
        const t0 = Date.now();
        await eng.transcribe(wav, { model: eng.kind === 'cpp' ? sc.models[0] : $('tr-model').value, language: 'en', device: $('set-device').value });
        log('Speech test: ' + eng.name + ' ran in ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s.', 'log-green');
      }
    } catch (e) { log('Speech engine: ' + e.message, 'log-red'); }
    const r = await H.call('selfTest', {});
    Object.keys(r).forEach(k => log('  ' + k + ': ' + r[k], 'log-amber'));
  }));

  // ── preset backup ──
  // Presets live in localStorage, which Premiere's CEP cache can wipe. Every preset write is also
  // copied to Documents\MultiCut Pro\presets.json, and any preset missing from storage is restored from it at start.
  const PRESET_BACKUP = (() => {
    try { return window.cep_node.require('path').join(window.cep_node.require('os').homedir(), 'Documents', 'MultiCut Pro', 'presets.json'); }
    catch (e) { return null; }
  })();
  let presetBackup = {};
  function writePresetKey(key, ps) {
    const raw = JSON.stringify(ps);
    try { localStorage.setItem(key, raw); } catch (e) {}
    presetBackup[key] = raw;
    try {
      const fs = window.cep_node.require('fs');
      fs.mkdirSync(window.cep_node.require('path').dirname(PRESET_BACKUP), { recursive: true });
      fs.writeFileSync(PRESET_BACKUP, JSON.stringify(presetBackup, null, 1));
    } catch (e) {}
  }
  // Merges back any preset name the browser storage lost. Runs before the first save so the backup isn't overwritten.
  function restorePresets() {
    try { presetBackup = JSON.parse(window.cep_node.require('fs').readFileSync(PRESET_BACKUP, 'utf8')) || {}; }
    catch (e) { presetBackup = {}; }
    let restored = 0;
    Object.keys(presetBackup).forEach(key => {
      let local = {}, saved = {};
      try { local = JSON.parse(localStorage.getItem(key)) || {}; } catch (e) {}
      try { saved = JSON.parse(presetBackup[key]) || {}; } catch (e) {}
      const missing = Object.keys(saved).filter(name => !(name in local));
      if (!missing.length) return;
      missing.forEach(name => { local[name] = saved[name]; });
      restored += missing.length;
      try { localStorage.setItem(key, JSON.stringify(local)); } catch (e) {}
    });
    return restored;
  }

  // ── presets (whole config minus sequence-specific maps) ──
  function presets() { try { return JSON.parse(localStorage.getItem(LS_KEY + '.presets')) || {}; } catch (e) { return {}; } }
  function fillPresets(sel) {
    const dd = $('preset-select'), ps = presets();
    dd.innerHTML = '<option value="">— Saved workflows —</option>';
    Object.keys(ps).forEach(n => { const o = document.createElement('option'); o.value = n; o.textContent = n; dd.appendChild(o); });
    if (sel) dd.value = sel;
  }
  // prompt() is unavailable in CEP panels, so naming happens inline.
  function showNameRow(on) {
    $('preset-name-row').style.display = on ? 'flex' : 'none';
    if (on) { $('preset-name').value = $('preset-select').value || ''; $('preset-name').focus(); $('preset-name').select(); }
  }
  function savePreset() {
    const name = $('preset-name').value.trim();
    if (!name) { $('preset-name').focus(); return; }
    const ps = presets();
    const existed = !!ps[name];
    ps[name] = JSON.parse(JSON.stringify(S.cfg));
    writePresetKey(LS_KEY + '.presets', ps);
    fillPresets(name);
    showNameRow(false);
    log((existed ? 'Updated' : 'Saved') + ' workflow "' + name + '" (steps + every tab’s settings).', 'log-green');
  }
  $('btn-save-preset').addEventListener('click', () => showNameRow($('preset-name-row').style.display === 'none'));
  $('btn-preset-ok').addEventListener('click', savePreset);
  $('btn-preset-cancel').addEventListener('click', () => showNameRow(false));
  $('preset-name').addEventListener('keydown', e => { if (e.key === 'Enter') savePreset(); if (e.key === 'Escape') showNameRow(false); });
  $('btn-del-preset').addEventListener('click', () => {
    const n = $('preset-select').value; if (!n) return;
    const ps = presets(); delete ps[n];
    log('Deleted preset "' + n + '".', 'log-blue');
    writePresetKey(LS_KEY + '.presets', ps);
    fillPresets();
  });
  $('preset-select').addEventListener('change', () => {
    const p = presets()[$('preset-select').value];
    if (!p) return;
    const seqId = S.cfg.seqId;
    const keepTab = S.cfg.activeTab, keepTool = S.cfg.lastTool;
    S.cfg = migrateCfg(Object.assign(JSON.parse(JSON.stringify(DEFAULT_CFG)), JSON.parse(JSON.stringify(p))));
    S.cfg.seqId = seqId; S.cfg.activeTab = keepTab; S.cfg.lastTool = keepTool;
    saveCfg();
    applyCfgToUI();
    log('Loaded workflow "' + $('preset-select').value + '".', 'log-blue');
  });
  // Put every control back to S.cfg (preset load, or settings restored after the test suite)
  function applyCfgToUI() {
    Object.keys(sliders).forEach(id => { if (S.cfg.sliders[id] != null) sliders[id].set(S.cfg.sliders[id]); else sliders[id].set(sliders[id].def); });
    document.querySelectorAll('.seg').forEach(seg => {
      const v = S.cfg.segs[seg.dataset.name];
      if (v != null) seg.querySelectorAll('.seg-btn').forEach(b => b.classList.toggle('active', b.dataset.val === String(v)));
    });
    syncSteps();
    Object.keys(S.cfg.fields || {}).forEach(id => {
      const el = $(id), v = S.cfg.fields[id];
      if (!el || v == null) return;
      if (el.type === 'checkbox') el.checked = !!v; else el.value = v;
    });
    S.tools = null; S.python = null; S.asr = null; S.snd = null;
    updateTranscriptStatus();
    buildTrackUI(); drawFreq(); renderFillers(); replan();
    syncSteps();
    document.querySelectorAll('.tab-preset').forEach(box => box._fill && box._fill());
  }

  // ── per-tab presets: only that tab's settings ──
  const SCOPES = {
    multicam: { prefixes: ['mc-'], cfg: ['mics', 'cams'], steps: [] },
    silence: { prefixes: ['sr-', 'zm-'], cfg: ['srTracks', 'protect', 'zmTracks'], steps: [] },
    fillers: { prefixes: ['fl-'], cfg: [], steps: [] },
    captions: { prefixes: ['cp-', 'tr-'], cfg: ['cpTracks'], steps: [] }
  };
  // review-list filters aren't settings: never part of a preset
  const NOT_PRESET = new Set(['fl-kind', 'fl-filter', 'fl-search']);
  const inScope = (sc, id) => !NOT_PRESET.has(id) && SCOPES[sc].prefixes.some(pf => id.indexOf(pf) === 0);
  // Built-in starting points, from what the popular tools document / recommend:
  // FireCut: -30 dBFS, 750 ms min silence, 250 ms padding each side ("loose" start);
  // AutoCut: 0.3-0.5 s min silence for YouTube-style edits; auto-editor: 0.2 s margin;
  // podcast guides: keep pauses (0.8-1 s); cameras: 3-8 s shots, AutoCut examples
  // use a 3 s minimum and a 10 s maximum before a cutaway.
  // Thresholds are left alone (they depend on the mics -- use Auto threshold).
  const BUILTIN = {
    silence: {
      'Podcast — natural pauses': { sliders: { 'sr-min': 0.8, 'sr-padbefore': 0.15, 'sr-padafter': 0.25, 'sr-minkeep': 0, 'sr-maxsil': 0 } },
      'Balanced': { sliders: { 'sr-min': 0.5, 'sr-padbefore': 0.1, 'sr-padafter': 0.2, 'sr-minkeep': 0, 'sr-maxsil': 0 } },
      'YouTube — tight jump cuts': { sliders: { 'sr-min': 0.3, 'sr-padbefore': 0.05, 'sr-padafter': 0.1, 'sr-minkeep': 0.15, 'sr-maxsil': 0 } },
      'Loose — long pauses only': { sliders: { 'sr-min': 1.5, 'sr-padbefore': 0.25, 'sr-padafter': 0.35, 'sr-minkeep': 0, 'sr-maxsil': 0 } }
    },
    multicam: {
      'Podcast — relaxed': { sliders: { 'mc-minshot': 3.5, 'mc-holdoff': 1.5, 'mc-react': 1.5, 'mc-smooth': 2, 'mc-cross': 2.5, 'mc-maxshot': 0, 'mc-widelen': 3, 'mc-reactafter': 12, 'mc-reactlen': 1.8 } },
      'Podcast — standard': { sliders: { 'mc-minshot': 2.5, 'mc-holdoff': 1, 'mc-react': 1, 'mc-smooth': 1.5, 'mc-cross': 2, 'mc-maxshot': 0, 'mc-widelen': 3, 'mc-reactafter': 8, 'mc-reactlen': 1.5 } },
      'Fast-paced / clips': { sliders: { 'mc-minshot': 1.2, 'mc-holdoff': 0.5, 'mc-react': 0.6, 'mc-smooth': 1, 'mc-cross': 1.5, 'mc-maxshot': 15, 'mc-widelen': 2, 'mc-reactafter': 4, 'mc-reactlen': 1.2 } }
    },
    fillers: {
      'Light — um / uh only': { fields: { 'fl-sounds': true, 'fl-youknow': false, 'fl-imean': false, 'fl-like': false, 'fl-repeats': false, 'fl-closegap': true }, sliders: { 'fl-pad': 0.03 } },
      'Standard': { fields: { 'fl-sounds': true, 'fl-youknow': true, 'fl-imean': true, 'fl-like': false, 'fl-repeats': true, 'fl-closegap': true }, sliders: { 'fl-pad': 0.03 } },
      'Thorough': { fields: { 'fl-sounds': true, 'fl-youknow': true, 'fl-imean': true, 'fl-like': true, 'fl-repeats': true, 'fl-closegap': true }, sliders: { 'fl-pad': 0.02 } }
    },
    captions: {
      'YouTube': { sliders: { 'cp-chars': 32, 'cp-dur': 4 }, segs: { 'cp-lines': '2' }, fields: { 'cp-upper': false } },
      'Broadcast (42 chars, 2 lines)': { sliders: { 'cp-chars': 42, 'cp-dur': 6 }, segs: { 'cp-lines': '2' }, fields: { 'cp-upper': false } },
      'Shorts / TikTok': { sliders: { 'cp-chars': 16, 'cp-dur': 1.5 }, segs: { 'cp-lines': '1' }, fields: { 'cp-upper': true } }
    }
  };
  // "MultiCut defaults" for a tab: the controls' built-in values
  const HTML_DEFAULTS = { segs: {}, fields: {} };
  function captureHtmlDefaults() {
    document.querySelectorAll('.seg').forEach(seg => { const a = seg.querySelector('.seg-btn.active'); if (a) HTML_DEFAULTS.segs[seg.dataset.name] = a.dataset.val; });
    FIELD_IDS.forEach(id => {
      const el = $(id); if (!el) return;
      if (el.type === 'checkbox') HTML_DEFAULTS.fields[id] = el.defaultChecked;
      else if (el.tagName === 'SELECT') { const o = Array.from(el.options).find(x => x.defaultSelected) || el.options[0]; HTML_DEFAULTS.fields[id] = o ? o.value : ''; }
      else HTML_DEFAULTS.fields[id] = el.defaultValue;
    });
  }
  function defaultsSnapshot(sc) {
    const snap = { sliders: {}, segs: {}, fields: {} };
    Object.keys(sliders).filter(id => inScope(sc, id)).forEach(id => { snap.sliders[id] = sliders[id].def; });
    Object.keys(HTML_DEFAULTS.segs).filter(n => inScope(sc, n)).forEach(n => { snap.segs[n] = HTML_DEFAULTS.segs[n]; });
    Object.keys(HTML_DEFAULTS.fields).filter(id => inScope(sc, id)).forEach(id => { snap.fields[id] = HTML_DEFAULTS.fields[id]; });
    return snap;
  }
  function scopeSnapshot(sc) {
    const snap = { sliders: {}, segs: {}, fields: {}, cfg: {}, steps: {} };
    Object.keys(sliders).filter(id => inScope(sc, id)).forEach(id => { snap.sliders[id] = parseFloat($(id).value); });
    document.querySelectorAll('.seg').forEach(seg => { if (inScope(sc, seg.dataset.name)) snap.segs[seg.dataset.name] = segVal(seg.dataset.name); });
    FIELD_IDS.filter(id => inScope(sc, id)).forEach(id => { const el = $(id); snap.fields[id] = el.type === 'checkbox' ? el.checked : el.value; });
    SCOPES[sc].cfg.forEach(k => { snap.cfg[k] = JSON.parse(JSON.stringify(S.cfg[k] == null ? null : S.cfg[k])); });
    SCOPES[sc].steps.forEach(k => { snap.steps[k] = !!S.cfg.steps[k]; });
    return snap;
  }
  function applySnapshot(snap) {
    Object.keys(snap.sliders || {}).forEach(id => { if (sliders[id]) sliders[id].set(snap.sliders[id]); });
    Object.keys(snap.segs || {}).forEach(name => {
      const v = snap.segs[name]; if (v == null) return;
      S.cfg.segs[name] = v;
      document.querySelectorAll('.seg[data-name="' + name + '"] .seg-btn').forEach(b => b.classList.toggle('active', b.dataset.val === String(v)));
    });
    SUBS.migrateExportFields(snap.fields);     // presets saved with the old single format
    Object.keys(snap.fields || {}).forEach(id => {
      const el = $(id), v = snap.fields[id]; if (!el || v == null) return;
      if (el.type === 'checkbox') el.checked = !!v; else el.value = v;
      S.cfg.fields[id] = v;
    });
    Object.keys(snap.cfg || {}).forEach(k => { S.cfg[k] = snap.cfg[k]; });
    Object.keys(snap.steps || {}).forEach(k => { S.cfg.steps[k] = snap.steps[k]; });
    saveCfg(); syncSteps(); buildTrackUI(); drawFreq(); renderFillers(); replan();
  }
  function buildTabPresets() {
    document.querySelectorAll('.tab-preset').forEach(box => {
      const sc = box.dataset.scope, key = LS_KEY + '.presets.' + sc;
      const read = () => { try { return JSON.parse(localStorage.getItem(key)) || {}; } catch (e) { return {}; } };
      const write = ps => writePresetKey(key, ps);
      box.innerHTML = '<select title="Presets for this tab only"></select>' +
        '<button class="icon-btn" title="Save this tab\'s settings as a preset">Save</button>' +
        '<button class="icon-btn" title="Delete selected preset">Delete</button>' +
        '<div class="name-row" style="display:none"><input type="text" placeholder="Preset name">' +
        '<button class="btn btn-primary btn-sm">Save</button><button class="btn btn-ghost btn-sm">Cancel</button></div>';
      const [sel, bSave, bDel] = box.querySelectorAll('select, .icon-btn');
      const row = box.querySelector('.name-row'), inp = row.querySelector('input');
      const [bOk, bCancel] = row.querySelectorAll('.btn');
      const BI = '\u2605 ';      // built-in preset names are prefixed in the value
      const builtins = () => Object.assign({ 'MultiCut defaults': defaultsSnapshot(sc) }, BUILTIN[sc] || {});
      const last = () => (S.cfg.lastPreset || {})[sc] || '';
      const remember = n => { S.cfg.lastPreset = S.cfg.lastPreset || {}; S.cfg.lastPreset[sc] = n; saveCfg(); };
      const fill = pick => {
        const ps = read();
        sel.innerHTML = '<option value="">\u2014 ' + PRESET_NAMES[sc] + ' presets \u2014</option>';
        const add = (parent, value, label) => { const o = document.createElement('option'); o.value = value; o.textContent = label; parent.appendChild(o); };
        const gb = document.createElement('optgroup'); gb.label = 'Built-in';
        Object.keys(builtins()).forEach(n => add(gb, BI + n, n)); sel.appendChild(gb);
        const names = Object.keys(ps);
        if (names.length) { const gu = document.createElement('optgroup'); gu.label = 'Yours'; names.forEach(n => add(gu, n, n)); sel.appendChild(gu); }
        const want = pick != null ? pick : last();
        sel.value = Array.from(sel.options).some(o => o.value === want) ? want : '';
      };
      box._fill = () => fill();
      const showRow = on => { row.style.display = on ? 'flex' : 'none'; if (on) { inp.value = sel.value.indexOf(BI) === 0 ? '' : (sel.value || ''); inp.focus(); inp.select(); } };
      const save = () => {
        const name = inp.value.trim(); if (!name) { inp.focus(); return; }
        const ps = read(); const existed = !!ps[name];
        ps[name] = scopeSnapshot(sc); write(ps); fill(name); remember(name); showRow(false);
        log((existed ? 'Updated ' : 'Saved ') + PRESET_NAMES[sc] + ' preset "' + name + '".', 'log-green');
      };
      bSave.addEventListener('click', () => showRow(row.style.display === 'none'));
      bOk.addEventListener('click', save);
      bCancel.addEventListener('click', () => showRow(false));
      inp.addEventListener('keydown', e => { if (e.key === 'Enter') save(); if (e.key === 'Escape') showRow(false); });
      bDel.addEventListener('click', () => {
        const n = sel.value; if (!n) return;
        if (n.indexOf(BI) === 0) { log('Built-in presets can\u2019t be deleted.', 'log-amber'); return; }
        const ps = read(); delete ps[n]; write(ps); if (last() === n) remember(''); fill(); log('Deleted ' + PRESET_NAMES[sc] + ' preset "' + n + '".', 'log-blue');
      });
      sel.addEventListener('change', () => {
        const v = sel.value;
        const snap = v.indexOf(BI) === 0 ? builtins()[v.slice(BI.length)] : read()[v];
        if (!snap) { remember(''); return; }
        applySnapshot(snap); remember(v);
        log('Loaded ' + PRESET_NAMES[sc] + ' preset "' + v.replace(BI, '') + '".', 'log-blue');
      });
      fill();
    });
  }

  // Simple shows the settings most people touch; Advanced shows everything
  // (elements marked .adv). Hidden settings keep their values.
  function applyMode(m) {
    S.cfg.mode = m === 'advanced' ? 'advanced' : 'simple';
    document.body.classList.toggle('mode-simple', S.cfg.mode === 'simple');
    $('mode-simple').classList.toggle('active', S.cfg.mode === 'simple');
    $('mode-advanced').classList.toggle('active', S.cfg.mode === 'advanced');
  }

  // ════════════════════════════════════════════════════════════════
  //  Boot
  // ════════════════════════════════════════════════════════════════
  async function boot() {
    S.cfg = loadCfg();
    showTelemetryAsk();
    captureHtmlDefaults();
    applyMode(S.cfg.mode || 'simple');
    $('mode-simple').addEventListener('click', () => { applyMode('simple'); saveCfg(); });
    $('mode-advanced').addEventListener('click', () => { applyMode('advanced'); saveCfg(); });
    const restoredPresets = restorePresets();
    if (restoredPresets) log('Restored ' + restoredPresets + ' preset(s) from ' + PRESET_BACKUP, 'log-green');
    buildSliders(); buildSegs(); bindFields(); fillPresets(); buildTabPresets(); updateEngineHint(); updateCurseHint();
    showTab(S.cfg.activeTab || 'workflow');
    const bridgeStatus = () => {
      const el = $('bridge-status'); if (!el) return;
      const on = !!(window.MCBridge && MCBridge.connected());
      el.textContent = on ? 'Connected \u2014 LUTs on your footage and Premiere transcripts carry into every cut.'
        : 'Not running \u2014 open Window \u2192 UXP Plugins \u2192 MultiCut Bridge (it can stay docked). Without it, cuts can lose footage LUTs and Premiere transcripts.';
      el.style.color = on ? 'var(--green)' : 'var(--yellow)';
    };
    bridgeStatus(); setInterval(bridgeStatus, 3000);
    $('btn-clear-logs').addEventListener('click', () => document.querySelectorAll('.tab-log, #log').forEach(el => { el.innerHTML = ''; }));
    drawFreq(); drawPreview();
    if (!M) log('Node.js unavailable — audio analysis disabled (are you viewing this outside Premiere?).', 'log-amber');
    if (!H.available) { log('Not running inside Premiere Pro — UI preview only.', 'log-amber'); buildTrackUI(); return; }
    H.onLog((fn, l) => log('  [' + fn + '] ' + l, 'log-amber'));
    const ok = await H.load();
    if (!ok) { log('Could not load script.jsx into Premiere. Reopen the panel.', 'log-red'); return; }
    log('Connected to Premiere.', 'log-green');
    // CEP's Node can be left without a working event loop (e.g. after the
    // page was reloaded from outside); audio decoding and transcription
    // would then hang silently -- say so plainly instead.
    if (M) {
      const alive = await new Promise(res => {
        // the same way real work runs (spawn + 'exit'): exec callbacks stop
        // after any reload even though spawn keeps working, so they'd cry wolf
        try {
          const win = M.os.platform() === 'win32';
          const p = window.cep_node.require('child_process').spawn(win ? 'cmd' : 'true', win ? ['/c', 'exit', '0'] : [], { windowsHide: true });
          p.on('exit', () => res(true)); p.on('error', () => res(false));
        } catch (e) { res(false); }
        setTimeout(() => res(false), 3000);
      });
      if (!alive) log('The panel’s background engine isn’t responding — save and restart Premiere before cutting.', 'log-red');
    }
    try { $('set-lowmem').checked = (await H.call('renderMode', {})).memory; } catch (e) {}
    $('set-lowmem').addEventListener('change', async () => {
      const r = await H.call('renderMode', { set: $('set-lowmem').checked ? 1 : 0 });
      $('set-lowmem').checked = r.memory;
      log(r.memory ? 'Low-memory playback on — Premiere will clear its frame cache as it plays.' : 'Low-memory playback off (Premiere back to performance caching).', 'log-blue');
    });
    await refreshInfo(false);
    H.onSequenceChange(async () => { if (!S.running) { await refreshInfo(true); refreshFillers(); } });
    refreshFillers();
  }
  // ════════════════════════════════════════════════════════════════
  //  Feedback: anonymous usage stats (opt-in) + problem reports
  // ════════════════════════════════════════════════════════════════
  const FB = window.MCFeedback;
  const nodeReq = window.cep_node ? window.cep_node.require : null;
  const PANEL_VERSION = (() => {
    try { return /ExtensionBundleVersion="([^"]+)"/.exec(M.readText(M.path.join(H.extensionPath() || '.', 'CSXS', 'manifest.xml')))[1]; } catch (e) { return '?'; }
  })();
  // choice controls only -- never text fields (vocab, names, paths)
  const isChoice = id => { const el = $(id); return !!el && (el.tagName === 'SELECT' || el.type === 'checkbox' || el.type === 'number' || el.type === 'range'); };
  let TELE = null;
  try {
    if (FB && M && window.MCCloud && MCCloud.sendTelemetry) TELE = FB.makeTelemetry({
      file: M.path.join(ASR.HOME, 'telemetry.json'), version: PANEL_VERSION,
      enabled: () => S.cfg.telemetry === true && !testStepsLocked(),
      send: p => MCCloud.sendTelemetry(p)
    });
  } catch (e) { TELE = null; }
  function teleCtx() {
    const info = S.info;
    return { dur: info ? FB.durBucket(info.end) : null,
             nv: info ? info.video.filter(t => t.clips.length).length : 0, na: info ? info.audio.filter(t => t.clips.length).length : 0,
             fps: info && info.fps ? Math.round(info.fps * 100) / 100 : null,
             asr: S.asr ? S.asr.kind + (S.asr.gpu === false ? '-cpu' : '') : null, os: M ? M.os.platform() : null };
  }
  // filler review: per kind [suggested, ticked by default, still ticked, ticked at cut]
  function fillerReview() {
    const kinds = {};
    try {
      fillerCands().forEach(c => {
        const k = kinds[c.kind] || (kinds[c.kind] = [0, 0, 0, 0]);
        k[0]++; if (c.auto) k[1]++; if (c.auto && c.on) k[2]++; if (c.on) k[3]++;
      });
    } catch (e) {}
    return kinds;
  }
  S.lastRunAt = 0;
  function teleRun(tab, ok, err) {
    if (!TELE) return;
    const data = { tab, steps: S.cfg.steps, set: FB.settingsSnapshot(S.cfg, isChoice), ctx: teleCtx() };
    if (ok) {
      const st = (S.plan && S.plan.stats) || {};
      data.res = { cuts: st.cuts || 0, pct: Math.round(st.pct || 0), shots: S.plan ? S.plan.segments.length : 0, secs: Math.round((Date.now() - S.t0) / 1000) };
      S.lastRunAt = Date.now();
      TELE.add('run_ok', data);
      if (S.cfg.steps.fillers && S.transcript) TELE.add('fillers', { kinds: fillerReview(), how: 'run' });
    } else {
      data.err = FB.errorCode(err && err.code);
      TELE.add('run_err', data);
    }
  }
  if (TELE) { TELE.maybeFlush(); setInterval(() => TELE.maybeFlush(), 15 * 60e3); }

  function showTelemetryAsk() {
    if (!S.cfg) return;                // config loads in boot(); boot calls this again
    const ask = $('tele-ask');
    if (ask) ask.style.display = (TELE && S.cfg.telemetry == null) ? '' : 'none';
    if ($('set-telemetry')) $('set-telemetry').checked = S.cfg.telemetry === true;
  }
  function setTelemetry(on) {
    S.cfg.telemetry = !!on; saveCfg();
    if (!on && TELE) TELE.clear();
    showTelemetryAsk();
  }
  $('tele-yes').addEventListener('click', () => { setTelemetry(true); log('Thanks — anonymous usage stats are on (Settings → Privacy to turn off).', 'log-green'); });
  $('tele-no').addEventListener('click', () => setTelemetry(false));
  $('set-telemetry').addEventListener('change', e => setTelemetry(e.target.checked));
  showTelemetryAsk();

  // ── problem report ──
  // Built from what the panel already holds, so it is cheap: the sequence
  // XML the engine read (or a fresh export), the run's exact options, plan,
  // log, settings, timeline structure, loudness envelopes. No media.
  async function buildReport(o) {
    let info = S.info;
    try { if (!info) info = await refreshInfo(true); } catch (e) {}
    let srcXml = null, xmlNote = 'no sequence open';
    const sameSeq = S.lastRun && info && S.lastRun.srcId === info.id;
    if (sameSeq && S.lastRun.srcXml && M.exists(S.lastRun.srcXml)) { srcXml = M.readText(S.lastRun.srcXml); xmlNote = 'last run'; }
    else if (info) {
      try {
        const p = M.path.join(M.ensureDir(M.path.join(M.CACHE_DIR, 'xml')), 'report_src.xml');
        await H.call('exportXml', { path: p }); srcXml = M.readText(p); xmlNote = 'exported';
      } catch (e) { xmlNote = 'export failed'; }
    }
    let premiere = ''; try { premiere = await H.evalRaw('app.version'); } catch (e) {}
    const lines = Array.from($('log').querySelectorAll('.log-line'), l => ({ text: l.textContent, diagnostic: l.dataset.diagnostic }));
    const envs = {};
    if (o.envelopes && S.analysis && S.analysis.trackEnv) Object.keys(S.analysis.trackEnv).forEach(a => { envs[a] = FB.packEnvelope(S.analysis.trackEnv[a]); });
    const out = FB.reportPayload({
      created: new Date().toISOString(), panel: PANEL_VERSION, premiere, os: M.os.platform() + ' ' + M.os.release(),
      pc: ASR.sysCheck(H.extensionPath() || '.'), engine: S.asr ? S.asr.name : null,
      error: S.lastError || null, log: lines,
      cfg: S.cfg, sequence: info || null,
      lastRun: sameSeq ? S.lastRun : null, xmlNote, srcXml,
      plan: S.plan,
      check: lastCheck ? lastCheck.r : null,
      envelopes: Object.keys(envs).length ? { hop: HOP, db: envs } : null,
      transcript: S.transcript
    }, o);
    const json = JSON.stringify(out);
    const gz = nodeReq('zlib').gzipSync(nodeReq('buffer').Buffer.from(json), { level: 9 });   // no global Buffer after a CEP reload
    const part = k => out[k] == null ? 0 : JSON.stringify(out[k]).length;
    return { report: out, json, gz, parts: { sequence_xml: part('srcXml'), log: part('log'), envelopes: part('envelopes'), transcript: part('transcript'), rest: json.length - part('srcXml') - part('log') - part('envelopes') - part('transcript') } };
  }
  function reportOpts() {
    return { description: $('rp-desc').value.trim(), contact: $('rp-contact').value.trim(),
             envelopes: $('rp-env').checked, transcript: $('rp-transcript').checked, hideNames: $('rp-hidenames').checked };
  }
  const kb = n => n < 1024 ? n + ' B' : (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
  function describeReport(b) {
    return 'Report: ' + kb(b.gz.length) + ' to send (' + Object.entries(b.parts).filter(e => e[1]).map(e => e[0].replace('_', ' ') + ' ' + kb(e[1])).join(', ') + ' before compression).';
  }
  // No report server in this build (the public free one): reports go to a GitHub
  // issue instead. The bundle is saved as a file to attach, and the issue form is
  // pre-filled. GitHub issues are public, so file names are hidden by default.
  const ISSUES_URL = 'https://github.com/martin8041/multicut-pro/issues/new';
  const reportsToGitHub = () => { try { return !(window.MCCloud && MCCloud.api && MCCloud.api()); } catch (e) { return true; } };
  function issueUrl(fields) {
    const q = Object.entries(fields).filter(e => e[1]).map(e => encodeURIComponent(e[0]) + '=' + encodeURIComponent(e[1]));
    return ISSUES_URL + '?' + q.join('&');
  }
  function githubReportForm() {
    if (!reportsToGitHub()) return;
    $('rp-hint').textContent = 'Opens a bug report on GitHub, filled in with your versions and the recent log. ' +
      'It also saves a report file (sequence structure and settings, never media) for you to drag onto the issue. ' +
      'GitHub issues are public: check the file before you attach it.';
    $('rp-contact').parentNode.style.display = 'none';
    $('rp-hidenames').checked = true;
    $('btn-rp-send').textContent = 'Open GitHub issue';
  }
  async function reportOnGitHub(o) {
    status('Building the report…', 'running');
    const b = await buildReport(o);
    const dir = M.ensureDir(M.path.join(ASR.HOME, 'reports'));
    const p = M.path.join(dir, 'multicut-report_' + new Date().toISOString().replace(/[:.]/g, '-') + '.json.gz');
    M.fs.writeFileSync(p, b.gz);
    try { nodeReq('child_process').spawn(M.os.platform() === 'win32' ? 'explorer' : 'open', M.os.platform() === 'win32' ? ['/select,', p] : ['-R', p], { detached: true }); } catch (e) {}
    const r = b.report, gpu = (() => { try { return (ASR.nvidia() || {}).name || ''; } catch (e) { return ''; } })();
    const recent = Array.from($('log').querySelectorAll('.log-line'), l => l.textContent).slice(-40).join('\n').slice(-3000);
    const desc = o.description || (S.lastError ? 'Error: ' + (S.lastError.message || S.lastError) : '');
    openUrl(issueUrl({
      template: 'bug_report.yml',
      title: desc.split('\n')[0].slice(0, 90),
      panel: PANEL_VERSION, premiere: r.premiere || '',
      system: [r.os, gpu].filter(Boolean).join(', '),
      actual: desc, log: recent,
      extra: 'Report file: drag ' + M.path.basename(p) + ' here from the folder MultiCut opened (sequence structure and settings, no media).'
    }));
    log('Opened a GitHub issue in your browser. Attach ' + p + ' to it, then click Submit.', 'log-green');
    $('rp-desc').value = ''; $('report-form').style.display = 'none';
    status('Ready', '');
  }
  let reportPreview = null;
  $('btn-report').addEventListener('click', () => {
    githubReportForm();
    const f = $('report-form');
    f.style.display = f.style.display === 'none' ? '' : 'none';
    reportPreview = null;
  });
  $('btn-rp-preview').addEventListener('click', () => guarded(async () => {
    status('Building the report…', 'running');
    const opts = reportOpts();
    const b = await buildReport(opts);
    const dir = M.ensureDir(M.path.join(ASR.HOME, 'reports'));
    const p = M.path.join(dir, 'report_' + new Date().toISOString().replace(/[:.]/g, '-') + '.json');
    M.writeText(p, JSON.stringify(b.report, null, 1));
    reportPreview = { opts: JSON.stringify(opts), payload: b };
    log(describeReport(b) + ' Saved a readable copy: ' + p, 'log-blue');
    try { nodeReq('child_process').spawn(M.os.platform() === 'win32' ? 'explorer' : 'open', M.os.platform() === 'win32' ? ['/select,', p] : ['-R', p], { detached: true }); } catch (e) {}
    status('Ready', '');
  }));
  $('btn-rp-send').addEventListener('click', () => guarded(async () => {
    const o = reportOpts();
    if (!o.description && !S.lastError) throw new Error('Say in a line what went wrong, so we know what to look for.');
    if (reportsToGitHub()) return reportOnGitHub(o);
    status('Building the report…', 'running');
    const b = reportPreview && reportPreview.opts === JSON.stringify(o) ? reportPreview.payload : await buildReport(o);
    log(describeReport(b), 'log-blue');
    status('Sending the report…', 'running');
    const summary = b.report.description.split('\n')[0];
    const r = await MCCloud.sendReport(b.gz, PANEL_VERSION, summary);
    reportPreview = null;
    log('Report sent — reference ' + r.id + '. Mention it if you email us.', 'log-green');
    $('rp-desc').value = ''; $('report-form').style.display = 'none';
    status('Report ' + r.id + ' sent', '');
  }));

  // test harness hook (test/stress): read/adjust panel state
  if (typeof __MC_DEV__ === 'undefined' || __MC_DEV__) {
    window.MCTest = { get S() { return S; }, buildReport, licenseNow, speechEngine, refreshInfo, checkCut, putBack, get lastCheck() { return lastCheck; }, buildTrackUI, buildColorPickers, pickSpeakerColors, replan: () => replan(), saveCfg,
      reloadCfg: () => { const keep = { seqId: S.cfg.seqId, activeTab: S.cfg.activeTab }; S.cfg = Object.assign(loadCfg(), keep); applyCfgToUI(); syncSteps(); return 'ok'; } };
  }
  boot();
})();
