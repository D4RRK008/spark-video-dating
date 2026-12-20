// AI face age estimation, run on our own server (no third party sees the selfie).
// Uses @vladmandic/human (MIT) with the TensorFlow.js WASM backend: no GPU or native add-ons needed.
//
// This is an estimate, not proof of age. Typical error is several years, so we only auto-approve
// people who look clearly older than 18 (AGE_CHECK_PASS_AT, default 25) and send everyone else
// to a human moderator. It does not replace ID verification where the law requires it.
const fs = require('fs');
const path = require('path');
const jpeg = require('jpeg-js');

const MAX_SIDE = 1280; // reject anything bigger; the page sends at most 640px

let humanPromise = null;
let queue = Promise.resolve(); // one detection at a time keeps memory bounded

// Node's fetch can't read file:// URLs, which is how the models are loaded from node_modules.
function enableFileFetch() {
  if (globalThis.fetch.__sparkFile) return;
  const realFetch = globalThis.fetch;
  const fileFetch = async (url, opts) => {
    const u = typeof url === 'string' ? url : url?.url ?? String(url);
    if (!u.startsWith('file://')) return realFetch(url, opts);
    const buf = await fs.promises.readFile(new URL(u));
    return new Response(buf, { status: 200 });
  };
  fileFetch.__sparkFile = true;
  globalThis.fetch = fileFetch;
}

function packageDir(name) {
  for (const dir of module.paths) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
  }
  throw new Error(`Package ${name} is not installed`);
}

function load() {
  if (humanPromise) return humanPromise;
  humanPromise = (async () => {
    enableFileFetch();
    // Load by file path: the library's package "exports" map doesn't allow these subpaths.
    const humanDir = packageDir('@vladmandic/human');
    const wasmDir = packageDir('@tensorflow/tfjs-backend-wasm');
    const { Human } = require(path.join(humanDir, 'dist', 'human.node-wasm.js'));
    const human = new Human({
      backend: 'wasm',
      wasmPath: path.join(wasmDir, 'dist') + path.sep,
      modelBasePath: 'file://' + path.join(humanDir, 'models') + '/',
      debug: false,
      cacheSensitivity: 0, // every check is a fresh image
      face: {
        enabled: true,
        detector: { maxDetected: 3, rotation: false, minConfidence: 0.5 },
        mesh: { enabled: true },
        iris: { enabled: false },
        description: { enabled: true }, // age
        emotion: { enabled: false },
        antispoof: { enabled: true },   // photo of a screen/print?
        liveness: { enabled: true },
      },
      body: { enabled: false }, hand: { enabled: false }, object: { enabled: false },
      gesture: { enabled: false }, segmentation: { enabled: false },
    });
    await human.load();
    await human.warmup().catch(() => {});
    console.log(`[age-check] models loaded (backend: ${human.tf.getBackend()})`);
    return human;
  })().catch(err => { humanPromise = null; throw err; });
  return humanPromise;
}

// Decode a JPEG and run face analysis. Runs one image at a time (see queue).
function detectFaces(jpegBuffer, maxSide = MAX_SIDE) {
  const job = queue.then(async () => {
    const human = await load();
    let img;
    try {
      img = jpeg.decode(jpegBuffer, { useTArray: true, formatAsRGBA: false, maxResolutionInMP: 2.5, maxMemoryUsageInMB: 64 });
    } catch {
      return { ok: false, reason: 'bad-image' };
    }
    if (img.width > maxSide || img.height > maxSide || img.width < 160 || img.height < 160)
      return { ok: false, reason: 'bad-size' };
    const tensor = human.tf.tidy(() =>
      human.tf.expandDims(human.tf.tensor3d(img.data, [img.height, img.width, 3], 'int32'), 0));
    let result;
    try {
      result = await human.detect(tensor);
    } finally {
      tensor.dispose();
    }
    const faces = result.face.filter(f => f.score >= 0.5).sort((a, b) => b.box[2] * b.box[3] - a.box[2] * a.box[3]);
    return { ok: true, width: img.width, height: img.height, faces };
  });
  queue = job.catch(() => {});
  return job;
}

/**
 * Analyze a selfie. Resolves to
 *   { ok: false, reason }                          - unusable photo (no face, several faces, too small...)
 *   { ok: true, age, real, live, faceScore }       - one clear face
 */
async function analyze(jpegBuffer) {
  const r = await detectFaces(jpegBuffer);
  if (!r.ok) return r;
  const faces = r.faces.filter(f => f.score >= 0.6);
  if (faces.length === 0) return { ok: false, reason: 'no-face' };
  if (faces.length > 1) return { ok: false, reason: 'many-faces' };
  const f = faces[0];
  const [, , w, h] = f.box;
  if (Math.min(w, h) < Math.min(r.width, r.height) * 0.2) return { ok: false, reason: 'too-far' };
  if (typeof f.age !== 'number') return { ok: false, reason: 'no-face' };
  return { ok: true, age: f.age, real: f.real ?? null, live: f.live ?? null, faceScore: f.score, embedding: f.embedding };
}

/**
 * Compare the face on an ID document with a selfie, as a hint for the moderator (not a decision).
 * Resolves to { docFaces, selfieFaces, selfieAge, similarity (0..1 or null) }.
 */
async function compareIdToSelfie(docJpeg, selfieJpeg) {
  const human = await load();
  const doc = await detectFaces(docJpeg, 1600);
  const selfie = await detectFaces(selfieJpeg, 1600);
  const d = doc.ok ? doc.faces[0] : null;
  const s = selfie.ok ? selfie.faces[0] : null;
  let similarity = null;
  if (d?.embedding?.length && s?.embedding?.length) similarity = human.match.similarity(d.embedding, s.embedding);
  return {
    docOk: doc.ok,
    docWidth: doc.width ?? 0,
    docHeight: doc.height ?? 0,
    docFaces: doc.ok ? doc.faces.length : 0,
    selfieOk: selfie.ok,
    selfieFaces: selfie.ok ? selfie.faces.filter(f => f.score >= 0.6).length : 0,
    // how much of the selfie the face fills (0..1), to catch people standing far away
    selfieFaceSize: s ? Math.min(s.box[2], s.box[3]) / Math.min(selfie.width, selfie.height) : 0,
    selfieAge: s?.age ?? null,
    selfieReal: s?.real ?? null,   // anti-spoofing: low means it may be a photo of a photo or a screen
    selfieLive: s?.live ?? null,
    docAge: d?.age ?? null,
    similarity,
  };
}

module.exports = { analyze, compareIdToSelfie, load };
