// Lazy access to SillyTavern-compatible modules and TauriTavern host APIs.
// Absolute URLs are used on purpose: the extension may live under
// /scripts/extensions/third-party/<folder>/agent/ and relative depth is fragile.

let stModule = null;
let extModule = null;
let stLoading = null;

export async function loadST() {
  if (stModule && extModule) return { st: stModule, ext: extModule };
  if (!stLoading) {
    stLoading = (async () => {
      const [st, ext] = await Promise.all([import('/script.js'), import('/scripts/extensions.js')]);
      stModule = st;
      extModule = ext;
      return { st, ext };
    })();
  }
  return await stLoading;
}

export function getHostApi() {
  return (window.__TAURITAVERN__ && window.__TAURITAVERN__.api) || null;
}

export function getRBQ() {
  return window.RBQ || null;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** RBQ main extension activates lazily after APP_READY; poll until its plugin bus exists. */
export async function waitForRBQ(timeoutMs = 90000) {
  const started = Date.now();
  for (;;) {
    const rbq = getRBQ();
    if (rbq && rbq.api && typeof rbq.api.getSettings === 'function') return rbq;
    if (Date.now() - started > timeoutMs) return null;
    await sleep(500);
  }
}

export async function waitForHost(timeoutMs = 30000) {
  const started = Date.now();
  for (;;) {
    const api = getHostApi();
    if (api && api.abiVersion) return api;
    if (Date.now() - started > timeoutMs) return null;
    await sleep(250);
  }
}
