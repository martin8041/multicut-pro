// MultiCut Pro -- panel <-> ExtendScript bridge.
// Every call goes through $.MCP.call(name, jsonArgs) in script.jsx and
// comes back as { ok, result | error, log }.
(function () {
  'use strict';

  let csi = null;
  try { if (window.__adobe_cep__) csi = new CSInterface(); } catch (e) { csi = null; }

  function evalRaw(code) {
    return new Promise((resolve, reject) => {
      if (!csi) { reject(new Error('Not running inside Premiere Pro (no CEP bridge).')); return; }
      try { csi.evalScript(code, resolve); }
      catch (e) { reject(new Error('CEP bridge: ' + e.message)); }
    });
  }

  async function load() {
    if (!csi) return false;
    const ext = csi.getSystemPath(SystemPath.EXTENSION).replace(/\\/g, '/');
    await evalRaw('$.evalFile(' + JSON.stringify(ext + '/script.jsx') + ')');
    return (await evalRaw('typeof $.MCP === "object" ? "YES" : "NO"')) === 'YES';
  }

  const listeners = [];
  async function call(name, args) {
    const arg = JSON.stringify(JSON.stringify(args || {}));
    let raw = await evalRaw('$.MCP.call(' + JSON.stringify(name) + ',' + arg + ')');
    if (raw === 'EvalScript error.' || raw === undefined || raw === '') {
      // Engine may have been reset (e.g. project switch) -- reload once.
      if (await load()) raw = await evalRaw('$.MCP.call(' + JSON.stringify(name) + ',' + arg + ')');
    }
    let res;
    try { res = JSON.parse(raw); }
    catch (e) { throw new Error('Bad reply from Premiere for ' + name + ': ' + String(raw).slice(0, 200)); }
    if (res.log && res.log.length) listeners.forEach(fn => res.log.forEach(l => fn(name, l)));
    if (!res.ok) throw new Error(res.error || ('Premiere call failed: ' + name));
    return res.result;
  }

  function onLog(fn) { listeners.push(fn); }

  function extensionPath() {
    return csi ? csi.getSystemPath(SystemPath.EXTENSION) : '';
  }

  // Re-read the timeline whenever the user switches sequences.
  function onSequenceChange(fn) {
    if (!csi) return;
    try { csi.addEventListener('com.adobe.csxs.events.ApplicationActivate', fn); } catch (e) {}
    let last = null;
    setInterval(async () => {
      try {
        const id = await evalRaw('app.project && app.project.activeSequence ? app.project.activeSequence.sequenceID : ""');
        if (id !== last) { const prev = last; last = id; if (prev !== null) fn(id); }
      } catch (e) {}
    }, 2000);
  }

  window.MCHost = { available: !!csi, load, call, evalRaw, onLog, extensionPath, onSequenceChange };
})();
