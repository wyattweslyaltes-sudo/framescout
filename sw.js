/*
 * Keeps a complete copy of FrameScout on the device. The build fills in the lists below.
 *
 * Shell   one cache per version, stored in full or not at all.
 * Models  one shared cache. File names carry their content hash, so versions can share files.
 * State   which version last started properly. A version that never starts is replaced by the last good one.
 *
 * Only files on these lists are ever stored. Photos and clips never pass through here.
 * A new version waits until the page asks for it. All names carry the scope, because hosts such as
 * github.io put several apps on one origin.
 */
const BUILD = '8803a8771c';
const SHELL_FILES = ["./","manifest.webmanifest","icons/icon-192.png","icons/icon-512.png","icons/icon-maskable-512.png","icons/apple-touch-icon.png"];
const MODEL_FILES = {"vision/wasm-f00ec4731f.js":"c566469f8d23963d0d822a7348557f24ab47ac565c9e60f7559cac9fb01a9b20","vision/detector-0720bf247b.js":"19652b449fc162cd1550cacca4a3b6f0bfb2e6e511c688d02bb8e720ba7b44c8","vision/face-b4578f3594.js":"51f304361bc40689ebaf034d262e84a928b2a443795b219ae48ec5a721b0bafc","vision/segmenter-e24338a717.js":"6222113134c2d273d02f864a7db5a8e7b564dd7c04eb201f44ca30ec85d1c6e8"}; // { url: sha-256 }
const PREFIX = `framescout:${new URL(self.registration.scope).pathname}:`;
const shellName = (build) => `${PREFIX}shell:${build}`;
const SHELL = shellName(BUILD);
const MODELS = PREFIX + 'models';
const STATE = PREFIX + 'state';
const MODEL_URLS = Object.keys(MODEL_FILES);
const at = (file) => new URL(file, self.registration.scope).href;

/* ---------- which version works ---------- */

/** { good: last version that started, trying: version being tried, tries } */
const readState = async () => (await (await (await caches.open(STATE)).match(at('boot-state')))?.json().catch(() => null)) ?? { good: null, trying: null, tries: 0 };
const writeState = async (s) => (await caches.open(STATE)).put(at('boot-state'), new Response(JSON.stringify(s)));

/* ---------- storing ---------- */

/** Returns a clean copy of a response, or throws. Copies carry no redirect mark, which Safari refuses for pages. */
async function copyOf(file, res) {
  if (!res.ok) throw new Error(`${file}: ${res.status}`);
  const body = await res.arrayBuffer();
  if (!body.byteLength) throw new Error(`${file}: empty`);
  if (file === './') {
    // During a release a host may briefly serve the new worker with the old page. That must not be stored.
    const html = new TextDecoder().decode(body);
    if (!html.includes(`name="framescout-build" content="${BUILD}"`) || !html.includes('</html>')) throw new Error('the page is from another version');
  }
  if (MODEL_FILES[file] && (await digest(body)) !== MODEL_FILES[file]) throw new Error(`${file}: damaged`);
  return new Response(body, { headers: { 'content-type': res.headers.get('content-type') ?? 'application/octet-stream' } });
}
const digest = async (b) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map((x) => x.toString(16).padStart(2, '0')).join('');

/** Everything is fetched and checked before the first file is written, so a failure leaves nothing half done. */
async function storeShell() {
  const files = await Promise.all(SHELL_FILES.map(async (f) => [f, await copyOf(f, await fetch(at(f), { cache: 'reload' }))]));
  const c = await caches.open(SHELL);
  for (const [f, r] of files) await c.put(at(f), r);
}

async function storeModels() {
  const c = await caches.open(MODELS);
  for (const f of MODEL_URLS) {
    if (await c.match(at(f))) continue;
    const fresh = await copyOf(f, await fetch(at(f)));
    await c.put(at(f), fresh.clone()).catch(async (e) => {
      // Full. Files from older versions are the only thing here that may make room.
      if (!(await dropOldModels())) throw e;
      await c.put(at(f), fresh);
    });
  }
  await dropOldModels();
}
/** Only once this version has proved itself; until then the last good version may still need its files. */
async function dropOldModels() {
  if ((await readState()).good !== BUILD || self.registration.waiting || self.registration.installing) return false;
  const c = await caches.open(MODELS);
  const keep = new Set(MODEL_URLS.map(at));
  const old = (await c.keys()).filter((r) => !keep.has(r.url));
  await Promise.all(old.map((r) => c.delete(r)));
  return old.length > 0;
}

