// MultiCut stress suite -- render program-monitor frames to PNG.
// MCFrames.grab(seqId, [seconds...], outDir, prefix) -> paths
var MCFrames = (function () {
    function grab(seqId, secs, dir, prefix) {
        app.project.openSequence(seqId);
        var seq = app.project.activeSequence;
        app.enableQE();
        var q = qe.project.getActiveSequence();
        var out = [];
        for (var i = 0; i < secs.length; i++) {
            var ticks = String(Math.round(secs[i] * 254016000000));
            seq.setPlayerPosition(ticks);
            var p = dir + '/' + prefix + '_' + i + '.png';
            var f = new File(p); if (f.exists) f.remove();
            var tc = seq.getPlayerPosition();
            q.exportFramePNG(q.CTI.timecode, new File(p).fsName.replace(/\.png$/, ''));
            out.push(new File(p).exists ? p : 'MISSING ' + p);
        }
        return out.join('\n');
    }
    return { grab: grab };
})();
