// Lemon Squeezy's public license API. Return the entitlement fields only.
async function call(op, fields) {
  let response;
  try {
    response = await fetch('https://api.lemonsqueezy.com/v1/licenses/' + op, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields),
      signal: AbortSignal.timeout(10000)
    });
    const b = await response.json().catch(() => null);
    const accepted = b?.[op === 'activate' ? 'activated' : 'valid'];
    if (accepted === false) return { ok: false, rejected: true };
    if (response.ok) {
      const instanceId = b?.instance?.id;
      return {
        ok: accepted === true, instanceId: typeof instanceId === 'string' && instanceId ? instanceId : null,
        status: b?.license_key?.status,
        meta: { store_id: b?.meta?.store_id, product_id: b?.meta?.product_id, variant_id: b?.meta?.variant_id }
      };
    }
    if ([400, 401, 403, 404, 422].includes(response.status)) return { ok: false, rejected: true };
  } catch (e) {}
  // Null means the provider's answer could not be confirmed.
  return null;
}

export function validateLicense(key, instanceId) {
  return call('validate', { license_key: key, ...(instanceId ? { instance_id: instanceId } : {}) });
}

export function activateLicense(key, machine) {
  return call('activate', { license_key: key, instance_name: machine });
}