/** Reads every file back. This is the only basis for saying that something works offline. */
async function readBack(name, files) {
  if (!(await caches.has(name))) return false;
  const c = await caches.open(name);
  for (const f of files) {
    const r = await c.match(at(f));
    try { if (!r) return false; await copyOf(f, r); } catch { await c.delete(at(f)); return false; }
  }
  return true;
}
async function report() {
  let shell = await readBack(SHELL, SHELL_FILES);
  if (!shell) shell = await storeShell().then(() => readBack(SHELL, SHELL_FILES), () => false);
  return { build: BUILD, shell, models: await readBack(MODELS, MODEL_URLS) };
}

/* ---------- life of a version ---------- */

self.addEventListener('install', (e) => e.waitUntil(storeShell().catch(async (err) => {
  await caches.delete(SHELL);
  throw err;
})));

self.addEventListener('activate', (e) => e.waitUntil((async () => {
  const { good } = await readState();
  const keep = new Set([SHELL, MODELS, STATE, good && shellName(good)]);
  if (!self.registration.waiting && !self.registration.installing) {
    for (const k of await caches.keys()) if (k.startsWith(PREFIX) && !keep.has(k)) await caches.delete(k);
  }
  await self.clients.claim();
})()));

let storing = null;
const jobs = {
  /** The page started. From now on this version is the one to fall back to. */
  async healthy({ build }) {
    const s = await readState();
    if (build !== BUILD || s.good === BUILD) return null;
    await writeState({ good: BUILD, trying: null, tries: 0 });
    if (s.good) await caches.delete(shellName(s.good));
    return null;
  },
  async 'store-models'() {
    let problem = null;
    await (storing ??= storeModels().finally(() => { storing = null; })).catch((e) => { problem = String(e?.name === 'QuotaExceededError' ? 'full' : e?.message ?? e); });
    return { ...(await report()), problem };
  },
  check: report,
  async activate() { await self.skipWaiting(); return null; },
};
self.addEventListener('message', (e) => {
  const job = jobs[e.data?.type];
  if (job) e.waitUntil(job(e.data).then((r) => e.ports[0]?.postMessage(r), () => e.ports[0]?.postMessage(null)));
});

/* ---------- serving ---------- */

const stored = async (name, file) => ((await caches.has(name)) ? (await caches.open(name)).match(at(file)) : undefined);

async function page(request) {
  const own = await stored(SHELL, './');
  const s = await readState();
  if (own && s.good === BUILD) return own;
  const tries = s.trying === BUILD ? s.tries : 0;
  if (tries >= 2) {
    // This version was opened twice and never got going.
    const other = (s.good && s.good !== BUILD && (await stored(shellName(s.good), './'))) || (await fetch(request).catch(() => null));
    if (other?.ok) return other;
  }
  await writeState({ ...s, trying: BUILD, tries: tries + 1 }).catch(() => undefined);
  return own ?? fetch(request);
}

self.addEventListener('fetch', (e) => {
  const { request } = e;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== location.origin || request.headers.has('range')) return;
  url.search = url.hash = '';
  if (request.mode === 'navigate') {
    if (url.href === at('./') || url.href === at('index.html')) e.respondWith(page(request));
    // A wrong address while offline leads to the app instead of a browser error.
    else e.respondWith(fetch(request).catch(() => Response.redirect(at('./'))));
    return;
  }
  const name = MODEL_URLS.some((f) => at(f) === url.href) || url.href.startsWith(at('vision/')) ? MODELS : SHELL_FILES.some((f) => at(f) === url.href) ? SHELL : null;
  if (name) e.respondWith((async () => (await caches.has(name)) && (await (await caches.open(name)).match(url.href)) || fetch(request))());
});
