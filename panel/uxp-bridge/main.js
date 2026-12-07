// MultiCut Bridge -- gives the MultiCut panel (CEP) access to Premiere's
// UXP API for the few things ExtendScript can't do. Only fixed, named
// commands, exchanged through files in %APPDATA%\MultiCutPro\bridge.
const ppro = require('premierepro');
const uxp = require('uxp');
const fs = require('fs');
const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ZERO = /^0{8}-0{4}-0{4}-0{4}-0{12}$/;

async function bridgeDir() {
  // the plugin data folder lives under the user's AppData; derive the home from it
  const data = (await uxp.storage.localFileSystem.getDataFolder()).nativePath;
  const i = data.toLowerCase().indexOf('\\appdata\\');
  if (i < 0) throw new Error('unexpected data folder ' + data);
  return data.slice(0, i) + '\\AppData\\Roaming\\MultiCutPro\\bridge';
}

async function clipItems(folder, out, isRoot) {
  for (const it of await folder.getItems()) {
    let c = null; try { c = ppro.ClipProjectItem.cast(it); } catch (e) {}
    if (c) {
      let p = ''; try { p = (await c.getMediaFilePath()).toLowerCase(); } catch (e) {}
      if (p) out.push({ c, p, isRoot });
    } else {
      let f = null; try { f = ppro.FolderItem.cast(it); } catch (e) {}
      if (f) await clipItems(f, out, false);
    }
  }
  return out;
}

const COMMANDS = {
  ping: async () => ({ pong: true, project: (await ppro.Project.getActiveProject() || {}).name || null }),

  // Every item pointing at a camera file gets that file's Input LUT, taken
  // from the item that has one (the original). XML imports sometimes link a
  // cut to an older duplicate of the footage; this keeps source LUTs on all.
  propagateLUTs: async () => {
    const proj = await ppro.Project.getActiveProject();
    const items = [];
    for (const x of await clipItems(await proj.getRootItem(), [], true)) {
      // audio-only items (wav...) have no Input LUT and throw
      try { x.id = await x.c.getInputLUTID(); items.push(x); } catch (e) {}
    }
    const lut = {};
    for (const x of items) if (!ZERO.test(x.id) && (!lut[x.p] || x.isRoot)) lut[x.p] = x.id;
    const todo = [];
    for (const x of items) if (lut[x.p] && x.id !== lut[x.p]) todo.push([x.c, lut[x.p]]);
    if (todo.length) proj.lockedAccess(() => {
      proj.executeTransaction(ca => { for (const [c, id] of todo) ca.addAction(c.createSetInputLUTIDAction(id)); }, 'MultiCut: source LUTs');
    });
    return { files: Object.keys(lut).length, updated: todo.length };
  },

  // media path (lower case) -> Input LUT id, for footage that has one
  footageLUTs: async () => {
    const proj = await ppro.Project.getActiveProject();
    const out = {};
    for (const x of await clipItems(await proj.getRootItem(), [], true)) {
      let id = null; try { id = await x.c.getInputLUTID(); } catch (e) { continue; }
      if (!ZERO.test(id) && (!out[x.p] || x.isRoot)) out[x.p] = id;
    }
    return out;
  },

  // Move LUTs from clip Lumetri effects onto the footage:
  // args { sequenceId, moves: [{ track, start, comp, path, id }] }
  // sets the Input LUT on every item of that media, then removes exactly
  // those Lumetri effects (checked by match name) from the sequence.
  moveLUTs: async (args) => {
    const proj = await ppro.Project.getActiveProject();
    let seq = null; for (const s of await proj.getSequences()) if (String(s.guid) === args.sequenceId) seq = s;
    if (!seq) throw new Error('sequence not found');
    const byPath = {}; (args.moves || []).forEach(m => { byPath[m.path.toLowerCase()] = m.id; });
    const setItems = [];
    for (const x of await clipItems(await proj.getRootItem(), [], true)) {
      if (!byPath[x.p]) continue;
      let id = null; try { id = await x.c.getInputLUTID(); } catch (e) { continue; }
      if (id !== byPath[x.p]) setItems.push([x.c, byPath[x.p]]);
    }
    const removes = [];
    for (const m of args.moves || []) {
      const items = (await seq.getVideoTrack(m.track)).getTrackItems(1, false);
      for (const it of items) {
        if (Math.abs((await it.getStartTime()).seconds - m.start) > 0.02) continue;
        const cc = await it.getComponentChain();
        const comp = m.comp < cc.getComponentCount() ? cc.getComponentAtIndex(m.comp) : null;
        if (comp && (await comp.getMatchName()) === 'AE.ADBE Lumetri') removes.push([cc, comp]);
      }
    }
    proj.lockedAccess(() => {
      proj.executeTransaction(ca => {
        for (const [c, id] of setItems) ca.addAction(c.createSetInputLUTIDAction(id));
        for (const [cc, comp] of removes) ca.addAction(cc.createRemoveComponentAction(comp));
      }, 'MultiCut: move LUTs to footage');
    });
    return { footageSet: setItems.length, lumetriRemoved: removes.length };
  },

  // Premiere transcripts live on one footage item; XML imports link cuts to
  // copies. Copying a transcript (Transcript import) doesn't stick in 26.x,
  // so copies of transcribed audio are transcribed again by Premiere.
  // Slow (minutes per hour of audio) -- the panel doesn't wait for it.
  // args.sequenceId: only footage this sequence uses (through its nests)
  transcribeCopies: async (args) => {
    const proj = await ppro.Project.getActiveProject();
    const items = await clipItems(await proj.getRootItem(), [], true);
    const transcribed = new Set(), need = [];
    for (const x of items) { try { x.has = await ppro.Transcript.hasTranscript(x.c); } catch (e) { x.has = false; } if (x.has) transcribed.add(x.p); }
    let seq = null;
    if (args && args.sequenceId) for (const s of await proj.getSequences()) if (String(s.guid) === args.sequenceId) seq = s;
    if (seq) {
      // the exact items the sequence plays (copies share path and name, so
      // collect the objects themselves, walking into nests)
      const seen = new Set(), paths = new Set();
      const walk = async s => {
        if (seen.has(String(s.guid))) return; seen.add(String(s.guid));
        const n = await s.getAudioTrackCount();
        for (let t = 0; t < n; t++) for (const it of (await s.getAudioTrack(t)).getTrackItems(1, false)) {
          const pi = ppro.ClipProjectItem.cast(await it.getProjectItem());
          let inner = null; try { inner = await pi.getSequence(); } catch (e) {}
          if (inner) { await walk(inner); continue; }
          let p = ''; try { p = (await pi.getMediaFilePath()).toLowerCase(); } catch (e) {}
          if (!p || paths.has(p) || !transcribed.has(p)) continue;
          paths.add(p);
          let has = false; try { has = await ppro.Transcript.hasTranscript(pi); } catch (e) {}
          if (!has) need.push({ c: pi, p });
        }
      };
      await walk(seq);
    } else {
      for (const x of items) if (!x.has && transcribed.has(x.p)) need.push(x);
    }
    const done = [];
    for (const x of need) {
      let ok = false;
      try { ok = await ppro.Transcript.transcribeClipProjectItem(x.c); } catch (e) { done.push(x.c.name + ': ' + (e && e.message || e)); continue; }
      done.push(x.c.name + (ok ? ': transcribed' : ': failed'));
    }
    return { copies: need.length, results: done };
  }
};

