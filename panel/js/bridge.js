// MultiCut Pro -- link to the MultiCut Bridge UXP plugin through a shared
// folder (%APPDATA%\MultiCutPro\bridge): the panel drops job_<id>.json, the
// bridge runs the named command through Premiere's UXP API and writes
// result_<id>.json; it refreshes alive.json every second. No sockets: an
// HTTP server inside the panel stalled CEP's Node on reload and on quit.
(function (root) {
  'use strict';
  const req = root.cep_node ? root.cep_node.require : null;
  let fs = null, path = null, DIR = null, seq = 0;
  if (req) {
    fs = req('fs'); path = req('path');
    const appdata = req('process').env.APPDATA || path.join(req('os').homedir(), 'AppData', 'Roaming');
    DIR = path.join(appdata, 'MultiCutPro', 'bridge');
    try { fs.mkdirSync(DIR, { recursive: true }); } catch (e) {}
    // stale jobs from an earlier session would run late -- drop them
    try { fs.readdirSync(DIR).forEach(f => { if (/^(job|result)_/.test(f)) fs.unlinkSync(path.join(DIR, f)); }); } catch (e) {}
  }

  function connected() {
    if (!fs) return false;
    try { return Date.now() - fs.statSync(path.join(DIR, 'alive.json')).mtimeMs < 4000; } catch (e) { return false; }
  }

  // -> { ok, value | error }, or null when the bridge isn't running
  function call(cmd, args, timeoutMs) {
    if (!connected()) return Promise.resolve(null);
    const id = Date.now() + '-' + (++seq);
    const job = path.join(DIR, 'job_' + id + '.json'), res = path.join(DIR, 'result_' + id + '.json');
    fs.writeFileSync(job + '.tmp', JSON.stringify({ id, cmd, args: args || {} }));
    fs.renameSync(job + '.tmp', job);      // appears whole, never half-written
    const t0 = Date.now();
    return new Promise(resolve => {
      const tick = () => {
        let txt = null;
        try { txt = fs.readFileSync(res, 'utf8'); } catch (e) {}
        if (txt) {
          try { const out = JSON.parse(txt); try { fs.unlinkSync(res); } catch (e) {} return resolve(out); } catch (e) { /* still being written */ }
        }
        if (Date.now() - t0 > (timeoutMs || 20000)) { try { fs.unlinkSync(job); } catch (e) {} return resolve({ ok: false, error: 'timeout' }); }
        setTimeout(tick, 100);
      };
      tick();
    });
  }

  root.MCBridge = { call, connected, dir: DIR };
})(typeof window !== 'undefined' ? window : this);
