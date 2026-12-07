// MultiCut Pro -- problem reports and (opt-in) anonymous usage stats.
//
// Report: everything needed to reproduce a run without the user's media --
// Premiere's own XML export of the sequence + the exact engine options
// (replays in test/xmeml_cli.js like the offline fixtures), the plan, the
// panel log, settings, timeline structure, loudness envelopes (25 ms RMS;
// speech can't be recovered from it), optionally the transcript. Paths are
// redacted (folders -> <D1>, home/user name removed; file names optionally
// replaced with report-local tokens). Gzipped: typically 50-500 KB.
//
// Stats: setting values per run, undo-right-after-a-cut, and how many
// auto-ticked fillers people untick -- the signals that a default is wrong.
// No file names, no text fields, no license or account id: a random id
// that only links one install's events together.
(function (root, factory) {
  if (typeof window !== 'undefined' && window.document) {
    const r = window.cep_node ? window.cep_node.require : (typeof window.require === 'function' ? window.require : null);
    window.MCFeedback = factory(r);
  } else module.exports = factory(require);
})(typeof self !== 'undefined' ? self : this, function (req) {
  'use strict';
  const os = req ? req('os') : null, crypto = req ? req('crypto') : null;

  const decode = (value, keepDelimiters = false) => {
    let out = String(value);
    for (let i = 0; i < 3; i++) {
      const next = out.replace(/(?:%[0-9a-f]{2})+/gi, s => {
        let decoded;
        try { decoded = decodeURIComponent(s); }
        catch (e) { decoded = s.replace(/%([0-9a-f]{2})/gi, (_, b) => String.fromCharCode(parseInt(b, 16))); }
        // An escaped quote or separator inside a path belongs to its filename.
        return keepDelimiters ? decoded.replace(/["'<>|\r\n\t;,]/g, c => '%' + c.charCodeAt(0).toString(16).padStart(2, '0')) : decoded;
      });
      if (next === out) break;
      out = next;
    }
    return out;
  };
  const escapeRegExp = s => s.replace(/[.*+?^$\{\}()|[\]\\]/g, '\\$&');

  // Each report has its own directory and filename tokens.
  function makeRedactor(opts = {}) {
    const home = (opts.home || (os ? os.homedir() : '')).replace(/\\/g, '/').replace(/\/+$/, '');
    const user = opts.user || home.split('/').pop();
    const dirs = new Map(), names = new Map(), labels = new Set();
    const personal = user ? new RegExp('\\b' + escapeRegExp(user) + '\\b', 'gi') : null;
    let labelPattern;
    const token = (map, key, fmt) => {
      const k = key.toLowerCase();
      if (!map.has(k)) map.set(k, fmt(map.size + 1));
      return map.get(k);
    };
    function nameOf(value) {
      const s = decode(value);
      if (!opts.hideNames || !s) return personal ? s.replace(personal, '<user>') : s;
      const ext = (s.match(/\.[a-z0-9]{1,8}$/i) || [''])[0];
      return token(names, s, i => 'f' + i.toString(16).padStart(8, '0') + ext);
    }
    function remember(value) {
      const s = decode(value).trim();
      if (opts.hideNames && s && !labels.has(s)) { labels.add(s); labelPattern = undefined; }
      return s;
    }
    function redactPath(p) {
      const n = decode(p).replace(/\\/g, '/');
      const i = n.lastIndexOf('/');
      const base = remember(n.slice(i + 1));
      return token(dirs, n.slice(0, i), x => '<D' + x + '>') + '/' + nameOf(base);
    }
    function fileUrl(u) {
      let p = decode(u).replace(/^file:\/\//i, '').replace(/^(?:localhost\/|\/(?=[a-z]:[/\\]))/i, '');
      if (!/[\\/]/.test(p)) p += '/';
      return 'file://localhost/' + redactPath(p).split('/').map(encodeURIComponent).join('/');
    }
    // Include network paths, file URLs, and drive paths. Quote, line and list
    // delimiters bound a path that contains spaces.
    const start = String.raw`file:\/\/|[A-Za-z]:[\\/]|[\\/]{2}|\/(?:Users|Volumes|home|mnt|media|tmp)\/`;
    const pathRun = new RegExp('(^|[^\\w%/])(' + '(?:' + start + ')' +
      '(?:(?!\\s+(?:' + start + '))[^"\\x27<>|\\r\\n\\t;,])*)', 'gi');
    function apply(str) {
      if (str == null) return str;
      str = decode(str, true).replace(pathRun, (m, pre, p) => {
        const match = /^(.*[\\/][^\\/]*?\.[a-z0-9]{1,8})(\s.*)$/i.exec(p);
        const name = (match ? match[1] : p).trimEnd();
        return pre + (/^file:\/\//i.test(name) ? fileUrl(name) : redactPath(name)) + (match ? match[2] : '');
      });
      if (opts.hideNames) {
        if (!labelPattern && labels.size) {
          const choices = Array.from(labels).sort((a, b) => b.length - a.length).map(escapeRegExp).join('|');
          labelPattern = new RegExp('(^|[^\\w%])(' + choices + ')(?=$|[^\\w])', 'gi');
        }
        if (labelPattern) str = str.replace(labelPattern, (m, pre, name) => pre + nameOf(name));
        // With an unregistered loose filename, mask the rest of the line.
        // Spaces in a filename make its starting point ambiguous.
        const mediaName = /\.(?:prproj|mp4|m4[av]|mov|mxf|avi|webm|mkv|wav|mp3|flac|ogg|aif[fc]?|srt|ytt|smi|xml|json|png|jpe?g|txt|exe|dll|bin|cube|r3d|braw|mts)(?=$|[\s,.;)"'])/i;
        str = str.replace(/[^\r\n]+/g, line =>
          mediaName.test(line.replace(/\bf[0-9a-f]{8}\.[a-z0-9]{1,8}/gi, '')) ? nameOf(line) : line);
      }
      if (personal) str = str.replace(personal, '<user>');
      return str;
    }
    function deep(o) {
      if (typeof o === 'string') return apply(o);
      if (Array.isArray(o)) return o.map(deep);
      if (o && typeof o === 'object') return Object.fromEntries(Object.keys(o).map(k => [apply(k), deep(o[k])]));
      return o;
    }
    return { apply, deep, remember, nameOf, redactPath, fileUrl, folders: () => dirs.size };
  }

  const xmlNames = /^(?:name|originalaudiofilename|originalvideofilename|filename)$/i;
  const xmlNameParents = /^(?:file|sequence|clip|clipitem|track|bin|project|multiclip)$/i;
  const xmlPrivate = /^(?:caption|captions|transcript|logginginfo|comment|description|lognote|notes?|text|title|subtitle|script)$/i;
  const xmlId = /^(?:id|uuid|linkclipref|masterclipid)$/i;
  const xmlPath = /(?:path(?:url)?|(?:file|media)url)$/i;
  const xmlNumber = /^(?:[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?|true|false|(?:\d+:){2,3}\d+)$/i;
  const xmlEnum = /^(?:video|audio|mono|stereo|multichannel|left|right|center|start-black|end-black|drop|non-drop|df|ndf|none|upper|lower|square|normal|straight|black|white|reverse|timeremap|graphdict|speed|time remap)$/i;
  function redactXml(xml, red) {
    if (!xml) return null;
    try {
      const doc = new DOMParser().parseFromString(xml, 'application/xml');
      const root = doc.documentElement;
      if (!root || root.tagName !== 'xmeml' || doc.getElementsByTagName('parsererror').length) return null;
      const ids = new Map();
      const idOf = s => {
        if (!s) return s;
        if (!ids.has(s)) ids.set(s, 'id-' + (ids.size + 1));
        return ids.get(s);
      };
      function clean(el) {
        for (const [key, value] of Array.from(el.attributes || el.attrs || [], a => a.name ? [a.name, a.value] : a)) {
          if (xmlId.test(key)) el.setAttribute(key, idOf(value));
          else if (xmlPath.test(key)) el.setAttribute(key, pathValue(value));
          else if (!xmlNumber.test(value) && !xmlEnum.test(value)) el.removeAttribute(key);
        }
        for (const child of Array.from(el.childNodes)) {
          if (child.nodeType === 1 && !xmlPrivate.test(child.tagName)) clean(child);
          else if (child.nodeType === 1 || child.nodeType === 7 || child.nodeType === 8) el.removeChild(child);
        }
        if (el.firstElementChild) {
          for (const child of Array.from(el.childNodes)) {
            if (child.nodeType === 3 || child.nodeType === 4) el.removeChild(child);
          }
          return;
        }
        const value = el.textContent.trim();
        if (!value) return;
        const tag = el.tagName;
        if (xmlPath.test(tag)) el.textContent = pathValue(value);
        else if (xmlId.test(tag)) el.textContent = idOf(value);
        else if (xmlNames.test(tag) && (tag !== 'name' || xmlNameParents.test(el.parentNode.tagName)))
          el.textContent = label(value);
        else if (!xmlNumber.test(value) && !xmlEnum.test(value)) el.textContent = '';
      }
      const pathValue = value => !value ? '' : /^file:\/\//i.test(decode(value)) ? red.fileUrl(value) : red.redactPath(value);
      const label = value => /[\\/]/.test(decode(value)) ? pathValue(value) : red.nameOf(red.remember(value));
      clean(root);
      return new XMLSerializer().serializeToString(root);
    } catch (e) { return null; }
  }

  const arr = v => Array.isArray(v) ? v : [];
  const finite = v => Number.isFinite(v) ? v : undefined;
  const bool = v => typeof v === 'boolean' ? v : undefined;
  const str = v => typeof v === 'string' ? v : undefined;
  const matching = (v, re) => typeof v === 'string' && re.test(v) ? v : undefined;
  function select(o, keys, clean = finite) {
    const out = {};
    if (o) for (const key of keys.split(' ')) {
      const value = clean(o[key]);
      if (value !== undefined) out[key] = value;
    }
    return out;
  }
  const numbered = (o, clean) => Object.fromEntries(Object.entries(o || {}).filter(([k]) => /^\d+$/.test(k)).map(([k, v]) => [k, clean(v)]));
  const regions = list => arr(list).map(x => select(x, 'start end'));
  const segments = list => arr(list).map(x => select(x, 'start end cam'));
  const tracks = list => arr(list).filter(t => typeof t === 'string' && /^[av]\d+$/.test(t));
  function reportPayload(data, opts) {
    const red = makeRedactor(opts);
    const label = v => {
      if (typeof v !== 'string') return undefined;
      if (/^file:\/\//i.test(decode(v))) return red.fileUrl(v);
      if (/[\\/]/.test(decode(v))) return red.redactPath(v);
      return red.nameOf(red.remember(v));
    };
    const info = data.sequence;
    const sequence = info && {
      ...select(info, 'fps end zeroPoint'),
      name: label(info.name),
      video: arr(info.video).map(t => ({ ...select(t, 'index track'), clips: timing(t.clips) })),
      audio: arr(info.audio).map(t => ({ ...select(t, 'index track'), clips: timing(t.clips) }))
    };
    function timing(list) { return arr(list).map(c => select(c, 'start end in out inPoint outPoint speed')); }
    const srcXml = redactXml(data.srcXml, red);
    const cfg = data.cfg || {};
    const switches = 'multicam silence fillers zoom captions nest';
    function xmlOpts(o) {
      return {
        fps: finite(o.fps), remove: regions(o.remove), mute: regions(o.mute), segments: segments(o.segments),
        trackMute: numbered(o.trackMute, regions), camTracks: arr(o.camTracks).filter(Number.isInteger),
        inactive: matching(o.inactive, /^(?:disable|delete)$/), protect: tracks(o.protect), name: label(o.name),
        nestTracks: bool(o.nestTracks), liftGrades: bool(o.liftGrades), nestOnly: tracks(o.nestOnly),
        drop: arr(o.drop).map(d => ({ ...select(d, 'idx startF'), kind: matching(d.kind, /^[av]$/) })),
        bleep: o.bleep ? { ...select(o.bleep, 'rate sec'), name: label(o.bleep.name),
          path: red.redactPath(o.bleep.path || ''), pathurl: red.fileUrl(o.bleep.pathurl || '') } : null
      };
    }
    const plan = data.plan;
    const check = data.check;
    const last = data.lastRun;
    const error = data.error;
    const transcript = opts.transcript && data.transcript;
    return {
      schema: 1, ...select(data, 'created panel premiere os engine', str),
      pc: data.pc ? { ...select(data.pc, 'vram_gb cores ram_gb'), ...select(data.pc, 'cpu_engine gpu_engine', bool),
        models: arr(data.pc.models).filter(x => /^(?:large-v3|turbo|medium|small)$/.test(x)) } : null,
      description: red.apply(opts.description || ''), contact: opts.contact || '',
      cfg: { steps: select(cfg.steps, switches, bool), workflow: select(cfg.workflow, switches, bool),
        srTracks: arr(cfg.srTracks).filter(Number.isInteger), zmTracks: arr(cfg.zmTracks).filter(Number.isInteger), protect: tracks(cfg.protect) },
      sequence, srcXml, xmlNote: matching(data.xmlNote, /^(?:no sequence open|last run|exported|export failed)$/),
      lastRun: last && { xmlOpts: last.xmlOpts ? xmlOpts(last.xmlOpts) : null },
      plan: plan && { stats: select(plan.stats, 'cuts removed newDuration pct shots'), cutRemove: regions(plan.cutRemove),
        segments: segments(plan.segments), fillers: regions(plan.fillers) },
      check: check && {
        samples: finite(check.samples),
        desync: arr(check.desync).map(d => ({ ...select(d, 'from to max'), tracks: arr(d.tracks).map(t => matching(String(t).split(' ')[0], /^[AV]\d+$/)).filter(Boolean),
          by: arr(d.by).filter(Number.isFinite) })),
        blocks: arr(check.blocks).map(b => ({ ...select(b, 'from to srcFrom srcTo'), duplicate: bool(b.duplicate) })),
        moves: arr(check.moves).map(m => select(m, 'at from to by')),
        lost: arr(check.lost).map(l => ({ ...select(l, 'at at2 srcFrom srcTo slivers words'), slivers: bool(l.slivers) ?? finite(l.slivers),
          text: opts.transcript ? red.apply(str(l.text)) : undefined }))
      },
      envelopes: opts.envelopes && data.envelopes ? { hop: finite(data.envelopes.hop),
        db: Object.fromEntries(Object.entries(numbered(data.envelopes.db, v => matching(v, /^[A-Za-z0-9+/=]+$/))).filter(([, v]) => v)) } : null,
      transcript: transcript ? { language: matching(transcript.language, /^[a-z-]{1,12}$/i),
        words: arr(transcript.words).map(w => ({ ...select(w, 's e p'), ...select(w, 'sp unsure', bool),
          spk: finite(w.spk) ?? matching(w.spk, /^\d+$/), w: red.apply(str(w.w)) })) } : null,
      error: error ? { ...select(error, 'at tab', str), code: errorCode(error.code),
        message: opts.transcript ? red.apply(str(error.message)) : undefined } : null,
      log: arr(data.log).map(l => red.apply(str(opts.transcript ? l.text : l.diagnostic))).filter(Boolean).join('\n')
    };
  }

  // Float dB envelope (Float32Array, ~-100..0) -> base64 of Int8 (1 dB steps)
  function packEnvelope(env) {
    const b = new Int8Array(env.length);
    for (let i = 0; i < env.length; i++) b[i] = Math.max(-127, Math.min(0, Math.round(env[i])));
    return typeof Buffer !== 'undefined' ? Buffer.from(b.buffer).toString('base64')
      : btoa(String.fromCharCode.apply(null, new Uint8Array(b.buffer)));
  }
  function unpackEnvelope(b64) {
    const buf = typeof Buffer !== 'undefined' ? Buffer.from(b64, 'base64') : Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    return Float32Array.from(new Int8Array(buf.buffer, buf.byteOffset, buf.length));
  }

  // ── usage stats ─────────────────────────────────────────────────────
  // Only values of choice controls; never text fields (vocab, names, paths).
  // doc: lets the caller say which field ids are choice controls.
  function settingsSnapshot(cfg, isChoice) {
    const f = {};
    Object.keys(cfg.fields || {}).forEach(id => { if (isChoice(id)) f[id] = cfg.fields[id]; });
    return { f, s: Object.assign({}, cfg.sliders || {}), g: Object.assign({}, cfg.segs || {}), w: Object.assign({}, cfg.workflow || {}) };
  }
  const durBucket = s => s < 600 ? '<10m' : s < 1800 ? '10-30m' : s < 3600 ? '30-60m' : s < 7200 ? '1-2h' : '2h+';

  const errorCodes = new Set(['LICENSE_REQUIRED', 'NO_FFMPEG', 'NO_SEQUENCE', 'NOT_CONNECTED',
    'ENOENT', 'EACCES', 'EPERM', 'ENOSPC', 'ETIMEDOUT', 'no_api', 'bad_token', 'inactive']);
  function errorCode(code) {
    return errorCodes.has(code) ? code : 'RUN_FAILED';
  }
  function safeEvent(event) {
    if (event.ev !== 'run_err') return event;
    const { ev, t, tab, steps, set, ctx, err } = event;
    return { ev, t, tab, steps, set, ctx, err: errorCode(err) };
  }

  // Queue in a file, send in batches (20 events, or what's waiting after
  // an hour), only while enabled() says yes. Turning it off drops the queue.
  // o: { file, enabled(), send(payload) -> Promise, version }
  function makeTelemetry(o) {
    const fs = req('fs'), path = req('path');
    let st = { tid: crypto.randomBytes(12).toString('hex'), q: [], last: 0 };
    try { st = Object.assign(st, JSON.parse(fs.readFileSync(o.file, 'utf8'))); } catch (e) {}
    st.q = arr(st.q).filter(e => e && typeof e.ev === 'string').map(safeEvent);
    const save = () => { try { fs.mkdirSync(path.dirname(o.file), { recursive: true }); fs.writeFileSync(o.file, JSON.stringify(st)); } catch (e) {} };
    save();
    let busy = false;
    async function flush() {
      if (busy || !o.enabled() || !st.q.length) return false;
      busy = true;
      const batch = st.q.slice(0, 100);
      try {
        await o.send({ tid: st.tid, v: o.version, events: batch });
        st.q = st.q.slice(batch.length); st.last = Date.now(); save();
        return true;
      } catch (e) { return false; }       // offline: try again later
      finally { busy = false; }
    }
    return {
      add(ev, data) {
        if (!o.enabled()) return;
        st.q.push(safeEvent(Object.assign({}, data, { t: Date.now(), ev })));
        if (st.q.length > 500) st.q = st.q.slice(-500);
        save();
        if (st.q.length >= 20) flush();
      },
      flush,
      maybeFlush() { if (st.q.length && Date.now() - st.last > 3600e3) flush(); },
      clear() { st.q = []; save(); },
      queued: () => st.q.length
    };
  }

  return { makeRedactor, reportPayload, packEnvelope, unpackEnvelope, settingsSnapshot, durBucket, errorCode, makeTelemetry };
});
