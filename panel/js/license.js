// MultiCut Pro -- who may run cuts.
//
// Free, always: opening the panel, Analyze, the live preview, transcribing.
// Licensed or in trial: anything that edits the project or exports
// (Run, Cut ticked now, subtitle export).
//
//   dev      the panel folder has a .debug file (only dev installs do; the
//            build leaves it out) -- never blocked
//   licensed signed in, subscription active, confirmed in the last 7 days
//   recheck  signed in but not confirmed for 7 days (offline) -- blocked
//            until one successful check
//   lapsed   the server says the subscription isn't active
//   trial    not signed in, TRIAL_DAYS since first launch
//   expired  trial over
//
// FREE (below) = the public open-source build: every feature unlocked, no trial,
// no sign-in needed. The paid rules above apply only when FREE is false.
//
// Like every CEP panel this is plain JavaScript and can be patched out; the
// point is to make paying the easy path, not to be uncrackable.
(function (root, factory) {
  if (typeof window !== 'undefined' && window.document) window.MCLicense = factory();
  else module.exports = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const FREE = true;           // open-source release: no licence needed (false = sell it again)
  const TRIAL_DAYS = 14;
  const RECHECK_DAYS = 7;
  const BUY_URL = '';         // the store's checkout link; set before release (build/build.js warns while empty)
  const DAY = 86400e3;

  const unavailable = () => ({ mode: 'unavailable', allowed: false, text: 'License state is unavailable. Reopen MultiCut Pro or check Settings → Account.' });
  const validTime = (t, now) => Number.isFinite(t) && t > 0 && t <= now;

  // s: { now, signedIn, account: {status, plan_name}, lastOk, lapsed, trialStart }
  function evaluate(s) {
    if (!s || typeof s.signedIn !== 'boolean') return unavailable();
    const now = s.now || Date.now();
    if (s.signedIn) {
      const name = (s.account && s.account.plan_name) || 'MultiCut Pro';
      if (s.lapsed || (s.account && s.account.status && s.account.status !== 'active'))
        return { mode: 'lapsed', allowed: false, text: 'Your subscription isn’t active. Renew it, then click Refresh in Settings → Account.' };
      if (!s.account || s.account.status !== 'active' || !validTime(s.lastOk, now)) return unavailable();
      const age = now - s.lastOk;
      if (age > RECHECK_DAYS * DAY)
        return { mode: 'recheck', allowed: false, text: 'Couldn’t confirm your license for ' + RECHECK_DAYS + ' days. Connect to the internet and click Refresh in Settings → Account.' };
      return { mode: 'licensed', allowed: true, text: name + ' — licensed.' };
    }
    const start = s.trialStart;
    if (!validTime(start, now)) return unavailable();
    const left = Math.ceil((start + TRIAL_DAYS * DAY - now) / DAY);
    if (left > 0) return { mode: 'trial', allowed: true, daysLeft: left,
      text: 'Free trial: ' + left + ' day' + (left === 1 ? '' : 's') + ' left. Enter a license key in Settings → Account any time.' };
    return { mode: 'expired', allowed: false, daysLeft: 0,
      text: 'Your free trial has ended. Analyze and the preview still work; to cut, enter a license key in Settings → Account.' };
  }

  return { evaluate, FREE, TRIAL_DAYS, RECHECK_DAYS, BUY_URL };
});
