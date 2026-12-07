// MultiCut stress suite -- builds the [MC TEST] scenario sequences in the
// ACTIVE project (run it in the throwaway test project, never a real one).
// $.evalFile this, then call MCStress.build(mediaDir) -> JSON report.
var MCStress = (function () {
    var log = [];
    function L(s) { log.push(s); }

    function findIn(bin, name) {
        for (var i = 0; i < bin.children.numItems; i++) if (bin.children[i].name === name) return bin.children[i];
        return null;
    }
    function bin(name) { return findIn(app.project.rootItem, name) || app.project.rootItem.createBin(name); }
    function T(sec) { var t = new Time(); t.seconds = sec; return t; }
    function seqByName(name) {
        for (var i = 0; i < app.project.sequences.numSequences; i++) if (app.project.sequences[i].name === name) return app.project.sequences[i];
        return null;
    }
    function qeSeqFor(seq) { app.project.openSequence(seq.sequenceID); app.enableQE(); return qe.project.getActiveSequence(); }
    function comp(clip, name) {
        for (var i = 0; i < clip.components.numItems; i++) if (clip.components[i].displayName === name) return clip.components[i];
        return null;
    }
    function prop(c, name) {
        for (var i = 0; i < c.properties.numItems; i++) if (c.properties[i].displayName === name) return c.properties[i];
        return null;
    }
    // place [inSec,outSec) of item at timeline sec on video track v (and its audio on a)
    function place(seq, item, v, at, inSec, outSec) {
        item.setInPoint(inSec, 4); item.setOutPoint(outSec, 4);
        seq.videoTracks[v].overwriteClip(item, at);
        item.clearInPoint(); item.clearOutPoint();
    }
    function placeAudio(seq, item, a, at, inSec, outSec) {
        item.setInPoint(inSec, 4); item.setOutPoint(outSec, 4);
        seq.audioTracks[a].overwriteClip(item, at);
        item.clearInPoint(); item.clearOutPoint();
    }
    function clearSeq(seq) {
        var k, i;
        for (k = 0; k < seq.videoTracks.numTracks; k++) for (i = seq.videoTracks[k].clips.numItems - 1; i >= 0; i--) seq.videoTracks[k].clips[i].remove(0, 0);
        for (k = 0; k < seq.audioTracks.numTracks; k++) for (i = seq.audioTracks[k].clips.numItems - 1; i >= 0; i--) seq.audioTracks[k].clips[i].remove(0, 0);
    }
    function newSeq(name, item, sbin) {
        var old = seqByName(name);
        if (old) app.project.deleteSequence(old);
        var s = app.project.createNewSequenceFromClips(name, [item], sbin);
        return s || seqByName(name);
    }
    function step(name, f) { if (ONLY && name.indexOf(ONLY) !== 0) return; try { f(); L('ok   ' + name); } catch (e) { L('FAIL ' + name + ': ' + e + (e.line ? ' @' + e.line : '')); } }

    var ONLY = null;
    function build(dir, only) {
        ONLY = only || null;
        log = [];
        var mbin = bin('[MC TEST] media'), sbin = bin('[MC TEST] sequences');
        var names = ['camA.mov', 'camB.mov', 'camC.mov', 'cam2997.mov', 'cam5994.mov', 'micA.wav', 'micB.wav', 'micC.wav', 'room.wav', 'monoA.wav', 'surroundB.wav'];
        var need = [];
        for (var i = 0; i < names.length; i++) if (!findIn(mbin, names[i])) need.push(new File(dir + '/' + names[i]).fsName);
        if (need.length) app.project.importFiles(need, true, mbin, false);
        var M = {}; for (i = 0; i < names.length; i++) M[names[i].replace(/\..*$/, '')] = findIn(mbin, names[i]);
        app.enableQE();

        // S01: one linked A/V clip
        step('S01 linked', function () { newSeq('[MC TEST] S01 linked', M.camA, sbin); });

        // S02: effects + keyframes
        step('S02 effects', function () {
            var s = newSeq('[MC TEST] S02 effects', M.camA, sbin);
            var q = qeSeqFor(s);
            q.getVideoTrackAt(0).getItemAt(0).addVideoEffect(qe.project.getVideoEffectByName('Gaussian Blur'));
            var c = s.videoTracks[0].clips[0];
            var sc = prop(comp(c, 'Motion'), 'Scale');
            sc.setTimeVarying(true);
            sc.addKey(10); sc.setValueAtKey(10, 100, 1);
            sc.addKey(70); sc.setValueAtKey(70, 150, 1);
            var op = prop(comp(c, 'Opacity'), 'Opacity');
            op.setTimeVarying(true); op.addKey(0); op.setValueAtKey(0, 0, 1); op.addKey(3); op.setValueAtKey(3, 100, 1);
            var lv = prop(comp(s.audioTracks[0].clips[0], 'Volume'), 'Level');
            if (lv) { lv.setValue(0.5, 1); }
        });

        // S03: speed changes, reverse, other frame rates
        step('S03 speed', function () {
            var s = newSeq('[MC TEST] S03 speed', M.camA, sbin);
            clearSeq(s);
            place(s, M.camA, 0, 0, 0, 30);          // will be 50% -> 60 s
            var q = qeSeqFor(s);
            q.getVideoTrackAt(0).getItemAt(0).setSpeed(0.5, '', false, true, false);
            var end1 = s.videoTracks[0].clips[0].end.seconds;
            place(s, M.cam5994, 0, end1, 10, 50);   // 59.94 clip, will be 200% -> 20 s
            q = qeSeqFor(s);
            q.getVideoTrackAt(0).getItemAt(1).setSpeed(2.0, '', false, true, false);
            var end2 = s.videoTracks[0].clips[1].end.seconds;
            place(s, M.camB, 0, end2, 20, 40);      // reversed
            q = qeSeqFor(s);
            q.getVideoTrackAt(0).getItemAt(2).setSpeed(1.0, '', true, true, false);
            var end3 = s.videoTracks[0].clips[2].end.seconds;
            place(s, M.cam2997, 0, end3, 5, 35);    // 29.97 at 100%
            L('     S03 clip ends ' + end1 + ' ' + end2 + ' ' + end3 + ' ' + s.videoTracks[0].clips[3].end.seconds);
        });

        // S04: transitions (video dissolves + audio crossfades)
        step('S04 transitions', function () {
            var s = newSeq('[MC TEST] S04 transitions', M.camA, sbin);
            clearSeq(s);
            place(s, M.camA, 0, 0, 0, 40);
            place(s, M.camB, 0, 40, 40, 80);
            place(s, M.camC, 0, 80, 80, 115);
            var q = qeSeqFor(s);
            var cd = qe.project.getVideoTransitionByName('Cross Dissolve');
            var cp = qe.project.getAudioTransitionByName('Constant Power');
            q.getVideoTrackAt(0).getItemAt(0).addTransition(cd, false, '00;00;01;00', '00;00;00;00', 0.5, false, true);
            q.getVideoTrackAt(0).getItemAt(1).addTransition(cd, false, '00;00;02;00', '00;00;00;00', 0.5, false, true);
            q.getVideoTrackAt(0).getItemAt(0).addTransition(cd, true, '00;00;01;00', '00;00;00;00', 0, true, true);
            q.getAudioTrackAt(0).getItemAt(0).addTransition(cp, false, '00;00;01;00', '00;00;00;00', 0.5, false, true);
        });

        // S11: transitions at an edit in the middle of speech (must survive)
        step('S11 kept transition', function () {
            var s = newSeq('[MC TEST] S11 kept transition', M.camA, sbin);
            clearSeq(s);
            place(s, M.camA, 0, 0, 0, 54);
            place(s, M.camA, 0, 54, 54, 120);
            var q = qeSeqFor(s);
            q.getVideoTrackAt(0).getItemAt(0).addTransition(qe.project.getVideoTransitionByName('Cross Dissolve'), false, '00;00;01;00', '00;00;00;00', 0.5, false, true);
            q.getAudioTrackAt(0).getItemAt(0).addTransition(qe.project.getAudioTransitionByName('Constant Power'), false, '00;00;01;00', '00;00;00;00', 0.5, false, true);
        });

        // S12: audio effect on the clip (-> one track effect after a fast cut)
        step('S12 audio effect', function () {
            var s = newSeq('[MC TEST] S12 audio effect', M.camA, sbin);
            var q = qeSeqFor(s);
            q.getAudioTrackAt(0).getItemAt(0).addAudioEffect(qe.project.getAudioEffectByName('Amplify'));
            var c = s.audioTracks[0].clips[0], amp = comp(c, 'Amplify');
            prop(amp, 'Left').setValue(0.9, 1); prop(amp, 'Right').setValue(0.9, 1);
        });

        // S13: keyframed blur amount (keyframes must move through the cut)
        step('S13 keyframed fx', function () {
            var s = newSeq('[MC TEST] S13 keyframed fx', M.camA, sbin);
            var q = qeSeqFor(s);
            q.getVideoTrackAt(0).getItemAt(0).addVideoEffect(qe.project.getVideoEffectByName('AE.ADBE Gaussian Blur 2', true));
            var c = s.videoTracks[0].clips[0], gb = null;
            for (var i = 0; i < c.components.numItems; i++) if (c.components[i].matchName === 'AE.ADBE Gaussian Blur 2') gb = c.components[i];
            var p = gb.properties[0];
            p.setTimeVarying(true); p.addKey(5); p.setValueAtKey(5, 0, 1); p.addKey(100); p.setValueAtKey(100, 60, 1);
            L('     S13 blur param: ' + p.displayName);
        });

        // S14: two clips on one track with different effects
        step('S14 per-clip fx', function () {
            var s = newSeq('[MC TEST] S14 per-clip fx', M.camA, sbin);
            clearSeq(s);
            place(s, M.camA, 0, 0, 0, 60);
            place(s, M.camB, 0, 60, 60, 120);
            var q = qeSeqFor(s);
            var t = q.getVideoTrackAt(0), items = [];
            for (var i = 0; i < t.numItems; i++) if (t.getItemAt(i).type !== 'Empty') items.push(t.getItemAt(i));
            items[0].addVideoEffect(qe.project.getVideoEffectByName('Tint'));
            items[1].addVideoEffect(qe.project.getVideoEffectByName('Black & White'));
            var n = []; for (i = 0; i < s.videoTracks[0].clips.numItems; i++) { var c = s.videoTracks[0].clips[i], cc = []; for (var j = 0; j < c.components.numItems; j++) cc.push(c.components[j].displayName); n.push(cc.join('+')); }
            L('     S14 clips: ' + n.join(' | '));
        });

        // S15: adjustment layer carrying an effect over part of the clip
        step('S15 adjustment fx', function () {
            var adj = null;
            for (var k = 0; k < mbin.children.numItems; k++) if (mbin.children[k].isAdjustmentLayer && mbin.children[k].isAdjustmentLayer()) adj = mbin.children[k];
            var s = newSeq('[MC TEST] S15 adjustment fx', M.camA, sbin);
            adj.setInPoint(0, 4); adj.setOutPoint(70, 4);
            s.videoTracks[1].overwriteClip(adj, 20);
            adj.clearInPoint(); adj.clearOutPoint();
            var q = qeSeqFor(s);
            var t = q.getVideoTrackAt(1), it = null;
            for (var i = 0; i < t.numItems; i++) if (t.getItemAt(i).type !== 'Empty') it = t.getItemAt(i);
            it.addVideoEffect(qe.project.getVideoEffectByName('Black & White'));
            var c = s.videoTracks[1].clips[0], n = [];
            for (i = 0; i < c.components.numItems; i++) n.push(c.components[i].displayName);
            L('     S15 adj comps: ' + n.join(','));
        });

        // S16: multicam, blur on one camera track
        step('S16 multicam fx', function () {
            var s = newSeq('[MC TEST] S16 multicam fx', M.camA, sbin);
            var q = qeSeqFor(s);
            if (s.videoTracks.numTracks < 3) q.addTracks(3 - s.videoTracks.numTracks, s.videoTracks.numTracks, 0, 0, 0, 0, 0, 0);
            while (s.audioTracks.numTracks < 3) q.addTracks(0, 0, 1, 1, s.audioTracks.numTracks, 0, 0, 0);
            place(s, M.camB, 1, 0, 0, 120);
            place(s, M.camC, 2, 0, 0, 120);
            q = qeSeqFor(s);
            var t = q.getVideoTrackAt(1), it = null;
            for (var i = 0; i < t.numItems; i++) if (t.getItemAt(i).type !== 'Empty') it = t.getItemAt(i);
            it.addVideoEffect(qe.project.getVideoEffectByName('Black & White'));
        });

        // S17: different audio effects on clips of one track (-> safe engine)
        step('S17 mixed audio fx', function () {
            var s = newSeq('[MC TEST] S17 mixed audio fx', M.camA, sbin);
            clearSeq(s);
            place(s, M.camA, 0, 0, 0, 60);
            place(s, M.camA, 0, 60, 60, 120);
            var q = qeSeqFor(s), t = q.getAudioTrackAt(0), items = [];
            for (var i = 0; i < t.numItems; i++) if (t.getItemAt(i).type !== 'Empty') items.push(t.getItemAt(i));
            items[0].addAudioEffect(qe.project.getAudioEffectByName('Amplify'));
        });

        // S06: sequence markers (in speech, in silence, ranged across cuts) + clip marker
        step('S06 markers', function () {
            var s = newSeq('[MC TEST] S06 markers', M.camA, sbin);
            var spots = [[2, 0, 'in speech'], [9.05, 0, 'maybe silence'], [20, 15, 'ranged 20-35'], [59.5, 0, 'p'], [100, 3, 'ranged 100-103']];
            for (var k = 0; k < spots.length; k++) {
                var m = s.markers.createMarker(spots[k][0]);
                m.name = spots[k][2];
                if (spots[k][1]) m.end = spots[k][0] + spots[k][1];
            }
            var cm = M.camA.getMarkers();
            if (cm.numMarkers === 0) { var x = cm.createMarker(30); x.name = 'clip marker 30s'; }
        });

        // S07: weird track layout
        step('S07 tracks', function () {
            var s = newSeq('[MC TEST] S07 tracks', M.camA, sbin);
            clearSeq(s);
            var q = qeSeqFor(s);
            q.addTracks(3, 1, 0, 0, 0, 0, 0, 0);                                     // 4 video tracks
            q.addTracks(0, 0, 1, 0, s.audioTracks.numTracks, 0, 0, 0);          // + mono audio track
            q.addTracks(0, 0, 1, 2, s.audioTracks.numTracks, 0, 0, 0);      // + 5.1 audio track
            q.addTracks(0, 0, 2, 1, s.audioTracks.numTracks, 0, 0, 0);      // + 2 stereo
            L('     S07 tracks v=' + s.videoTracks.numTracks + ' a=' + s.audioTracks.numTracks);
            place(s, M.camA, 2, 7.3, 0, 110);                        // V3 (+its audio on A1) from 7.3 s
            var vA = s.videoTracks[2].clips[0];
            place(s, M.camB, 3, 20, 20, 40);                         // V4 short clip
            place(s, M.camB, 3, 70, 70, 95);                         // V4 after a gap
            var na = s.audioTracks.numTracks;
            placeAudio(s, M.monoA, na - 4, 7.3, 0, 110);              // mono track
            placeAudio(s, M.surroundB, na - 3, 7.3, 0, 110);          // 5.1 track
            placeAudio(s, M.room, na - 1, 7.3, 0, 110);               // last track
            placeAudio(s, M.micC, 1, 7.3, 0, 110);                    // A2 -> muted below
            s.audioTracks[1].setMute(1);
            placeAudio(s, M.micB, 2, 7.3, 0, 110);                    // A3 -> locked below
            s.audioTracks[2].setLocked(1);
            try { s.setZeroPoint(String(Math.round(3600 * 254016000000))); L('     S07 zero point 01:00:00:00'); } catch (e) { L('     S07 zero point failed ' + e); }
        });

        // S08: nested sequences (with an inner cut, offset in-point, two instances)
        step('S08 nested', function () {
            var inner = newSeq('[MC TEST] S08 inner', M.camA, sbin);
            var qi = qeSeqFor(inner);
            qi.razor('00;00;50;00'); qi.razor('00;00;55;00');
            inner.videoTracks[0].clips[1].remove(1, 1);               // ripple-delete 50-55 inside the nest
            var s = newSeq('[MC TEST] S08 nested', M.camB, sbin);
            clearSeq(s);
            var ni = inner.projectItem;
            place(s, ni, 0, 0, 10, 70);                              // nest from its 10 s
            place(s, ni, 0, 60, 70, 110);                            // second instance
            placeAudio(s, M.micB, 2, 0, 0, 100);                      // plain clip beside the nests
        });

        // S05: adjustment layer (made in the UI: no API) over part of the clip
        step('S05 adjustment', function () {
            var adj = null, root = app.project.rootItem;
            for (var k = 0; k < mbin.children.numItems; k++) if (mbin.children[k].isAdjustmentLayer && mbin.children[k].isAdjustmentLayer()) adj = mbin.children[k];
            if (!adj) throw new Error('no adjustment layer in project');
            var s = newSeq('[MC TEST] S05 adjustment', M.camA, sbin);
            adj.setInPoint(0, 4); adj.setOutPoint(80, 4);
            s.videoTracks[1].overwriteClip(adj, 10);
            var q = qeSeqFor(s);
            q.getVideoTrackAt(1).getItemAt(0).addVideoEffect(qe.project.getVideoEffectByName('Gaussian Blur'));
        });

        // S09: Premiere multicam clip (source made in the UI), angles switched
        step('S09 multicam clip', function () {
            var src = null, k;
            for (k = 0; k < sbin.children.numItems; k++) if (sbin.children[k].isMulticamClip && sbin.children[k].isMulticamClip()) src = sbin.children[k];
            if (!src) for (k = 0; k < mbin.children.numItems; k++) if (mbin.children[k].isMulticamClip && mbin.children[k].isMulticamClip()) src = mbin.children[k];
            if (!src) throw new Error('no multicam source sequence');
            var s = newSeq('[MC TEST] S09 multicam clip', src, sbin);
            var q = qeSeqFor(s);
            q.razor('00;00;30;00'); q.razor('00;01;00;00');
            q = qeSeqFor(s);
            q.getVideoTrackAt(0).getItemAt(1).setMulticam(1);
            q.getVideoTrackAt(0).getItemAt(2).setMulticam(2);
        });

        // S10: 3-camera multicam layout (own MultiCut switching)
        step('S10 multicam 3cam', function () {
            var s = newSeq('[MC TEST] S10 3cam', M.camA, sbin);
            var q = qeSeqFor(s);
            if (s.videoTracks.numTracks < 3) q.addTracks(3 - s.videoTracks.numTracks, s.videoTracks.numTracks, 0, 0, 0, 0, 0, 0);
            while (s.audioTracks.numTracks < 3) q.addTracks(0, 0, 1, 1, s.audioTracks.numTracks, 0, 0, 0);
            place(s, M.camB, 1, 0, 0, 120);
            place(s, M.camC, 2, 0, 0, 120);
            L('     S10 v=' + s.videoTracks.numTracks + ' a=' + s.audioTracks.numTracks + ' a2clips=' + s.audioTracks[1].clips.numItems + ' a3clips=' + s.audioTracks[2].clips.numItems);
        });
        return log.join('\n');
    }
    return { build: build };
})();
