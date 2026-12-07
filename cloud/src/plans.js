// Plans and what cloud work costs against them. Prices live in the store
// (Lemon Squeezy); this file only maps a store variant to limits.
//
// cloud_hours: audio hours per calendar month (UTC) that may be sent to
// the cloud. Local transcription is never metered.
export const PLANS = {
  base: { name: 'MultiCut Pro',      cloud_hours: 10, max_active: 6, max_job_hours: 6 },
  plus: { name: 'MultiCut Pro Plus', cloud_hours: 40, max_active: 8, max_job_hours: 8 },
  dev:  { name: 'Developer',         cloud_hours: 1000, max_active: 16, max_job_hours: 12 },
};

// Charged seconds per second of audio. Sound detection only classifies the
// loud parts of one mic with a small model, so it is far cheaper to run.
export const KIND_COST = { transcribe: 1.0, sounds: 0.25 };

// PLAN_PRODUCTS maps each allowed store ID to its allowed product IDs.
// PLAN_VARIANTS maps each allowed variant ID to a paid plan.
export function planForVariant(env, meta) {
  const id = x => (typeof x === 'string' || Number.isSafeInteger(x)) && /^[1-9]\d*$/.test(x);
  if (!meta || !id(meta.store_id) || !id(meta.product_id) || !id(meta.variant_id)) return null;
  try {
    const products = JSON.parse(env.PLAN_PRODUCTS || '{}')?.[meta.store_id];
    const plan = JSON.parse(env.PLAN_VARIANTS || '{}')?.[meta.variant_id];
    if (Array.isArray(products) && products.some(p => id(p) && String(p) === String(meta.product_id))
        && (plan === 'base' || plan === 'plus')) return plan;
  } catch (e) {}
  return null;
}

export function period(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 7);
}
