/* Lumina — montage sur l'ordinateur (WebCodecs, gratuit, rapide).
   Le serveur ne fait que découper les vidéos et mixer le son ; ton ordinateur fait l'image. */
(() => {
  const FPS = 25, FRAME_US = 40000;

  const supported = () => typeof window.VideoEncoder === "function" && typeof window.VideoDecoder === "function" &&
    typeof window.VideoFrame === "function" && typeof window.MP4Box === "object" && typeof window.Mp4Muxer === "object";

  /* ---------- lecture d'un MP4 (mp4box) ---------- */
  function demux(buf, kind) {
    return new Promise((resolve, reject) => {
      const f = MP4Box.createFile();
      let info = null, track = null;
      const samples = [];
      f.onError = (e) => reject(new Error("Fichier vidéo illisible : " + e));
      f.onReady = (i) => {
        info = i;
        track = kind === "audio" ? i.audioTracks[0] : i.videoTracks[0];
        if (!track) return;
        f.setExtractionOptions(track.id, null, { nbSamples: 1e9 });
        f.start();
      };
      f.onSamples = (id, u, s) => { for (const x of s) samples.push(x); };
      buf.fileStart = 0;
      try { f.appendBuffer(buf); f.flush(); } catch (e) { return reject(e); }
      if (!track) return reject(new Error("Aucune piste " + kind + " dans le fichier"));
      const entry = f.getTrackById(track.id).mdia.minf.stbl.stsd.entries[0];
      let description;
      if (kind === "audio") {
        try { description = entry.esds.esd.descs[0].descs[0].data; } catch (e) { description = undefined; }
      } else {
        const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
        if (box) {
          const ds = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
          box.write(ds);
          description = new Uint8Array(ds.buffer, 8);
        }
      }
      resolve({ info, track, samples, description, entry });
    });
  }

  /* ---------- décodeur avec contrôle du débit ---------- */
  class FrameSource {
    constructor(clip) {
      this.c = clip; this.i = 0; this.q = []; this.flushed = false; this.err = null; this.wake = null;
      const ping = () => { const w = this.wake; this.wake = null; w && w(); };
      this.dec = new VideoDecoder({
        output: (f) => { this.q.push(f); ping(); },
        error: (e) => { this.err = e; ping(); },
      });
      this.dec.addEventListener("dequeue", ping);
      this.dec.configure(clip.config);
    }
    async next() {
      while (!this.q.length) {
        if (this.err) throw this.err;
        if (this.i < this.c.chunks.length) {
          while (this.i < this.c.chunks.length && this.dec.decodeQueueSize < 6 && this.q.length < 4) this.dec.decode(this.c.chunks[this.i++]);
          if (!this.q.length) await new Promise((r) => { this.wake = r; setTimeout(r, 200); });
        } else if (!this.flushed) {
          this.flushed = true;
          await this.dec.flush();
        } else return null;
      }
      return this.q.shift();
    }
    close() { for (const f of this.q) f.close(); this.q = []; try { this.dec.close(); } catch (e) {} }
  }

  async function prepareClip(buf) {
    const d = await demux(buf, "video");
    const ts = d.track.timescale;
    let min = Infinity;
    for (const s of d.samples) min = Math.min(min, s.cts);
    const chunks = d.samples.map((s) => new EncodedVideoChunk({
      type: s.is_sync ? "key" : "delta",
      timestamp: Math.round(((s.cts - min) * 1e6) / ts),
      duration: Math.round((s.duration * 1e6) / ts),
      data: s.data,
    }));
    // le premier morceau doit être une image clé
    const k = chunks.findIndex((c) => c.type === "key");
    if (k < 0) throw new Error("vidéo sans image clé");
    const used = chunks.slice(k);
    let end = 0;
    for (const c of used) end = Math.max(end, c.timestamp + (c.duration || 0));
    const config = { codec: d.track.codec, codedWidth: d.track.video.width, codedHeight: d.track.video.height, description: d.description,
      hardwareAcceleration: "no-preference" };
    const ok = await VideoDecoder.isConfigSupported(config).catch(() => ({ supported: false }));
    if (!ok.supported) throw new Error("format vidéo non lu par Chrome (" + d.track.codec + ")");
    return { chunks: used, config, len: Math.max(0.2, end / 1e6), w: d.track.video.width, h: d.track.video.height };
  }

  /* ---------- effets (équivalents du montage serveur) ---------- */
  const LOOKS = {
    aucun: { f: "none", tint: null },
    chaud: { f: "contrast(1.04) saturate(1.08) brightness(1.01)", tint: "rgba(255,150,60,0.16)" },
    nuit: { f: "contrast(1.05) saturate(0.9) brightness(0.97)", tint: "rgba(40,80,210,0.20)" },
    or: { f: "contrast(1.06) saturate(1.1)", tint: "rgba(255,185,50,0.22)" },
    dramatique: { f: "contrast(1.12) saturate(0.88) brightness(0.98)", tint: "rgba(70,100,170,0.10)" },
    cinema: { f: "contrast(1.08) saturate(0.95)", tint: "rgba(255,140,80,0.10)" },
  };

  function vignetteLayer(W, H) {
    const c = document.createElement("canvas"); c.width = W; c.height = H;
    const g = c.getContext("2d");
    const r = Math.hypot(W, H) / 2;
    const grd = g.createRadialGradient(W / 2, H / 2, r * 0.45, W / 2, H / 2, r);
    grd.addColorStop(0, "rgba(0,0,0,0)"); grd.addColorStop(0.6, "rgba(0,0,0,0.22)"); grd.addColorStop(1, "rgba(0,0,0,0.62)");
    g.fillStyle = grd; g.fillRect(0, 0, W, H);
    return c;
  }

  /* ---------- utilitaires ---------- */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Téléchargement patient : si internet coupe, on attend et on réessaie (jusqu'à ~8 min) au lieu d'abandonner.
  async function fetchBuf(url, hdrs, tries = 3, onWait) {
    let last, netFails = 0, httpFails = 0;
    const t0 = Date.now();
    while (true) {
      try {
        const r = await fetch(url, { headers: hdrs, cache: "no-store" });
        if (!r.ok) {
          let m = "HTTP " + r.status; try { m = (await r.json()).error || m; } catch (e) {}
          const err = new Error(m); err.http = r.status; throw err;
        }
        return await r.arrayBuffer();
      } catch (e) {
        last = e;
        if (e.http) {
          if (/introuvable/i.test(e.message) || ++httpFails >= tries) throw e;
          if (e.http >= 500 && e.http !== 503 && e.http !== 502 && httpFails >= 2) throw e;
          await sleep(2000 * httpFails);
          continue;
        }
        // coupure réseau (« Failed to fetch ») : on patiente
        netFails++;
        if (Date.now() - t0 > 8 * 60000) { const err = new Error("Internet coupé trop longtemps. Vérifie ta connexion puis relance le montage."); err.net = true; throw err; }
        if (!navigator.onLine) {
          onWait && onWait("Connexion internet perdue… le montage reprendra tout seul dès qu'elle revient.");
          await new Promise((r) => { const f = () => { window.removeEventListener("online", f); r(); }; window.addEventListener("online", f); setTimeout(f, 30000); });
        } else {
          const w = Math.min(30, 2 * netFails);
          onWait && onWait(`Connexion instable, nouvel essai dans ${w} s… (le montage continue ensuite)`);
          await sleep(w * 1000);
        }
      }
    }
  }

  async function pickEncoder(W, H, bitrate) {
    for (const codec of ["avc1.640028", "avc1.4d0028", "avc1.42e028", "avc1.640032"]) {
      for (const hw of ["prefer-hardware", "no-preference"]) {
        const cfg = { codec, width: W, height: H, bitrate, framerate: FPS, bitrateMode: "variable", hardwareAcceleration: hw, avc: { format: "avc" }, latencyMode: "quality" };
        const r = await VideoEncoder.isConfigSupported(cfg).catch(() => ({ supported: false }));
        if (r.supported) return cfg;
      }
    }
    throw new Error("Ton navigateur ne sait pas encoder en H.264. Utilise Google Chrome à jour.");
  }

  /* ---------- le montage ---------- */
  async function render(o) {
    const { sb, res, opt, hdrs, onProgress, isCancelled, fileHandle, audioReady } = o;
    const W = res === "720" ? 1280 : 1920, H = res === "720" ? 720 : 1080;
    const total = sb.duration, totalFrames = Math.round(total * FPS);
    const scenes = sb.scenes.filter((s) => s.clip);
    if (!scenes.length) throw new Error("Aucune scène à monter.");
    const ranges = scenes.map((s, n) => {
      const a = n === 0 ? 0 : Math.round(s.start * FPS);
      const b = n === scenes.length - 1 ? totalFrames : Math.round(scenes[n + 1].start * FPS);
      return [a, Math.max(a + 1, b)];
    });

    // sortie
    let writable = null, target;
    if (fileHandle) { writable = await fileHandle.createWritable(); target = new Mp4Muxer.FileSystemWritableFileStreamTarget(writable); }
    else target = new Mp4Muxer.ArrayBufferTarget();

    const encCfg = await pickEncoder(W, H, res === "720" ? 3_500_000 : 6_000_000);
    let muxer = null, audioMeta = null, audio = null, aIdx = 0;
    const pendingVideo = [];
    let encErr = null;
    const encWake = { fn: null };
    const enc = new VideoEncoder({
      output: (chunk, meta) => { pendingVideo.push([chunk, meta]); flushPending(); },
      error: (e) => { encErr = e; },
    });
    enc.addEventListener("dequeue", () => { const w = encWake.fn; encWake.fn = null; w && w(); });
    enc.configure(encCfg);

    // le son doit être connu avant de créer le fichier (paramètres de la piste audio)
    onProgress(0, "Préparation du son…");
    audio = await audioReady();
    if (isCancelled()) throw new Error("annulé");
    muxer = new Mp4Muxer.Muxer({
      target, fastStart: false, firstTimestampBehavior: "offset",
      video: { codec: "avc", width: W, height: H, frameRate: FPS },
      audio: { codec: "aac", numberOfChannels: audio.ch, sampleRate: audio.sr },
    });
    audioMeta = { decoderConfig: { codec: audio.codec, numberOfChannels: audio.ch, sampleRate: audio.sr, description: audio.description } };

    function flushPending() {
      while (pendingVideo.length) { const [c, m] = pendingVideo.shift(); muxer.addVideoChunk(c, m); }
    }
    function pushAudio(untilSec) {
      const ts = audio.ts;
      while (aIdx < audio.samples.length) {
        const s = audio.samples[aIdx];
        const t = s.cts / ts;
        if (t > untilSec) break;
        muxer.addAudioChunkRaw(s.data, "key", Math.round((s.cts * 1e6) / ts), Math.round((s.duration * 1e6) / ts), aIdx === 0 ? audioMeta : undefined);
        aIdx++;
      }
    }

    const canvas = document.createElement("canvas"); canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext("2d", { alpha: false, desynchronized: true });
    ctx.imageSmoothingQuality = "medium";
    const look = LOOKS[opt.grade] || LOOKS.aucun;
    const vig = opt.vignette ? vignetteLayer(W, H) : null;
    const zoom = opt.pan ? 1.12 : 1.0;
    const fade = Math.max(0, +opt.fade || 0);

    // téléchargements en avance (3 plans)
    const cache = new Map();
    const AHEAD = 5;
    let lastP = 0;
    const waitMsg = (m) => onProgress(lastP, m);
    const getBuf = (n) => {
      if (!cache.has(n)) {
        const s = scenes[n];
        const p = (async () => {
          let last;
          for (let alt = 0; alt < 3; alt++) {
            try { return await fetchBuf(`/api/project/${sb.id}/clip/${s.i}?res=${res}&alt=${alt}`, hdrs, 3, waitMsg); }
            catch (e) { last = e; if (e.net || /introuvable/i.test(e.message)) break; }
          }
          throw last;
        })();
        p.catch(() => {});
        cache.set(n, p);
      }
      return cache.get(n);
    };

    onProgress(0, "Téléchargement des premiers plans…");
    const t0 = performance.now();
    let framesDone = 0, bytesIn = 0;
    for (let n = 0; n < scenes.length; n++) {
      if (isCancelled()) throw new Error("annulé");
      for (let k = n; k < Math.min(scenes.length, n + AHEAD); k++) getBuf(k);
      const [fa, fb] = ranges[n];
      const D = (fb - fa) / FPS;
      let clip = null, lastErr = null;
      for (let attempt = 0; attempt < 2 && !clip; attempt++) {
        try {
          const buf = await getBuf(n);
          bytesIn += buf.byteLength;
          clip = await prepareClip(buf);
        } catch (e) {
          lastErr = e; cache.delete(n);
          if (attempt === 0) {
            // on retente avec une autre vidéo du même plan
            const s = scenes[n];
            const p2 = fetchBuf(`/api/project/${sb.id}/clip/${s.i}?res=${res}&alt=1`, hdrs, 3, waitMsg); p2.catch(() => {});
            cache.set(n, p2);
          }
        }
      }
      cache.delete(n);
      if (!clip) throw new Error(`Plan ${n + 1} : ${lastErr ? lastErr.message : "vidéo indisponible"}`);

      // cadrage (cover + zoom) et sens du mouvement
      const mode = n % 4;
      const sc = Math.max((W * zoom) / clip.w, (H * zoom) / clip.h);
      const sw = W / sc, sh = H / sc, ox = Math.max(0, clip.w - sw), oy = Math.max(0, clip.h - sh);

      let src = new FrameSource(clip), base = 0, cur = null, nxt = await src.next();
      try {
        for (let f = fa; f < fb; f++) {
          if (encErr) throw encErr;
          const local = (f - fa) / FPS;
          let t = local - base;
          // on avance jusqu'à l'image qui correspond à ce moment
          while (true) {
            while (nxt && nxt.timestamp / 1e6 <= t + 1e-4) { if (cur) cur.close(); cur = nxt; nxt = await src.next(); }
            if (!nxt && t >= clip.len && clip.len > 0.3) {
              // vidéo trop courte : on la relance depuis le début
              src.close(); base += clip.len; t = local - base;
              src = new FrameSource(clip); nxt = await src.next();
              continue;
            }
            break;
          }
          if (!cur) { cur = nxt; nxt = await src.next(); }
          if (!cur) throw new Error(`Plan ${n + 1} : aucune image décodée`);

          const p = D > 0 ? local / D : 0;
          const x = zoom > 1 ? [ox * p, ox * (1 - p), ox / 2, ox / 2][mode] : ox / 2;
          const y = zoom > 1 ? [oy / 2, oy / 2, oy * p, oy * (1 - p)][mode] : oy / 2;
          ctx.filter = look.f;
          ctx.drawImage(cur, x, y, sw, sh, 0, 0, W, H);
          ctx.filter = "none";
          if (look.tint) { ctx.globalCompositeOperation = "soft-light"; ctx.fillStyle = look.tint; ctx.fillRect(0, 0, W, H); ctx.globalCompositeOperation = "source-over"; }
          if (vig) ctx.drawImage(vig, 0, 0);
          if (fade > 0 && D > 2 * fade + 0.2) {
            const a = local < fade ? 1 - local / fade : local > D - fade ? (local - (D - fade)) / fade : 0;
            if (a > 0) { ctx.fillStyle = `rgba(0,0,0,${Math.min(1, a).toFixed(3)})`; ctx.fillRect(0, 0, W, H); }
          }
          const vf = new VideoFrame(canvas, { timestamp: f * FRAME_US, duration: FRAME_US });
          enc.encode(vf, { keyFrame: f % (FPS * 2) === 0 });
          vf.close();
          while (enc.encodeQueueSize > 4) await new Promise((r) => { encWake.fn = r; setTimeout(r, 100); });
          framesDone++;
        }
      } finally {
        if (cur) cur.close(); if (nxt) nxt.close(); src.close();
      }
      flushPending();
      pushAudio(fb / FPS - 0.05);
      const el = (performance.now() - t0) / 1000;
      const speed = framesDone / FPS / Math.max(0.1, el);
      const left = (totalFrames - framesDone) / FPS / Math.max(0.01, speed);
      lastP = framesDone / totalFrames;
      onProgress(framesDone / totalFrames, `Plan ${n + 1}/${scenes.length} · ${speed.toFixed(1).replace(".", ",")}× la vitesse réelle${n >= 2 ? " · encore ~" + Math.max(1, Math.round(left / 60)) + " min" : ""}`, { speed, mb: bytesIn / 1e6 });
    }

    onProgress(0.995, "Finalisation du fichier…");
    await enc.flush();
    flushPending();
    pushAudio(1e9);
    enc.close();
    muxer.finalize();
    let blob = null;
    if (writable) await writable.close();
    else blob = new Blob([target.buffer], { type: "video/mp4" });
    return { secs: (performance.now() - t0) / 1000, blob, mb: bytesIn / 1e6 };
  }

  async function loadAudio(buf) {
    const d = await demux(buf, "audio");
    const a = d.track.audio || {};
    return { samples: d.samples, ts: d.track.timescale, codec: d.track.codec || "mp4a.40.2", ch: a.channel_count || 2, sr: a.sample_rate || 48000, description: d.description };
  }

  window.LuminaLocal = { supported, render, loadAudio, fetchBuf };
})();
