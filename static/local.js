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

  /* ---------- le « look » : étalonnage cinéma sur la carte graphique (WebGL) ---------- */
  // temp: chaud(+)/froid(-) · con: contraste · sat: saturation · exp: luminosité · glow: halo lumineux
  // split: ombres bleutées / hautes lumières orangées · lift: noirs relevés (rendu doux)
  const LOOKS = {
    aucun: { temp: 0, tint: 0, con: 1.04, sat: 1.02, exp: 0, glow: 0.15, split: 0, lift: 0.0 },
    chaud: { temp: 0.55, tint: 0.05, con: 1.14, sat: 1.18, exp: 0.02, glow: 0.45, split: 0.25, lift: 0.03 },
    nuit: { temp: -0.6, tint: 0.1, con: 1.16, sat: 0.92, exp: -0.05, glow: 0.35, split: 0.35, lift: 0.04 },
    or: { temp: 0.8, tint: 0.12, con: 1.16, sat: 1.15, exp: 0.03, glow: 0.65, split: 0.2, lift: 0.04 },
    dramatique: { temp: -0.15, tint: 0, con: 1.32, sat: 0.82, exp: -0.04, glow: 0.3, split: 0.45, lift: 0.0 },
    cinema: { temp: 0.1, tint: 0, con: 1.22, sat: 1.0, exp: 0, glow: 0.35, split: 0.7, lift: 0.03 },
  };

  const VS = `#version 300 es
  in vec2 p; out vec2 v;
  void main(){ v = vec2(p.x*0.5+0.5, 0.5-p.y*0.5); gl_Position = vec4(p,0.,1.); }`;
  const FS = `#version 300 es
  precision highp float;
  in vec2 v; out vec4 o;
  uniform sampler2D A, B;
  uniform vec4 rA, rB;
  uniform float mixv, black, flash, slide, time, vig, grain, glow, temp, tint, sat, con, ex, split, lift, parts;
  uniform vec2 res;
  float h(vec2 q){ return fract(sin(dot(q, vec2(12.9898,78.233)))*43758.5453); }
  vec3 tap(sampler2D t, vec4 r, float lod){ return textureLod(t, r.xy + v*r.zw, lod).rgb; }
  vec3 bloom(sampler2D t, vec4 r){ return (tap(t,r,3.5)+tap(t,r,5.0)+tap(t,r,6.5))/3.0; }
  void main(){
    vec3 c, g;
    if (slide > 0.001 && slide < 0.999) {
      // glissé rapide avec flou de mouvement : l'ancien plan sort à gauche, le nouveau entre par la droite
      float sp = sin(3.14159 * slide) * 0.09;
      vec3 acc = vec3(0.0);
      for (int i = -4; i <= 4; i++) {
        float s = clamp(v.x + slide + float(i) * sp / 4.0, 0.0, 1.999);
        acc += s < 1.0 ? textureLod(B, rB.xy + vec2(s, v.y) * rB.zw, 0.0).rgb : textureLod(A, rA.xy + vec2(s - 1.0, v.y) * rA.zw, 0.0).rgb;
      }
      c = acc / 9.0; g = c;
    } else {
      c = tap(A, rA, 0.0); g = bloom(A, rA);
      if (mixv < 0.999) { c = mix(tap(B, rB, 0.0), c, mixv); g = mix(bloom(B, rB), g, mixv); }
    }
    // halo lumineux (les zones claires « rayonnent »)
    vec3 bl = max(g - 0.45, 0.0) * 1.8;
    c = 1.0 - (1.0 - c) * (1.0 - clamp(bl * glow, 0.0, 1.0));
    c += mix(c, g, 0.5) * glow * 0.08;
    // température / teinte
    c *= vec3(1.0 + temp*0.15, 1.0 + tint*0.04, 1.0 - temp*0.20);
    c += ex;
    // contraste doux (courbe en S) + noirs relevés
    c = clamp(c, 0.0, 1.0);
    vec3 s = c*c*(3.0-2.0*c);
    c = mix(c, s, clamp(con-1.0, 0.0, 1.0)*1.6) ;
    c = (c-0.5)*(1.0+max(con-1.0,0.0)*0.35)+0.5;
    c = lift + c*(1.0-lift);
    // saturation
    float l = dot(c, vec3(0.2126,0.7152,0.0722));
    c = mix(vec3(l), c, sat);
    // ombres bleutées, hautes lumières dorées
    c += split * mix(vec3(-0.025,0.01,0.05), vec3(0.06,0.025,-0.04), smoothstep(0.15,0.85,l));
    // poussière dorée flottante
    if (parts > 0.0) {
      vec2 px = v*res; float acc = 0.0;
      for (int i=0;i<36;i++){
        float fi = float(i);
        float sp = 0.012 + 0.03*h(vec2(fi,3.1));
        vec2 pos = vec2(fract(h(vec2(fi,1.7)) + 0.02*sin(time*0.3+fi)), fract(h(vec2(fi,9.2)) - time*sp));
        float sz = (3.0 + 9.0*h(vec2(fi,5.5))) * res.y/1080.0;
        float d = length(px - pos*res);
        float tw = 0.55 + 0.45*sin(time*(0.8+h(vec2(fi,7.))) + fi*2.0);
        acc += exp(-d*d/(sz*sz)) * tw * (0.35 + 0.65*h(vec2(fi,2.2)));
      }
      c = 1.0 - (1.0-c)*(1.0 - clamp(acc*parts, 0.0, 1.0)*vec3(1.0,0.82,0.45));
    }
    // vignette
    float d = length((v-0.5)*vec2(res.x/res.y,1.0));
    c *= 1.0 - vig*smoothstep(0.35, 1.05, d);
    // grain de film
    c += (h(v*res + fract(time)*917.0) - 0.5) * grain;
    c = mix(c, vec3(1.0), clamp(flash, 0.0, 1.0));
    o = vec4(clamp(c*black, 0.0, 1.0), 1.0);
  }`;

  function makeGL(canvas) {
    const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, preserveDrawingBuffer: true, premultipliedAlpha: false });
    if (!gl) return null;
    const sh = (t, src) => { const x = gl.createShader(t); gl.shaderSource(x, src); gl.compileShader(x); if (!gl.getShaderParameter(x, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(x)); return x; };
    const pr = gl.createProgram();
    gl.attachShader(pr, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, FS)); gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(pr));
    gl.useProgram(pr);
    const buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(pr, "p"); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const U = {}; for (const n of ["A", "B", "rA", "rB", "mixv", "black", "flash", "slide", "time", "vig", "grain", "glow", "temp", "tint", "sat", "con", "ex", "split", "lift", "parts", "res"]) U[n] = gl.getUniformLocation(pr, n);
    const tex = [0, 1].map((k) => { const t = gl.createTexture(); gl.activeTexture(gl.TEXTURE0 + k); gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE); return t; });
    gl.uniform1i(U.A, 0); gl.uniform1i(U.B, 1);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(U.res, canvas.width, canvas.height);
    const last = [null, null];
    function up(k, frame) {
      gl.activeTexture(gl.TEXTURE0 + k);
      if (last[k] === frame) return;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      gl.generateMipmap(gl.TEXTURE_2D);
      last[k] = frame;
    }
    return {
      setLook(L, opt) {
        gl.uniform1f(U.temp, L.temp); gl.uniform1f(U.tint, L.tint); gl.uniform1f(U.sat, L.sat); gl.uniform1f(U.con, L.con);
        gl.uniform1f(U.ex, L.exp); gl.uniform1f(U.glow, L.glow); gl.uniform1f(U.split, L.split); gl.uniform1f(U.lift, L.lift);
        gl.uniform1f(U.vig, opt.vignette ? 0.55 : 0.0); gl.uniform1f(U.grain, 0.035); gl.uniform1f(U.parts, opt.particles ? 1.5 : 0.0);
      },
      draw(fa, ra, fb, rb, m, black, t, flash, slide) {
        gl.uniform1f(U.flash, flash || 0); gl.uniform1f(U.slide, fb && slide ? slide : 0);
        up(0, fa); gl.uniform4f(U.rA, ...ra);
        if (fb && (m < 0.999 || slide)) { up(1, fb); gl.uniform4f(U.rB, ...rb); }
        gl.uniform1f(U.mixv, fb ? m : 1.0); gl.uniform1f(U.black, black); gl.uniform1f(U.time, t);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      },
    };
  }

  // Secours sans WebGL : canvas 2D (rendu plus simple)
  function make2D(canvas) {
    const ctx = canvas.getContext("2d", { alpha: false });
    const W = canvas.width, H = canvas.height;
    let L = null, O = null, vig = null;
    return {
      setLook(l, opt) {
        L = l; O = opt;
        if (opt.vignette) { vig = document.createElement("canvas"); vig.width = W; vig.height = H; const g = vig.getContext("2d"); const r = Math.hypot(W, H) / 2;
          const grd = g.createRadialGradient(W / 2, H / 2, r * 0.45, W / 2, H / 2, r); grd.addColorStop(0, "rgba(0,0,0,0)"); grd.addColorStop(1, "rgba(0,0,0,0.6)"); g.fillStyle = grd; g.fillRect(0, 0, W, H); }
      },
      draw(fa, ra, fb, rb, m, black, t, flash, slide) {
        if (fb && slide > 0.001 && slide < 0.999) { m = 1; ctx.save(); ctx.translate(-slide * W, 0); const fw = fb.displayWidth || fb.width, fh = fb.displayHeight || fb.height; ctx.drawImage(fb, rb[0] * fw, rb[1] * fh, rb[2] * fw, rb[3] * fh, 0, 0, W, H); ctx.translate(W, 0); const aw = fa.displayWidth || fa.width, ah = fa.displayHeight || fa.height; ctx.drawImage(fa, ra[0] * aw, ra[1] * ah, ra[2] * aw, ra[3] * ah, 0, 0, W, H); ctx.restore(); fb = null; return; }
        ctx.filter = `contrast(${L.con}) saturate(${L.sat}) sepia(${Math.max(0, L.temp) * 0.25})`;
        const put = (f, r, a) => { const fw = f.displayWidth || f.width, fh = f.displayHeight || f.height; ctx.globalAlpha = a; ctx.drawImage(f, r[0] * fw, r[1] * fh, r[2] * fw, r[3] * fh, 0, 0, W, H); };
        if (fb && m < 0.999) { put(fb, rb, 1); put(fa, ra, m); } else put(fa, ra, 1);
        ctx.globalAlpha = 1; ctx.filter = "none";
        if (vig) ctx.drawImage(vig, 0, 0);
        if (flash > 0) { ctx.fillStyle = `rgba(255,255,255,${Math.min(1, flash).toFixed(3)})`; ctx.fillRect(0, 0, W, H); }
        if (black < 1) { ctx.fillStyle = `rgba(0,0,0,${(1 - black).toFixed(3)})`; ctx.fillRect(0, 0, W, H); }
      },
    };
  }

  /* ---------- une piste = un plan qui se lit image par image ---------- */
  // cadrage : couverture + zoom animé (z0 -> z1) + direction du mouvement
  function cropRect(w, h, W, H, z0, z1, mode, p, punch) {
    p = Math.min(1, Math.max(0, p));
    const e = punch ? 1 - Math.pow(1 - Math.min(1, p * 3.2), 3) * 0.85 - 0.15 * (1 - p) : p * p * (3 - 2 * p) * 0.35 + p * 0.65;
    const z = z0 + (z1 - z0) * Math.min(1, Math.max(0, e));
    const sc = Math.max((W * z) / w, (H * z) / h);
    const sw = W / sc, sh = H / sc, ox = Math.max(0, w - sw), oy = Math.max(0, h - sh);
    const q = punch ? 0.5 : e;
    const x = [ox * q, ox * (1 - q), ox / 2, ox / 2, ox * q][mode % 5];
    const y = [oy / 2, oy / 2, oy * q, oy * (1 - q), oy * (1 - q)][mode % 5];
    return [x / w, y / h, sw / w, sh / h];
  }

  class Track {
    constructor(clip, mode, span, zoom, fx) {
      this.clip = clip; this.mode = mode; this.span = span; this.fx = fx || "";
      this.z0 = fx === "arret" ? 1.0 : zoom > 1 ? (fx === "video" ? 1.04 : 1.06) : 1.0;
      this.z1 = fx === "arret" ? 1.32 : zoom > 1 ? (fx === "video" ? 1.12 : zoom) : 1.0;
      this.src = new FrameSource(clip); this.base = 0; this.cur = null; this.nxt = null; this.started = false;
    }
    async at(local) {
      if (!this.started) { this.nxt = await this.src.next(); this.started = true; }
      if (this.fx === "arret" && this.cur) return this.cur; // arrêt sur image : on garde la première image
      let t = local - this.base;
      while (true) {
        while (this.nxt && this.nxt.timestamp / 1e6 <= t + 1e-4) { if (this.cur) this.cur.close(); this.cur = this.nxt; this.nxt = await this.src.next(); }
        if (!this.nxt && t >= this.clip.len && this.clip.len > 0.3) {
          this.src.close(); this.base += this.clip.len; t = local - this.base;
          this.src = new FrameSource(this.clip); this.nxt = await this.src.next();
          continue;
        }
        break;
      }
      if (!this.cur) { this.cur = this.nxt; this.nxt = await this.src.next(); }
      if (!this.cur) throw new Error("aucune image décodée");
      return this.cur;
    }
    rect(local) { return cropRect(this.clip.w, this.clip.h, this.W, this.H, this.z0, this.z1, this.mode, local / this.span, this.fx === "arret"); }
    close() { if (this.cur) this.cur.close(); if (this.nxt) this.nxt.close(); this.cur = this.nxt = null; this.src.close(); }
  }

  // Une image fixe (photo, ou arrêt sur image) animée par un zoom lent
  class StillTrack {
    constructor(frame, mode, span, fx) {
      this.f = frame; this.mode = mode; this.span = span; this.fx = fx || "zoom";
      this.w = frame.displayWidth || frame.width; this.h = frame.displayHeight || frame.height;
      this.z0 = this.fx === "arret" ? 1.0 : 1.04; this.z1 = this.fx === "arret" ? 1.3 : 1.2;
    }
    async at() { return this.f; }
    rect(local) { return cropRect(this.w, this.h, this.W, this.H, this.z0, this.z1, this.mode, local / this.span, this.fx === "arret"); }
    close() { try { this.f.close(); } catch (e) {} }
  }

  /* ---------- lecture directe d'un MP4 de l'ordinateur (sans le charger en entier) ---------- */
  class LocalMp4 {
    constructor(file) { this.file = file; }
    static async open(file) { const m = new LocalMp4(file); await m.init(); return m; }
    async init() {
      const f = MP4Box.createFile();
      let ready = null, err = null;
      f.onReady = (i) => { ready = i; };
      f.onError = (e) => { err = e; };
      let pos = 0, guard = 0;
      const size = this.file.size, CH = 2 << 20;
      while (!ready && !err && pos < size && guard++ < 5000) {
        const buf = await this.file.slice(pos, Math.min(size, pos + CH)).arrayBuffer();
        buf.fileStart = pos;
        const next = f.appendBuffer(buf);
        pos = typeof next === "number" && next > pos ? next : pos + buf.byteLength;
      }
      if (!ready) throw new Error("vidéo illisible (" + (err || "format non MP4") + ")");
      const tr = ready.videoTracks[0];
      if (!tr) throw new Error("aucune image dans cette vidéo");
      const trak = f.getTrackById(tr.id);
      const entry = trak.mdia.minf.stbl.stsd.entries[0];
      const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
      let description;
      if (box) { const ds = new DataStream(undefined, 0, DataStream.BIG_ENDIAN); box.write(ds); description = new Uint8Array(ds.buffer, 8); }
      this.config = { codec: tr.codec, codedWidth: tr.video.width, codedHeight: tr.video.height, description, hardwareAcceleration: "no-preference" };
      const ok = await VideoDecoder.isConfigSupported(this.config).catch(() => ({ supported: false }));
      if (!ok.supported) throw new Error("format vidéo non lu par Chrome (" + tr.codec + ")");
      this.ts = tr.timescale; this.w = tr.video.width; this.h = tr.video.height;
      this.samples = (trak.samples || []).map((x) => ({ o: x.offset, s: x.size, c: x.cts, d: x.dts, k: x.is_sync, u: x.duration }));
      if (!this.samples.length) throw new Error("table des images introuvable");
      this.duration = (tr.duration || 0) / tr.timescale || (ready.duration / ready.timescale);
      this.sync = []; this.samples.forEach((x, i) => x.k && this.sync.push(i));
      try { f.stop(); } catch (e) {}
    }
    keyIndexBefore(t) {
      let best = this.sync[0];
      for (const i of this.sync) { if (this.samples[i].c / this.ts <= t + 1e-3) best = i; else break; }
      return best;
    }
    async read(i0, i1) {
      let a = Infinity, b = 0;
      for (let i = i0; i < i1; i++) { const x = this.samples[i]; a = Math.min(a, x.o); b = Math.max(b, x.o + x.s); }
      const buf = await this.file.slice(a, b).arrayBuffer();
      return { buf, a };
    }
    async segment(start, dur) {
      const S = this.samples, ts = this.ts;
      start = Math.max(0, Math.min(start, Math.max(0, this.duration - dur - 0.2)));
      const i0 = this.keyIndexBefore(start);
      let i1 = i0;
      while (i1 < S.length && S[i1].d / ts < start + dur + 0.6) i1++;
      i1 = Math.min(S.length, i1 + 8);
      const { buf, a } = await this.read(i0, i1);
      const chunks = [];
      for (let i = i0; i < i1; i++) {
        const x = S[i];
        chunks.push(new EncodedVideoChunk({ type: x.k ? "key" : "delta", timestamp: Math.round((x.c / ts - start) * 1e6), duration: Math.round((x.u * 1e6) / ts), data: new Uint8Array(buf, x.o - a, x.s) }));
      }
      const avail = Math.min(dur + 0.6, this.duration - start);
      return { chunks, config: this.config, len: Math.max(0.3, avail), w: this.w, h: this.h };
    }
    async keyframe(i) {
      const x = this.samples[i];
      const buf = await this.file.slice(x.o, x.o + x.s).arrayBuffer();
      return decodeOne(this.config, new EncodedVideoChunk({ type: "key", timestamp: 0, data: buf }));
    }
    async frameAt(t) {
      // image exacte à l'instant t (pour un arrêt sur image)
      const seg = await this.segment(t, 0.05);
      const src = new FrameSource(seg);
      let cur = null, n;
      try {
        while ((n = await src.next())) { if (n.timestamp <= 1000 || !cur) { if (cur) cur.close(); cur = n; } else { n.close(); break; } }
      } finally { src.close(); }
      return cur;
    }
  }
  async function decodeOne(config, chunk) {
    let out = null, err = null;
    const dec = new VideoDecoder({ output: (f) => { if (out) out.close(); out = f; }, error: (e) => { err = e; } });
    dec.configure(config); dec.decode(chunk);
    try { await dec.flush(); } catch (e) { err = err || e; }
    try { dec.close(); } catch (e) {}
    if (!out) throw err || new Error("image illisible");
    return out;
  }

  /* ---------- textes à l'écran (même dessin pour l'aperçu et la vidéo) ---------- */
  const ez = (x) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));
  function wrap(ctx, text, maxW) {
    const words = text.split(/\s+/), lines = []; let line = "";
    for (const w of words) { const t = line ? line + " " + w : w; if (ctx.measureText(t).width > maxW && line) { lines.push(line); line = w; } else line = t; }
    if (line) lines.push(line); return lines;
  }
  /* ---- cartes foot : style « chaîne sport » ---- */
  const LIME = "#C8FF2E", PANEL = "rgba(9,12,20,0.88)";
  const easeOut = (x) => 1 - Math.pow(1 - Math.min(1, Math.max(0, x)), 3);
  function rr(ctx, x, y, w, h, r) { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }
  function drawFoot(ctx, ov, lt, W, H) {
    const k = H / 1080, D = ov.dur;
    const inn = easeOut(lt / 0.35), out = easeOut((D - lt) / 0.3), a = Math.min(inn, out);
    ctx.save(); ctx.textBaseline = "alphabetic";
    const ANTON = (px) => `${px * k}px Anton, Impact, "Arial Narrow", sans-serif`;
    const MONT = (w, px) => `${w} ${px * k}px Montserrat, "Plus Jakarta Sans", sans-serif`;
    if (ov.kind === "mot") {
      ctx.fillStyle = `rgba(0,0,0,${0.28 * a})`; ctx.fillRect(0, 0, W, H);
      const sc = 1 + 0.35 * (1 - easeOut(lt / 0.22));
      ctx.translate(W / 2, H / 2); ctx.scale(sc, sc);
      const shake = lt < 0.25 ? (Math.sin(lt * 90) * 6 * k * (1 - lt / 0.25)) : 0;
      ctx.globalAlpha = a; ctx.textAlign = "center"; ctx.font = ANTON(190); ctx.letterSpacing = `${2 * k}px`;
      ctx.shadowColor = "rgba(0,0,0,0.55)"; ctx.shadowBlur = 30 * k; ctx.fillStyle = "#fff";
      ctx.fillText(ov.title, shake, 60 * k);
      ctx.shadowBlur = 0; ctx.fillStyle = LIME;
      const tw = ctx.measureText(ov.title).width, bw = tw * easeOut((lt - 0.1) / 0.35);
      ctx.fillRect(-tw / 2, 95 * k, bw, 12 * k);
    } else if (ov.kind === "joueur") {
      const x = 90 * k, y = H - 260 * k, slide = (1 - Math.min(inn, out)) * -520 * k;
      ctx.font = ANTON(78); const nw = ctx.measureText(ov.title).width;
      ctx.font = MONT(700, 26); const sw = ov.sub ? ctx.measureText(ov.sub).width + 40 * k : 0;
      const w = Math.max(nw, sw) + 80 * k, h = ov.sub ? 160 * k : 118 * k;
      ctx.save(); ctx.beginPath(); ctx.rect(x, y - 20 * k, W, h + 40 * k); ctx.clip();
      ctx.translate(slide, 0);
      ctx.fillStyle = PANEL; ctx.fillRect(x, y, w, h);
      ctx.fillStyle = LIME; ctx.fillRect(x, y, 12 * k, h * easeOut(lt / 0.25));
      ctx.fillStyle = "#fff"; ctx.font = ANTON(78); ctx.textAlign = "left"; ctx.fillText(ov.title, x + 40 * k, y + 92 * k);
      if (ov.sub) { ctx.font = MONT(700, 26); ctx.letterSpacing = `${4 * k}px`; ctx.fillStyle = LIME; ctx.fillText(ov.sub, x + 42 * k, y + 136 * k); }
      ctx.restore();
    } else if (ov.kind === "score") {
      const [e1, s1, s2, e2] = String(ov.title).split("|");
      const drop = (1 - Math.min(inn, out)) * -180 * k;
      ctx.translate(0, drop); ctx.globalAlpha = a; ctx.textAlign = "center";
      ctx.font = MONT(800, 36); ctx.letterSpacing = `${3 * k}px`;
      const w1 = ctx.measureText(e1 || "").width, w2 = ctx.measureText(e2 || "").width;
      const box = 190 * k, pad = 36 * k, h = 92 * k, y = 70 * k;
      const total = w1 + w2 + box + pad * 4, x0 = W / 2 - total / 2;
      rr(ctx, x0, y, total, h, 18 * k); ctx.fillStyle = PANEL; ctx.fill();
      ctx.fillStyle = "#fff"; ctx.fillText(e1 || "", x0 + pad + w1 / 2, y + 59 * k); ctx.fillText(e2 || "", x0 + total - pad - w2 / 2, y + 59 * k);
      const bx = x0 + pad * 2 + w1; rr(ctx, bx, y + 8 * k, box, h - 16 * k, 12 * k); ctx.fillStyle = LIME; ctx.fill();
      ctx.fillStyle = "#0A0D14"; ctx.font = ANTON(62); ctx.letterSpacing = "0px"; ctx.fillText(`${s1} - ${s2}`, bx + box / 2, y + 68 * k);
    } else if (ov.kind === "minute") {
      const slide = (1 - Math.min(inn, out)) * 600 * k;
      ctx.translate(slide, 0); ctx.globalAlpha = a; ctx.textAlign = "right";
      ctx.font = ANTON(230); ctx.lineWidth = 6 * k; ctx.strokeStyle = "rgba(0,0,0,0.45)";
      ctx.strokeText(ov.title, W - 90 * k, H / 2 + 60 * k); ctx.fillStyle = LIME; ctx.fillText(ov.title, W - 90 * k, H / 2 + 60 * k);
      if (ov.sub) {
        ctx.font = MONT(800, 40); ctx.letterSpacing = `${6 * k}px`; const sw = ctx.measureText(ov.sub).width;
        ctx.fillStyle = PANEL; ctx.fillRect(W - 90 * k - sw - 40 * k, H / 2 + 100 * k, sw + 40 * k, 70 * k);
        ctx.fillStyle = "#fff"; ctx.fillText(ov.sub, W - 110 * k, H / 2 + 149 * k);
      }
    } else if (ov.kind === "stat") {
      const m = String(ov.title).match(/^(\D*)(\d+(?:[.,]\d+)?)(.*)$/);
      let shown = ov.title;
      if (m) { const target = parseFloat(m[2].replace(",", ".")); const v = target * easeOut(lt / 1.1); shown = m[1] + (m[2].includes(",") || m[2].includes(".") ? v.toFixed(1).replace(".", ",") : Math.round(v)) + m[3]; }
      const x = 110 * k, y = H / 2 - 150 * k, slide = (1 - Math.min(inn, out)) * -500 * k;
      ctx.translate(slide, 0); ctx.globalAlpha = a; ctx.textAlign = "left";
      ctx.font = ANTON(170); const vw = ctx.measureText(ov.title).width;
      ctx.font = MONT(700, 34); const lines = ov.sub ? wrap(ctx, ov.sub, Math.max(vw, 520 * k)) : [];
      const w = Math.max(vw, ...lines.map((l) => ctx.measureText(l).width)) + 90 * k, h = 210 * k + lines.length * 46 * k;
      rr(ctx, x, y, w, h, 22 * k); ctx.fillStyle = PANEL; ctx.fill();
      ctx.fillStyle = LIME; ctx.fillRect(x, y + h - 10 * k, w * easeOut(lt / 1.1), 10 * k);
      ctx.font = ANTON(170); ctx.fillStyle = LIME; ctx.fillText(shown, x + 45 * k, y + 185 * k);
      ctx.font = MONT(700, 34); ctx.fillStyle = "#fff"; lines.forEach((l, i) => ctx.fillText(l, x + 47 * k, y + 238 * k + i * 46 * k));
    }
    ctx.restore();
    return true;
  }

  function drawOverlay(ctx, ov, t, W, H) {
    const lt = t - ov.t;
    if (lt < 0 || lt > ov.dur) return false;
    if (["mot", "joueur", "score", "minute", "stat"].includes(ov.kind)) return drawFoot(ctx, ov, lt, W, H);
    const k = H / 1080, a = Math.min(ez(lt / 0.8), ez((ov.dur - lt) / 0.8));
    const rise = (1 - ez(lt / 1.1)) * 26 * k;
    const GOLD = "rgba(236,204,134,1)";
    ctx.save();
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    if (ov.kind === "ref") {
      const g = ctx.createRadialGradient(W / 2, H / 2, 0, W / 2, H / 2, W * 0.6);
      g.addColorStop(0, `rgba(0,0,0,${0.5 * a})`); g.addColorStop(1, `rgba(0,0,0,${0.18 * a})`);
      ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
      ctx.globalAlpha = a;
      const cy = H / 2 + rise - (ov.sub ? 20 * k : 0);
      ctx.font = `600 ${20 * k}px Montserrat, "Plus Jakarta Sans", sans-serif`;
      ctx.letterSpacing = `${9 * k}px`; ctx.fillStyle = GOLD;
      ctx.fillText((ov.label || "LA PAROLE DE DIEU").toUpperCase(), W / 2, cy - 118 * k);
      const lw = 150 * k * ez(lt / 1.3);
      ctx.fillRect(W / 2 - lw / 2, cy - 88 * k, lw, Math.max(1, 1.5 * k));
      ctx.letterSpacing = `${(2 + 10 * (1 - ez(lt / 1.6))) * k}px`;
      ctx.font = `500 ${136 * k}px "Cormorant Garamond", Georgia, serif`;
      ctx.shadowColor = "rgba(0,0,0,0.55)"; ctx.shadowBlur = 34 * k; ctx.fillStyle = "#fff";
      ctx.fillText(ov.title, W / 2, cy);
      ctx.shadowBlur = 0;
      if (ov.sub) {
        ctx.letterSpacing = `${10 * k}px`; ctx.font = `600 ${28 * k}px Montserrat, "Plus Jakarta Sans", sans-serif`;
        ctx.fillStyle = GOLD; ctx.fillText(ov.sub.toUpperCase(), W / 2, cy + 104 * k);
      }
    } else {
      const g = ctx.createLinearGradient(0, H * 0.5, 0, H);
      g.addColorStop(0, "rgba(0,0,0,0)"); g.addColorStop(1, `rgba(0,0,0,${0.62 * a})`);
      ctx.fillStyle = g; ctx.fillRect(0, H * 0.5, W, H * 0.5);
      ctx.globalAlpha = a;
      ctx.font = `italic 500 ${70 * k}px "Cormorant Garamond", Georgia, serif`;
      ctx.letterSpacing = `${0.5 * k}px`;
      const lines = wrap(ctx, "« " + ov.title + " »", W * 0.72), lh = 80 * k;
      const y0 = H * 0.8 - ((lines.length - 1) * lh) / 2 + rise - (lines.length > 1 ? 14 * k : 0);
      ctx.shadowColor = "rgba(0,0,0,0.6)"; ctx.shadowBlur = 26 * k; ctx.fillStyle = "#fff";
      lines.forEach((l, i) => ctx.fillText(l, W / 2, y0 + i * lh));
      ctx.shadowBlur = 0; ctx.fillStyle = GOLD;
      const lw = 70 * k * ez(lt / 1.3);
      ctx.fillRect(W / 2 - lw / 2, y0 + (lines.length - 1) * lh + 58 * k, lw, Math.max(1, 1.5 * k));
    }
    ctx.restore();
    return true;
  }
  async function loadFonts() {
    try {
      await Promise.all(['500 100px "Cormorant Garamond"', 'italic 500 100px "Cormorant Garamond"', "600 40px Montserrat", "800 40px Montserrat", "400 100px Anton"].map((f) => document.fonts.load(f)));
    } catch (e) {}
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
          if (e.http >= 500 && e.http !== 503 && e.http !== 502) throw e;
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
    const ovs = (o.overlays || []).slice().sort((a, b) => a.t - b.t);
    if (ovs.length) await loadFonts();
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
    let R = null;
    try { R = makeGL(canvas); } catch (e) { console.warn("WebGL indisponible", e); R = null; }
    const gpu = !!R;
    if (!R) R = make2D(canvas);
    R.setLook(LOOKS[opt.grade] || LOOKS.aucun, opt);
    const zoom = opt.pan ? 1.14 : 1.0;
    const T = Math.max(0, Math.min(2, +opt.fade || 0)); // durée du fondu enchaîné
    console.log("Lumina rendu", gpu ? "GPU" : "2D", W, H, "fondu", T, "textes", ovs.length);
    const comp = document.createElement("canvas"); comp.width = W; comp.height = H;
    const cctx = comp.getContext("2d", { alpha: false });
    let ovi = 0;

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
    let framesDone = 0, bytesIn = 0, prev = null;
    for (let n = 0; n < scenes.length; n++) {
      if (isCancelled()) throw new Error("annulé");
      for (let k = n; k < Math.min(scenes.length, n + AHEAD); k++) if (!(scenes[k].clip && scenes[k].clip.src === "mine" && o.sourceFor)) getBuf(k);
      const [fa, fb] = ranges[n];
      const D = (fb - fa) / FPS;
      const sc = scenes[n];
      const mine = sc.clip && sc.clip.src === "mine" && o.sourceFor;
      let clip = null, lastErr = null, still = null;
      if (mine) {
        try {
          const r = await o.sourceFor(sc, D + T + 0.3, res);
          if (r && r.still) still = r.still; else if (r && r.clip) clip = r.clip; else if (r && r.buf) { bytesIn += r.buf.byteLength; clip = await prepareClip(r.buf); }
        } catch (e) { lastErr = e; }
        if (!clip && !still) throw new Error(`Plan ${n + 1} : ${lastErr ? lastErr.message : "ressource indisponible"}`);
      }
      for (let attempt = 0; attempt < 2 && !clip && !still; attempt++) {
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
      if (!clip && !still) throw new Error(`Plan ${n + 1} : ${lastErr ? lastErr.message : "vidéo indisponible"}`);

      const fx = sc.fx || (still ? "zoom" : "");
      const track = still ? new StillTrack(still, n % 5, D + T, fx) : new Track(clip, n % 5, D + T, zoom, fx); track.W = W; track.H = H;
      const tr = sc.tr || "fade";
      const Tn = tr === "fade" ? T : tr === "slide" ? 0.32 : 0; // fondu, glissé, ou coupe franche (cut / flash / punch)
      try {
        for (let f = fa; f < fb; f++) {
          if (encErr) throw encErr;
          const local = (f - fa) / FPS;
          const fA = await track.at(local);
          let fB = null, rB = null, m = 1;
          let sl = 0;
          if (prev && local < Tn) {
            const pl = prev.D + local;
            fB = await prev.at(pl); rB = prev.rect(pl);
            const q = local / Tn; m = q * q * (3 - 2 * q);
            if (tr === "slide") { sl = m; m = 1; }
          } else if (prev) { prev.close(); prev = null; }
          const flash = tr === "flash" ? Math.max(0, 1 - local / 0.28) * 0.85 : tr === "punch" ? Math.max(0, 1 - local / 0.18) * 0.35 : 0;
          const tsec = f / FPS;
          let black = 1;
          if (tsec < 1.2) black = tsec / 1.2;                       // ouverture en fondu
          if (total - tsec < 2.5) black = Math.min(black, Math.max(0, (total - tsec) / 2.5)); // fin en fondu au noir
          let rA = track.rect(local);
          if (tr === "punch" && local < 0.35) { const q = 1 - easeOut(local / 0.35), f = 1 / (1 + 0.28 * q); rA = [rA[0] + rA[2] * (1 - f) / 2, rA[1] + rA[3] * (1 - f) / 2, rA[2] * f, rA[3] * f]; }
          R.draw(fA, rA, fB, rB, m, black, tsec, flash, sl);
          while (ovi < ovs.length && ovs[ovi].t + ovs[ovi].dur < tsec) ovi++;
          let out = canvas;
          if (ovi < ovs.length && ovs[ovi].t <= tsec) {
            cctx.drawImage(canvas, 0, 0);
            if (drawOverlay(cctx, ovs[ovi], tsec, W, H)) out = comp;
          }
          const vf = new VideoFrame(out, { timestamp: f * FRAME_US, duration: FRAME_US });
          enc.encode(vf, { keyFrame: f % (FPS * 2) === 0 });
          vf.close();
          while (enc.encodeQueueSize > 4) await new Promise((r) => { encWake.fn = r; setTimeout(r, 100); });
          framesDone++;
        }
      } catch (e) { track.close(); if (prev) prev.close(); throw e; }
      if (prev) { prev.close(); prev = null; }
      track.D = D; prev = T > 0 ? track : (track.close(), null);
      flushPending();
      pushAudio(fb / FPS - 0.05);
      const el = (performance.now() - t0) / 1000;
      const speed = framesDone / FPS / Math.max(0.1, el);
      const left = (totalFrames - framesDone) / FPS / Math.max(0.01, speed);
      lastP = framesDone / totalFrames;
      onProgress(framesDone / totalFrames, `Plan ${n + 1}/${scenes.length} · ${speed.toFixed(1).replace(".", ",")}× la vitesse réelle${n >= 2 ? " · encore ~" + Math.max(1, Math.round(left / 60)) + " min" : ""}`, { speed, mb: bytesIn / 1e6 });
    }

    if (prev) prev.close();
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

  window.LuminaLocal = { supported, render, loadAudio, fetchBuf, _makeGL: makeGL, _LOOKS: LOOKS, drawOverlay, loadFonts, LocalMp4, decodeOne };
})();
