/* Lumina — habillage animé dessiné sur le serveur.
   On reprend EXACTEMENT le dessin du montage sur l'ordinateur (static/local.js) avec un canevas Node,
   puis chaque animation devient un petit clip transparent que ffmpeg pose sur les plans.
   Entrée (stdin, JSON) : { W, H, fps, base, pw, overlays: [...], clips: [{ ov, t0, t1, out }] } */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { spawn } = require("child_process");
const { createCanvas, GlobalFonts, loadImage, Image } = require("@napi-rs/canvas");

const HERE = __dirname;
const FONTS = {
  Unbounded: ["unbounded-latin-600-normal", "unbounded-latin-700-normal"],
  Montserrat: ["montserrat-latin-500-normal", "montserrat-latin-600-normal", "montserrat-latin-700-normal", "montserrat-latin-800-normal", "montserrat-latin-900-italic"],
  "Barlow Condensed": ["barlow-condensed-latin-700-normal", "barlow-condensed-latin-800-normal"],
  Anton: ["anton-latin-400-normal"],
  "Inter Tight": ["inter-tight-latin-500-normal", "inter-tight-latin-600-normal", "inter-tight-latin-700-normal"],
  "Playfair Display": ["playfair-display-latin-600-italic"],
  "Cormorant Garamond": ["cormorant-garamond-latin-500-normal", "cormorant-garamond-latin-600-normal", "cormorant-garamond-latin-500-italic"],
  "Special Elite": ["special-elite-latin-400-normal"],
  "Plus Jakarta Sans": ["plus-jakarta-sans-latin-500-normal", "plus-jakarta-sans-latin-600-normal", "plus-jakarta-sans-latin-700-normal"],
  Manrope: ["manrope-latin-400-normal", "manrope-latin-500-normal", "manrope-latin-600-normal", "manrope-latin-700-normal", "manrope-latin-800-normal"],
  "Noto Color Emoji": ["noto-color-emoji-emoji-400-normal"],
};
for (const [fam, files] of Object.entries(FONTS)) for (const f of files) {
  const p = path.join(HERE, "fonts", f + ".woff2");
  if (fs.existsSync(p)) GlobalFonts.registerFromPath(p, fam);
}

function readStdin() {
  return new Promise((res) => { let s = ""; process.stdin.setEncoding("utf8"); process.stdin.on("data", (d) => (s += d)); process.stdin.on("end", () => res(s)); });
}

function makeEnv(base, pw) {
  // le strict nécessaire du navigateur pour faire tourner local.js
  const mkCanvas = (w, h) => createCanvas(Math.max(1, Math.ceil(w || 300)), Math.max(1, Math.ceil(h || 150)));
  const document = {
    fonts: { load: async () => [], ready: Promise.resolve() },
    createElement: (tag) => {
      if (tag !== "canvas") return {};
      let c = mkCanvas(300, 150);
      // local.js règle width/height après coup
      return new Proxy({}, {
        get(_, k) { if (k === "__c") return c; const v = c[k]; return typeof v === "function" ? v.bind(c) : v; },
        set(_, k, v) { if (k === "width") c = mkCanvas(v, c.height); else if (k === "height") c = mkCanvas(c.width, v); else c[k] = v; return true; },
      });
    },
  };
  class OffscreenCanvas { constructor(w, h) { return mkCanvas(w, h); } }
  const myFetch = async (url, opt) => {
    url = String(url);
    if (url.startsWith("/static/")) {
      const p = path.join(HERE, "..", url.split("?")[0]);
      const buf = fs.readFileSync(p);
      return { ok: true, status: 200, json: async () => JSON.parse(buf.toString("utf8")), blob: async () => buf, arrayBuffer: async () => buf };
    }
    const full = url.startsWith("http") ? url : base + url;
    const h = Object.assign({}, (opt && opt.headers) || {}, pw ? { "X-App-Password": pw } : {});
    const r = await fetch(full, { headers: h });
    const buf = Buffer.from(await r.arrayBuffer());
    return { ok: r.ok, status: r.status, json: async () => JSON.parse(buf.toString("utf8")), blob: async () => buf, arrayBuffer: async () => buf };
  };
  const createImageBitmap = async (src) => {
    if (src && src.__c) return src.__c;
    if (Buffer.isBuffer(src)) return loadImage(src);
    return src;
  };
  const win = {
    document, OffscreenCanvas, createImageBitmap, fetch: myFetch, Image, performance: { now: () => Date.now() },
    setTimeout, clearTimeout, console, Math, JSON, Promise, Date, Object, Array, String, Number, Set, Map, RegExp, Uint8Array,
    MP4Box: {}, Mp4Muxer: {}, DataStream: function () {}, navigator: { userAgent: "node" },
  };
  win.window = win; win.self = win; win.globalThis = win;
  return win;
}

async function main() {
  const job = JSON.parse(await readStdin());
  const W = job.W, H = job.H, FPS = job.fps || 25;
  const win = makeEnv(job.base || "http://127.0.0.1:10000", job.pw || "");
  vm.createContext(win);
  vm.runInContext(fs.readFileSync(path.join(HERE, "..", "static", "local.js"), "utf8"), win, { filename: "local.js" });
  const L = win.LuminaLocal;
  if (job.gfx) L.gfxSet(job.gfx);
  const ovs = job.overlays || [];
  try { await L.loadMaps(ovs.filter((o) => o.kind === "g_carte"), {}); } catch (e) { console.error("cartes :", e.message); }
  const cv = createCanvas(W, H), ctx = cv.getContext("2d");
  let n = 0;
  for (const c of job.clips || []) {
    const ov = ovs[c.ov];
    const frames = Math.max(1, Math.round((c.t1 - c.t0) * FPS));
    const ff = spawn("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${W}x${H}`, "-r", String(FPS),
      "-i", "-", "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-b:v", "0", "-crf", "18", "-deadline", "realtime",
      "-cpu-used", "8", "-row-mt", "1", "-threads", "2", "-auto-alt-ref", "0", "-f", "webm", c.out + ".part"], { stdio: ["pipe", "ignore", "inherit"] });
    const done = new Promise((res, rej) => ff.on("close", (code) => (code === 0 ? res() : rej(new Error("ffmpeg " + code)))));
    for (let f = 0; f < frames; f++) {
      const t = c.t0 + f / FPS;
      ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.clearRect(0, 0, W, H);
      try { L.drawOverlay(ctx, ov, t, W, H); } catch (e) { if (f === 0) console.error("dessin", ov.kind, e.message); }
      const px = ctx.getImageData(0, 0, W, H).data;
      if (!ff.stdin.write(Buffer.from(px.buffer, px.byteOffset, px.byteLength))) await new Promise((r) => ff.stdin.once("drain", r));
    }
    ff.stdin.end();
    await done;
    fs.renameSync(c.out + ".part", c.out);
    n++;
    process.stdout.write(JSON.stringify({ done: n, of: job.clips.length }) + "\n");
  }
}

main().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