let DIR = null;
// heartbeat on its own timer: long jobs (transcription) mustn't look like a dead bridge
setInterval(() => { if (DIR) { try { fs.writeFileSync(DIR + '\\alive.json', JSON.stringify({ t: Date.now() })); } catch (e) {} } }, 1000);

async function loop() {
  let dir = null;
  for (;;) {
    try {
      if (!dir) { dir = DIR = await bridgeDir(); try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {} }
      $('s').textContent = 'connected'; $('s').className = 'on';
      const jobs = fs.readdirSync(dir).filter(f => /^job_.*\.json$/.test(f)).sort();
      for (const f of jobs) {
        let job = null;
        try { job = JSON.parse(fs.readFileSync(dir + '\\' + f, { encoding: 'utf-8' })); } catch (e) { continue; }
        try { fs.unlinkSync(dir + '\\' + f); } catch (e) {}
        let out;
        try {
          const fn = COMMANDS[job.cmd];
          if (!fn) throw new Error('unknown command ' + job.cmd);
          out = { ok: true, value: await fn(job.args || {}) };
        } catch (e) { out = { ok: false, error: String(e && e.message || e) }; }
        $('l').textContent = job.cmd + ': ' + (out.ok ? 'ok' : out.error);
        fs.writeFileSync(dir + '\\result_' + job.id + '.json', JSON.stringify(out));
      }
    } catch (e) {
      $('s').textContent = 'error: ' + String(e && e.message || e).slice(0, 80); $('s').className = '';
    }
    await sleep(250);
  }
}
loop();
