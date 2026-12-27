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
      // liste d'édition (coupe « -ss … -c copy ») : l'image voulue n'est pas la 1re image clé, on saute le début
      let skip = null;
      try {
        const el = f.getTrackById(track.id).edts.elst.entries.find((e) => e.media_time >= 0);
        if (el) skip = el.media_time;
      } catch (e) {}
      resolve({ info, track, samples, description, entry, skip });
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
    if (d.skip != null && d.skip > min) min = d.skip; // images avant le point de coupe : décodées mais pas montrées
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
    return { chunks: used, config, len: Math.max(0.2, end / 1e6), w: d.track.video.width, h: d.track.video.height, rot: rotOf(d.track.matrix) };
  }

  /* ---------- le « look » : étalonnage cinéma sur la carte graphique (WebGL) ---------- */
  // temp: chaud(+)/froid(-) · con: contraste · sat: saturation · exp: luminosité · glow: halo lumineux
  // split: ombres bleutées / hautes lumières orangées · lift: noirs relevés (rendu doux)
  // leak : rayons de lumière qui traversent doucement l'image ; orton : flou lumineux « céleste » ; lc : couleur de la lumière
  const LOOKS = {
    aucun: { temp: 0, tint: 0, con: 1.04, sat: 1.02, exp: 0, glow: 0.15, split: 0, lift: 0.0, leak: 0, orton: 0, sharp: 0.45, lc: [1, 0.8, 0.55] },
    chaud: { temp: 0.55, tint: 0.05, con: 1.14, sat: 1.18, exp: 0.02, glow: 0.5, split: 0.25, lift: 0.03, leak: 0.5, orton: 0.45, lc: [1, 0.74, 0.42] },
    nuit: { temp: -0.6, tint: 0.1, con: 1.16, sat: 0.92, exp: -0.05, glow: 0.4, split: 0.35, lift: 0.04, leak: 0.3, orton: 0.35, lc: [0.62, 0.74, 1] },
    or: { temp: 0.8, tint: 0.12, con: 1.16, sat: 1.15, exp: 0.03, glow: 0.7, split: 0.2, lift: 0.04, leak: 0.6, orton: 0.5, lc: [1, 0.78, 0.4] },
    dramatique: { temp: -0.15, tint: 0, con: 1.3, sat: 0.88, exp: -0.03, glow: 0.2, split: 0.45, lift: 0.0, leak: 0.15, orton: 0, sharp: 0.6, lc: [1, 0.85, 0.7] },
    // signature foot : noirs profonds, contraste net, pelouse et maillots un peu plus chauds, image piquée
    // sépia doux : images anciennes et chaleureuses, couleurs retenues (développement personnel)
    // cosmos : nuit bleu-violet profonde, étoiles et lumières dorées qui ressortent (astrologie)
    cosmos: { temp: -0.35, tint: 0.16, con: 1.16, sat: 1.08, exp: -0.03, glow: 0.45, split: 0.4, lift: 0.02, leak: 0.25, orton: 0.35, sharp: 0.45, lc: [0.95, 0.8, 0.55] },
    sepia: { temp: 0.2, tint: 0.01, con: 1.14, sat: 0.5, exp: -0.01, glow: 0.22, split: 0.45, lift: 0.015, leak: 0, orton: 0.12, sharp: 0.4, lc: [1, 0.82, 0.55] },
    signature: { temp: 0.14, tint: -0.02, con: 1.2, sat: 1.08, exp: 0.0, glow: 0.16, split: 0.32, lift: -0.012, leak: 0, orton: 0, sharp: 0.75, lc: [1, 0.85, 0.65] },
    cinema: { temp: 0.1, tint: 0, con: 1.2, sat: 1.04, exp: 0, glow: 0.22, split: 0.7, lift: 0.02, leak: 0.25, orton: 0, sharp: 0.6, lc: [1, 0.8, 0.6] },
  };

  const VS = `#version 300 es
  in vec2 p; out vec2 v;
  void main(){ v = vec2(p.x*0.5+0.5, 0.5-p.y*0.5); gl_Position = vec4(p,0.,1.); }`;
  const FS = `#version 300 es
  precision highp float;
  in vec2 v; out vec4 o;
  uniform sampler2D A, B;
  uniform vec4 rA, rB;
  uniform float mixv, black, flash, slide, time, vig, grain, glow, temp, tint, sat, con, ex, split, lift, parts, leak, orton, sharp;
  uniform vec3 lc;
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
      c += (c - tap(A, rA, 1.25)) * sharp;   // netteté : fait ressortir les détails
      if (mixv < 0.999) { vec3 cb = tap(B, rB, 0.0); cb += (cb - tap(B, rB, 1.25)) * sharp; c = mix(cb, c, mixv); g = mix(bloom(B, rB), g, mixv); }
      c = clamp(c, 0.0, 1.0);
    }
    // halo lumineux (les zones claires « rayonnent »)
    vec3 bl = max(g - 0.45, 0.0) * 1.8;
    c = 1.0 - (1.0 - c) * (1.0 - clamp(bl * glow, 0.0, 1.0));
    c += mix(c, g, 0.5) * glow * 0.08;
    // flou lumineux « céleste » : l'image semble baignée de lumière douce
    c = mix(c, 1.0 - (1.0 - c) * (1.0 - g * 0.9), orton * 0.4);
    // rayons de lumière qui entrent lentement par le haut de l'image
    if (leak > 0.0) {
      vec2 asp = vec2(res.x/res.y, 1.0);
      vec2 src = vec2(0.18 + 0.64 * (0.5 + 0.5 * sin(time * 0.045)), -0.18);
      vec2 dv = (v - src) * asp;
      float dist = length(dv);
      float ang = atan(dv.x, dv.y);
      float rays = 0.62 + 0.38 * sin(ang * 14.0 + time * 0.25) * sin(ang * 23.0 - time * 0.17);
      float fall = exp(-dist * dist * 1.6);
      float breath = 0.75 + 0.25 * sin(time * 0.21);
      vec3 L = lc * leak * breath * (fall * 0.55 + fall * rays * 0.45) * 0.55;
      c = 1.0 - (1.0 - c) * (1.0 - clamp(L, 0.0, 1.0));
    }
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
    const U = {}; for (const n of ["A", "B", "rA", "rB", "mixv", "black", "flash", "slide", "time", "vig", "grain", "glow", "temp", "tint", "sat", "con", "ex", "split", "lift", "parts", "res", "leak", "orton", "lc", "sharp"]) U[n] = gl.getUniformLocation(pr, n);
    const tex = [0, 1].map((k) => { const t = gl.createTexture(); gl.activeTexture(gl.TEXTURE0 + k); gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE); return t; });
    gl.uniform1i(U.A, 0); gl.uniform1i(U.B, 1);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(U.res, canvas.width, canvas.height);
    const last = [null, null];
    function up(k, frame) {
      gl.activeTexture(gl.TEXTURE0 + k);
      if (last[k] === frame && !frame.__composed) return;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      gl.generateMipmap(gl.TEXTURE_2D);
      last[k] = frame;
    }
    return {
      setLook(L, opt) {
        gl.uniform1f(U.temp, L.temp); gl.uniform1f(U.tint, L.tint); gl.uniform1f(U.sat, L.sat); gl.uniform1f(U.con, L.con);
        gl.uniform1f(U.ex, L.exp); gl.uniform1f(U.glow, L.glow); gl.uniform1f(U.split, L.split); gl.uniform1f(U.lift, L.lift);
        const lk = opt.leaks === false ? 0 : (L.leak || 0);
        gl.uniform1f(U.leak, lk); gl.uniform1f(U.orton, L.orton || 0); gl.uniform1f(U.sharp, L.sharp ?? 0.35); gl.uniform3f(U.lc, ...(L.lc || [1, 0.8, 0.55]));
        const fi = { leger: 0.6, normal: 1, fort: 1.45 }[opt.fxlvl] || 1;
        gl.uniform1f(U.vig, opt.vignette ? 0.5 * fi : 0.0); gl.uniform1f(U.grain, (opt.grain === false ? 0.012 : 0.03) * fi); gl.uniform1f(U.parts, opt.particles ? 1.5 : 0.0);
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
  /* ---------- formats : vertical, carré, panoramique, vidéos de téléphone tournées ---------- */
  function rotOf(m) {
    if (!m || m.length < 4) return 0;
    const a = m[0], b = m[1];
    let deg = Math.round(Math.atan2(b, a) * 180 / Math.PI);
    deg = ((deg % 360) + 360) % 360;
    return [0, 90, 180, 270].reduce((p, c) => (Math.abs(c - deg) < Math.abs(p - deg) ? c : p), 0);
  }
  // une image trop haute ou trop large : on la montre entière sur un fond flouté (comme les pros), au lieu de la couper
  function needsFit(w, h, rot) {
    if (!w || !h) return false;
    const r = rot % 180 ? h / w : w / h;
    return r < 1.25 || r > 2.4 || rot % 360 !== 0;
  }
  class Composer {
    constructor(W, H) {
      this.W = W; this.H = H;
      this.c = new OffscreenCanvas(W, H); this.c.__composed = true; this.x = this.c.getContext("2d");
      this.s1 = new OffscreenCanvas(48, 27); this.x1 = this.s1.getContext("2d");
      this.s2 = new OffscreenCanvas(192, 108); this.x2 = this.s2.getContext("2d");
    }
    draw(src, rot) {
      const sw = src.displayWidth || src.width, sh = src.displayHeight || src.height, R = rot % 180 !== 0;
      const iw = R ? sh : sw, ih = R ? sw : sh, ang = (rot * Math.PI) / 180;
      const put = (ctx, cw, ch, sc) => { ctx.save(); ctx.translate(cw / 2, ch / 2); ctx.rotate(ang); ctx.drawImage(src, (-sw * sc) / 2, (-sh * sc) / 2, sw * sc, sh * sc); ctx.restore(); };
      // fond : l'image elle-même, très floutée et assombrie
      put(this.x1, 48, 27, Math.max(48 / iw, 27 / ih));
      this.x2.imageSmoothingQuality = "high"; this.x2.filter = "blur(5px)"; this.x2.drawImage(this.s1, -12, -7, 216, 122); this.x2.filter = "none";
      const x = this.x; x.imageSmoothingQuality = "high"; x.drawImage(this.s2, 8, 5, 176, 98, 0, 0, this.W, this.H);
      x.fillStyle = "rgba(0,0,0,0.38)"; x.fillRect(0, 0, this.W, this.H);
      // devant : l'image entière, avec une ombre douce
      const fs = Math.min(this.W / iw, this.H / ih);
      x.save(); x.shadowColor = "rgba(0,0,0,0.5)"; x.shadowBlur = this.H * 0.03; put(x, this.W, this.H, fs); x.restore();
      return this.c;
    }
  }
  function composeStill(frame, W, H, rot = 0) {
    const w = frame.displayWidth || frame.width, h = frame.displayHeight || frame.height;
    if (!needsFit(w, h, rot)) return frame;
    const c = new Composer(W, H).draw(frame, rot);
    const vf = new VideoFrame(c, { timestamp: 0 });
    try { frame.close(); } catch (e) {}
    return vf;
  }

  // cadrage : couverture + zoom animé (z0 -> z1) + direction du mouvement
  // focus : [x, y] (0 à 1) du point important repéré par l'IA (visage, ballon) — le cadre reste centré dessus
  function cropRect(w, h, W, H, z0, z1, mode, p, punch, focus) {
    p = Math.min(1, Math.max(0, p));
    const e = punch ? 1 - Math.pow(1 - Math.min(1, p * 3.2), 3) * 0.85 - 0.15 * (1 - p) : p * p * (3 - 2 * p) * 0.35 + p * 0.65;
    const z = z0 + (z1 - z0) * Math.min(1, Math.max(0, e));
    const sc = Math.max((W * z) / w, (H * z) / h);
    const sw = W / sc, sh = H / sc, ox = Math.max(0, w - sw), oy = Math.max(0, h - sh);
    const q = punch ? 0.5 : e;
    let x, y;
    if (focus) {
      const drift = punch ? 0 : (q - 0.5) * (mode % 2 ? 1 : -1);
      x = focus[0] * w - sw / 2 + drift * Math.min(ox, sw * 0.08);
      y = focus[1] * h - sh * 0.42 + drift * 0.5 * Math.min(oy, sh * 0.05);
      x = Math.min(ox, Math.max(0, x)); y = Math.min(oy, Math.max(0, y));
    } else {
      x = [ox * q, ox * (1 - q), ox / 2, ox / 2, ox * q][mode % 5];
      // sans repère : on reste dans la moitié haute (on ne finit jamais sur les pieds)
      y = [oy * 0.3, oy * 0.3, oy * 0.5 * q, oy * 0.5 * (1 - q), oy * 0.5 * (1 - q)][mode % 5];
    }
    return [x / w, y / h, sw / w, sh / h];
  }

  // logos de chaîne / de marque : la zone est floutée sur chaque image de la vidéo
  function blurBoxes(x, src, w, h, boxes) {
    for (const b of boxes || []) {
      const bx = Math.max(0, b[0] * w - w * 0.006), by = Math.max(0, b[1] * h - h * 0.008);
      const bw = Math.min(w - bx, b[2] * w + w * 0.012), bh = Math.min(h - by, b[3] * h + h * 0.016);
      if (bw < 4 || bh < 4) continue;
      const k = Math.max(10, Math.round(Math.min(bw, bh) / 5));
      x.save(); x.beginPath(); x.rect(bx, by, bw, bh); x.clip();
      x.filter = `blur(${k}px)`;
      x.drawImage(src, bx - k * 2, by - k * 2, bw + k * 4, bh + k * 4, bx - k * 2, by - k * 2, bw + k * 4, bh + k * 4);
      x.filter = "none";
      x.fillStyle = "rgba(0,0,0,0.12)"; x.fillRect(bx, by, bw, bh);
      x.restore();
    }
  }
  function unlogo(frame, boxes, cv) {
    const w = frame.displayWidth || frame.width, h = frame.displayHeight || frame.height;
    if (!cv || cv.width !== w || cv.height !== h) cv = new OffscreenCanvas(w, h);
    const x = cv.getContext("2d");
    x.drawImage(frame, 0, 0, w, h);
    blurBoxes(x, frame, w, h, boxes);
    return cv;
  }

  class Track {
    constructor(clip, mode, span, zoom, fx) {
      this.clip = clip; this.mode = mode; this.span = span; this.fx = fx || "";
      this.z0 = fx === "arret" ? 1.0 : zoom > 1 ? (fx === "video" ? 1.04 : 1.06) : 1.0;
      this.z1 = fx === "arret" ? 1.32 : zoom > 1 ? (fx === "video" ? 1.12 : zoom) : 1.0;
      this.src = new FrameSource(clip); this.base = 0; this.cur = null; this.nxt = null; this.started = false;
    }
    set W(v) { this._W = v; const w = this.clip.w || v, h = this.clip.h || (v * 9) / 16;
      if (Math.min(w / v, h / ((v * 9) / 16)) < 1.15 && !this.fit) { this.z0 = Math.min(this.z0, 1.0); this.z1 = Math.min(this.z1, this.fx === "arret" ? 1.1 : 1.05); } }
    get W() { return this._W; }
    // ralenti : entre a et a+d, le match avance r fois moins vite
    mapT(t) { const S = this.slow; if (!S) return t; if (t <= S.a) return t; if (t <= S.a + S.d) return S.a + (t - S.a) * S.r; return S.a + S.d * S.r + (t - S.a - S.d); }
    async at(local) {
      local = this.mapT(local);
      if (!this.started) { this.nxt = await this.src.next(); this.started = true; }
      if (this.fx === "arret" && this.cur) return this.fit && this.comp ? this.comp.c : this.logo ? this.lc : this.cur; // arrêt sur image : on garde la première image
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
      if (this.fit) {
        if (!this.comp) this.comp = new Composer(this.W, this.H);
        if (this.cur !== this.lastSrc) { this.comp.draw(this.cur, this.clip.rot || 0); this.lastSrc = this.cur; }
        return this.comp.c;
      }
      if (this.logo && !(this.clip.rot % 180)) {
        if (this.cur !== this.lastL) { this.lc = unlogo(this.cur, this.logo, this.lc); this.lastL = this.cur; }
        return this.lc;
      }
      return this.cur;
    }
    get fit() { return this._fit === undefined ? (this._fit = needsFit(this.clip.w, this.clip.h, this.clip.rot || 0)) : this._fit; }
    rect(local) { const w = this.fit ? this.W : this.clip.w, h = this.fit ? this.H : this.clip.h; return cropRect(w, h, this.W, this.H, this.fit ? Math.min(this.z0, 1.04) : this.z0, this.fit ? Math.min(this.z1, 1.08) : this.z1, this.mode, local / this.span, this.fx === "arret", this.fit ? null : this.focus); }
    close() { if (this.cur) this.cur.close(); if (this.nxt) this.nxt.close(); this.cur = this.nxt = null; this.src.close(); }
  }

  // Une image fixe (photo, ou arrêt sur image) animée par un zoom lent
  class StillTrack {
    constructor(frame, mode, span, fx) {
      this.f = frame; this.mode = mode; this.span = span; this.fx = fx || "zoom";
      this.w = frame.displayWidth || frame.width; this.h = frame.displayHeight || frame.height;
      this.z0 = this.fx === "arret" ? 1.0 : 1.04; this.z1 = this.fx === "arret" ? 1.3 : 1.2;
    }
    set W(v) { this._W = v; this.cap(); } get W() { return this._W; }
    // image plus petite que la vidéo : on zoome à peine, pour ne pas l'agrandir en flou
    cap() { if (!this._W) return; const r = Math.min(this.w / this._W, this.h / ((this._W * 9) / 16)); if (r < 1.15) { this.z0 = 1.0; this.z1 = Math.min(this.z1, this.fx === "arret" ? 1.1 : 1.06); } }
    async at() { return this.f; }
    rect(local) { return cropRect(this.w, this.h, this.W, this.H, this.z0, this.z1, this.mode, local / this.span, this.fx === "arret", this.focus); }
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
      this.ts = tr.timescale; this.w = tr.video.width; this.h = tr.video.height; this.rot = rotOf(tr.matrix);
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
      return { chunks, config: this.config, len: Math.max(0.3, avail), w: this.w, h: this.h, rot: this.rot };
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
  /* ---- cartes foot : un habillage différent par type de vidéo ---- */
  const easeOut = (x) => 1 - Math.pow(1 - Math.min(1, Math.max(0, x)), 3);
  function rr(ctx, x, y, w, h, r) { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }
  const F = (w, px, fam) => (k) => `${w ? w + " " : ""}${px * k}px ${fam}`;
  const THEMES = {
    // plateau TV : noir + vert fluo, police condensée
    decryptage: { style: "broadcast", acc: "#C8FF2E", panel: "rgba(9,12,20,0.88)", ink: "#FFFFFF", accInk: "#0A0D14", r: 6, up: true,
      big: (px) => F(700, px * 0.8, 'Unbounded, Montserrat, sans-serif'), sub: (px) => F(700, px * 0.95, 'Manrope, Montserrat, sans-serif'),
      abig: (px) => F(800, px * 1.08, '"Barlow Condensed", Anton, sans-serif'), asub: (px) => F(600, px, '"Inter Tight", Manrope, sans-serif'), tin: 0.35 },
    // breaking news : blanc + rouge, italique gras
    actu_foot: { style: "news", acc: "#FF2D3D", panel: "rgba(255,255,255,0.96)", ink: "#0B0E16", accInk: "#FFFFFF", r: 2, up: true,
      big: (px) => F(700, px * 0.76, 'Unbounded, Montserrat, sans-serif'), sub: (px) => F(800, px * 0.95, 'Manrope, Montserrat, sans-serif'),
      abig: (px) => F(800, px * 1.08, '"Barlow Condensed", Anton, sans-serif'), asub: (px) => F(600, px, '"Inter Tight", Manrope, sans-serif'), tin: 0.25 },
    // cinéma : or, serif élégante, pas de panneau
    portrait_foot: { style: "cinema", acc: "#E9C46A", panel: "rgba(0,0,0,0)", ink: "#FFFFFF", accInk: "#1A1408", r: 0, up: false,
      big: (px) => F("italic 600", px * 0.9, '"Playfair Display", Georgia, serif'), sub: (px) => F(600, px * 0.9, 'Montserrat, sans-serif'), tin: 0.7 },
    // archives : papier sépia, machine à écrire
    histoire_foot: { style: "archive", acc: "#B5472E", panel: "rgba(236,224,198,0.95)", ink: "#2B2118", accInk: "#F3E8D2", r: 2, up: true,
      big: (px) => F(700, px * 0.72, 'Unbounded, Montserrat, sans-serif'), sub: (px) => F(700, px * 0.9, 'Manrope, Montserrat, sans-serif'),
      abig: (px) => F(800, px * 1.05, '"Barlow Condensed", Anton, sans-serif'), asub: (px) => F(600, px, '"Inter Tight", Manrope, sans-serif'), tin: 0.45 },
  };
  function hashN(str) { let h = 2166136261; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); } return Math.abs(h); }
  function countUp(txt, p) {
    const m = String(txt).match(/^(\D*)(\d+(?:[.,]\d+)?)(.*)$/);
    if (!m) return txt;
    const target = parseFloat(m[2].replace(",", ".")), v = target * easeOut(p);
    if (/^(1[89]|20)\d\d$/.test(m[2])) return m[1] + Math.round(target - (1 - easeOut(p)) * 30) + m[3]; // une année « remonte le temps »
    return m[1] + (m[2].includes(",") || m[2].includes(".") ? v.toFixed(1).replace(".", ",") : Math.round(v)) + m[3];
  }
  function drawFoot(ctx, ov, lt, W, H) {
    const T = THEMES[ov.theme] || THEMES.decryptage, k = Math.min(W, H) / 1080, D = ov.dur;
    const inn = easeOut(lt / T.tin), out = easeOut((D - lt) / 0.3), a = Math.min(inn, out), mv = 1 - a;
    const right = hashN((ov.seed || "") + ov.kind + Math.round(ov.t)) % 2 === 1; // côté qui change d'une carte à l'autre
    const big = (px) => T.big(px)(k), sub = (px) => T.sub(px)(k);
    const up = (x) => (T.up ? String(x).toUpperCase() : x);
    ctx.save(); ctx.textBaseline = "alphabetic"; ctx.globalAlpha = T.style === "cinema" ? a : 1;
    const panel = (x, y, w, h) => { if (T.style === "cinema") return; rr(ctx, x, y, w, h, T.r * k); ctx.fillStyle = T.panel; ctx.fill(); if (T.style === "archive") { ctx.strokeStyle = "rgba(43,33,24,0.35)"; ctx.lineWidth = 2 * k; ctx.stroke(); } };
    const K = ov.kind;
    if (K === "mot" || K === "chapitre") {
      ctx.fillStyle = `rgba(0,0,0,${(T.style === "cinema" ? 0.35 : 0.25) * a})`; ctx.fillRect(0, 0, W, H);
      ctx.translate(W / 2, H / 2); ctx.globalAlpha = a; ctx.textAlign = "center";
      if (K === "mot" && T.style !== "cinema") { const sc = 1 + 0.35 * (1 - easeOut(lt / 0.22)); ctx.scale(sc, sc); }
      const px = K === "chapitre" ? 120 : 190, txt = up(ov.title);
      const shake = K === "mot" && lt < 0.25 && T.style === "broadcast" ? Math.sin(lt * 90) * 6 * k * (1 - lt / 0.25) : 0;
      if (T.style === "archive") { ctx.rotate(-0.04); ctx.font = big(px); const m = ctx.measureText(txt), tw = m.width, pad = 26 * k; ctx.strokeStyle = T.acc; ctx.lineWidth = 6 * k; ctx.strokeRect(-tw / 2 - 30 * k, 10 * k - m.actualBoundingBoxAscent - pad, tw + 60 * k, m.actualBoundingBoxAscent + m.actualBoundingBoxDescent + pad * 2); ctx.fillStyle = T.acc; ctx.fillText(txt, 0, 10 * k); }
      else {
        ctx.font = big(px); ctx.shadowColor = "rgba(0,0,0,0.55)"; ctx.shadowBlur = 30 * k; ctx.fillStyle = T.style === "news" ? "#FFFFFF" : "#FFFFFF";
        if (T.style === "news") { const m = ctx.measureText(txt), tw = m.width, by = 60 * k * (px / 190), pad = 26 * k; ctx.shadowBlur = 0; ctx.fillStyle = T.acc;
          ctx.fillRect(-tw / 2 - 30 * k, by - m.actualBoundingBoxAscent - pad, (tw + 60 * k) * easeOut(lt / 0.25), m.actualBoundingBoxAscent + m.actualBoundingBoxDescent + pad * 2); ctx.fillStyle = "#fff"; }
        ctx.fillText(txt, shake, 60 * k * (px / 190));
        ctx.shadowBlur = 0;
        const tw = ctx.measureText(txt).width;
        if (T.style === "cinema") { ctx.fillStyle = T.acc; const lw = 140 * k * easeOut(lt / 1); ctx.fillRect(-lw / 2, -px * 0.75 * k, lw, 2 * k); ctx.fillRect(-lw / 2, 60 * k * (px / 190) + 40 * k, lw, 2 * k); }
        else if (T.style === "broadcast") { ctx.fillStyle = T.acc; ctx.fillRect(-tw / 2, 95 * k * (px / 190), tw * easeOut((lt - 0.1) / 0.35), 12 * k); }
      }
    } else if (K === "joueur") {
      ctx.font = big(78); const name = up(ov.title), nw = ctx.measureText(name).width;
      ctx.font = sub(26); const sw = ov.sub ? ctx.measureText(ov.sub).width + 40 * k : 0;
      const w = Math.max(nw, sw) + 80 * k, h = ov.sub ? 160 * k : 118 * k;
      const x = right ? W - 90 * k - w : 90 * k, y = H - 260 * k;
      const dx = (right ? 1 : -1) * mv * (w + 120 * k);
      ctx.save(); ctx.beginPath(); ctx.rect(0, y - 30 * k, W, h + 60 * k); ctx.clip(); ctx.translate(T.style === "cinema" ? 0 : dx, T.style === "cinema" ? mv * 30 * k : 0);
      if (T.style === "archive") { ctx.translate(x + w / 2, y + h / 2); ctx.rotate(right ? 0.015 : -0.015); ctx.translate(-(x + w / 2), -(y + h / 2)); }
      panel(x, y, w, h);
      if (T.style !== "cinema") { ctx.fillStyle = T.acc; right ? ctx.fillRect(x + w - 12 * k, y, 12 * k, h * easeOut(lt / 0.25)) : ctx.fillRect(x, y, 12 * k, h * easeOut(lt / 0.25)); }
      ctx.textAlign = right ? "right" : "left"; const tx = right ? x + w - 40 * k : x + 40 * k;
      if (T.style === "cinema") { ctx.shadowColor = "rgba(0,0,0,0.6)"; ctx.shadowBlur = 24 * k; }
      ctx.fillStyle = T.style === "cinema" ? "#fff" : T.ink; ctx.font = big(78); ctx.fillText(name, tx, y + 92 * k);
      ctx.shadowBlur = 0;
      if (ov.sub) { ctx.font = sub(26); ctx.letterSpacing = `${4 * k}px`; ctx.fillStyle = T.style === "news" || T.style === "archive" ? T.acc : T.acc; ctx.fillText(up(ov.sub), tx + (right ? -2 : 2) * k, y + 136 * k); }
      if (T.style === "cinema") { ctx.fillStyle = T.acc; const lw = 160 * k * easeOut(lt / 1); ctx.fillRect(right ? tx - lw : tx, y + 108 * k, lw, 2 * k); }
      ctx.restore();
    } else if (K === "score") {
      const [e1, s1, s2, e2] = String(ov.title).split("|");
      ctx.translate(0, -mv * 180 * k); ctx.globalAlpha = a; ctx.textAlign = "center";
      ctx.font = sub(36); ctx.letterSpacing = `${3 * k}px`;
      const w1 = ctx.measureText(e1 || "").width, w2 = ctx.measureText(e2 || "").width;
      const box = 190 * k, pad = 36 * k, h = 92 * k, y = 70 * k, total = w1 + w2 + box + pad * 4, x0 = W / 2 - total / 2;
      panel(x0, y, total, h); if (T.style === "cinema") { rr(ctx, x0, y, total, h, 46 * k); ctx.fillStyle = "rgba(0,0,0,0.55)"; ctx.fill(); }
      ctx.fillStyle = T.style === "cinema" ? "#fff" : T.ink; ctx.fillText(e1 || "", x0 + pad + w1 / 2, y + 59 * k); ctx.fillText(e2 || "", x0 + total - pad - w2 / 2, y + 59 * k);
      const bx = x0 + pad * 2 + w1; rr(ctx, bx, y + 8 * k, box, h - 16 * k, (T.style === "cinema" ? 30 : T.r * 2) * k); ctx.fillStyle = T.acc; ctx.fill();
      ctx.fillStyle = T.accInk; ctx.font = big(62); ctx.letterSpacing = "0px"; ctx.fillText(`${s1} - ${s2}`, bx + box / 2, y + 68 * k);
    } else if (K === "minute") {
      const side = !right; // à l'opposé des bandeaux
      ctx.translate((side ? 1 : -1) * mv * 600 * k, 0); ctx.globalAlpha = a; ctx.textAlign = side ? "right" : "left";
      const x = side ? W - 90 * k : 90 * k;
      ctx.font = big(230); ctx.lineWidth = 6 * k; ctx.strokeStyle = "rgba(0,0,0,0.45)";
      ctx.strokeText(ov.title, x, H / 2 + 60 * k); ctx.fillStyle = T.style === "news" ? "#fff" : T.acc; ctx.fillText(ov.title, x, H / 2 + 60 * k);
      if (ov.sub) {
        ctx.font = sub(40); ctx.letterSpacing = `${6 * k}px`; const sw = ctx.measureText(ov.sub).width;
        const bx = side ? x - sw - 40 * k : x; ctx.fillStyle = T.style === "news" ? T.acc : T.panel === "rgba(0,0,0,0)" ? "rgba(0,0,0,0.5)" : T.panel;
        ctx.fillRect(bx, H / 2 + 100 * k, sw + 40 * k, 70 * k);
        ctx.fillStyle = T.style === "news" ? "#fff" : T.style === "archive" ? T.ink : "#fff"; ctx.fillText(ov.sub, side ? x - 20 * k : x + 20 * k, H / 2 + 149 * k);
      }
    } else if (K === "stat" || K === "montant" || K === "date") {
      const shown = countUp(ov.title, lt / 1.1);
      ctx.font = big(170); const vw = ctx.measureText(ov.title).width + 30 * k;
      ctx.font = sub(34); const lines = ov.sub ? wrap(ctx, ov.sub, Math.max(vw, 520 * k)) : [];
      const w = Math.max(vw, ...lines.map((l) => ctx.measureText(l).width)) + 90 * k, h = 210 * k + lines.length * 46 * k;
      const x = right ? W - 110 * k - w : 110 * k, y = H / 2 - h / 2;
      ctx.translate((right ? 1 : -1) * mv * (w + 150 * k), 0); ctx.globalAlpha = a; ctx.textAlign = "left";
      if (K === "date" && T.style === "archive") { ctx.translate(x + w / 2, y + h / 2); ctx.rotate(-0.05); ctx.translate(-(x + w / 2), -(y + h / 2)); }
      panel(x, y, w, h);
      if (T.style === "cinema") { const g = ctx.createLinearGradient(x, 0, x + w, 0); g.addColorStop(0, "rgba(0,0,0,0.55)"); g.addColorStop(1, "rgba(0,0,0,0)"); ctx.fillStyle = g; ctx.fillRect(x - 40 * k, y, w + 40 * k, h); }
      ctx.fillStyle = T.acc; if (T.style !== "cinema") ctx.fillRect(x, y + h - 10 * k, w * easeOut(lt / 1.1), 10 * k);
      if (K === "montant" && T.style === "news") { ctx.fillRect(x, y, 14 * k, h); }
      ctx.font = big(170); ctx.fillStyle = T.style === "news" ? T.acc : T.style === "archive" ? T.ink : T.acc; ctx.fillText(shown, x + 45 * k, y + 185 * k);
      ctx.font = sub(34); ctx.fillStyle = T.style === "cinema" ? "#fff" : T.ink; lines.forEach((l, i) => ctx.fillText(l, x + 47 * k, y + 238 * k + i * 46 * k));
    } else if (K === "info") {
      // bandeau d'info en bas : étiquette + titre
      const y = H - 210 * k, h = 110 * k;
      ctx.font = sub(30); ctx.letterSpacing = `${4 * k}px`; const tw = ctx.measureText(ov.sub || "INFO").width + 50 * k;
      ctx.letterSpacing = "0px"; ctx.font = big(64); const lines = wrap(ctx, ov.title, W - 260 * k - tw);
      const tx = 90 * k + tw + 30 * k, w = W - 180 * k;
      ctx.save(); ctx.beginPath(); ctx.rect(90 * k, y - 10 * k, w * easeOut(lt / 0.4) * out, h + 20 * k); ctx.clip();
      panel(90 * k, y, w, h);
      ctx.fillStyle = T.acc; ctx.fillRect(90 * k, y, tw, h);
      ctx.fillStyle = T.accInk; ctx.font = sub(30); ctx.letterSpacing = `${4 * k}px`; ctx.textAlign = "center"; ctx.fillText(ov.sub || "INFO", 90 * k + tw / 2, y + 66 * k);
      ctx.letterSpacing = "0px"; ctx.textAlign = "left"; ctx.font = big(lines.length > 1 ? 44 : 64); ctx.fillStyle = T.style === "cinema" ? "#fff" : T.ink;
      (lines.length > 1 ? wrap(ctx, ov.title, W - 260 * k - tw).slice(0, 2) : lines).forEach((l, i, arr) => ctx.fillText(l, tx, y + (arr.length > 1 ? 48 + i * 46 : 76) * k));
      ctx.restore();
    }
    ctx.restore();
    return true;
  }

  function drawFootQuote(ctx, ov, lt, W, H) {
    const T = THEMES[ov.theme], k = Math.min(W, H) / 1080, a = Math.min(easeOut(lt / 0.4), easeOut((ov.dur - lt) / 0.35));
    ctx.save(); ctx.globalAlpha = a; ctx.textAlign = "center";
    const g = ctx.createLinearGradient(0, H * 0.5, 0, H); g.addColorStop(0, "rgba(0,0,0,0)"); g.addColorStop(1, "rgba(0,0,0,0.65)"); ctx.fillStyle = g; ctx.fillRect(0, H * 0.5, W, H * 0.5);
    ctx.font = T.style === "cinema" ? T.big(70)(k) : T.style === "archive" ? T.big(78)(k) : T.sub(54)(k);
    const txt = T.style === "news" || T.style === "broadcast" ? "“" + ov.title + "”" : "« " + ov.title + " »";
    const lines = wrap(ctx, txt, W * 0.74), lh = (T.style === "broadcast" || T.style === "news" ? 66 : 80) * k;
    const y0 = H * 0.8 - ((lines.length - 1) * lh) / 2 + (1 - a) * 24 * k;
    ctx.shadowColor = "rgba(0,0,0,0.6)"; ctx.shadowBlur = 22 * k; ctx.fillStyle = T.style === "archive" ? "#F3E8D2" : "#fff";
    lines.forEach((l, i) => ctx.fillText(l, W / 2, y0 + i * lh));
    ctx.shadowBlur = 0; ctx.fillStyle = T.acc; const lw = 90 * k * easeOut(lt / 1.2);
    ctx.fillRect(W / 2 - lw / 2, y0 + (lines.length - 1) * lh + 40 * k, lw, 4 * k);
    ctx.restore(); return true;
  }

  /* ---------- sous-titres karaoké ---------- */
  const SUB = {
    decryptage: { f: (k) => `900 ${58 * k}px Montserrat, "Arial Black", sans-serif`, up: true, ink: "#FFFFFF", hi: "#C8FF2E", stroke: true },
    actu_foot: { f: (k) => `italic 900 ${56 * k}px Montserrat, "Arial Black", sans-serif`, up: true, ink: "#FFFFFF", hi: "#FFFFFF", box: "#FF2D3D", stroke: true },
    portrait_foot: { f: (k) => `italic 600 ${60 * k}px "Playfair Display", Georgia, serif`, up: false, ink: "#FFFFFF", hi: "#E9C46A" },
    histoire_foot: { f: (k) => `${56 * k}px "Special Elite", "Courier New", monospace`, up: false, ink: "#F3E8D2", hi: "#E08A5F" },
    def: { f: (k) => `800 ${54 * k}px Manrope, Montserrat, sans-serif`, up: false, ink: "#FFFFFF", hi: "#F2C879" },
    // prières et rappels : élégant, doux, le mot prononcé s'illumine en or
    priere: { f: (k) => `600 ${64 * k}px "Cormorant Garamond", Georgia, serif`, up: false, ink: "#FFFFFF", hi: "#F2C879" },
    // astrologie : élégant, le mot prononcé s'allume en lavande cosmique
    astro: { f: (k) => `600 ${62 * k}px "Cormorant Garamond", Georgia, serif`, up: false, ink: "#FFFFFF", hi: "#C9B8FF" },
    // films & séries : capitales serrées façon générique, le mot prononcé s'allume en or
    cine: { f: (k) => `400 ${58 * k}px Anton, Impact, sans-serif`, up: true, ink: "#FFFFFF", hi: "#E8B04A" },
    // développement personnel : jaune, empattements, au centre de l'image
    sagesse: { f: (k) => `700 ${54 * k}px "Playfair Display", Georgia, serif`, up: false, ink: "#FFD84D", hi: "#FFFFFF", y: 0.5 },
    // styles choisis dans la fiche d'une chaîne
    s_impact: { f: (k) => `900 ${58 * k}px Montserrat, "Arial Black", sans-serif`, up: true, ink: "#FFFFFF", hi: "#FFFFFF", stroke: true },
    s_karaoke: { f: (k) => `900 ${58 * k}px Montserrat, "Arial Black", sans-serif`, up: true, ink: "#FFFFFF", hi: "#F5C518", stroke: true },
    s_box: { f: (k) => `900 ${54 * k}px Montserrat, "Arial Black", sans-serif`, up: true, ink: "#FFFFFF", hi: "#FFFFFF", box: "#E0522B", stroke: true },
    s_documentaire: { f: (k) => `600 ${46 * k}px Manrope, Montserrat, sans-serif`, up: false, ink: "#FFFFFF", hi: "#F2C879", band: "rgba(0,0,0,0.62)" },
    s_minimal: { f: (k) => `500 ${44 * k}px Manrope, Montserrat, sans-serif`, up: false, ink: "#FFFFFF", hi: "#FFFFFF" },
    s_neon: { f: (k) => `800 ${56 * k}px Montserrat, "Arial Black", sans-serif`, up: true, ink: "#E8FBFF", hi: "#3DF5FF", glow: "#18D8FF" },
    s_machine: { f: (k) => `${50 * k}px "Special Elite", "Courier New", monospace`, up: false, ink: "#F3E8D2", hi: "#FFFFFF", mode: "type", band: "rgba(0,0,0,0.45)" },
    s_grosmot: { f: (k) => `900 ${118 * k}px Montserrat, "Arial Black", sans-serif`, up: true, ink: "#FFFFFF", hi: "#F5C518", stroke: true, mode: "word", y: 0.55 },
    s_duo: { f: (k) => `900 ${56 * k}px Montserrat, "Arial Black", sans-serif`, up: true, ink: "#FFFFFF", hi: "#FF4F7B", stroke: true, fill: true },
    s_cinema: { f: (k) => `italic 500 ${48 * k}px "Playfair Display", Georgia, serif`, up: false, ink: "#FFFFFF", hi: "#FFFFFF", y: 0.86 },
    s_motamot: { f: (k) => `800 ${72 * k}px Manrope, Montserrat, sans-serif`, up: false, ink: "#FFFFFF", hi: "#FFFFFF", mode: "word", stroke: true },
    s_bandeau: { f: (k) => `800 ${46 * k}px Manrope, Montserrat, sans-serif`, up: true, ink: "#FFFFFF", hi: "#FFD84D", band: "rgba(12,12,16,0.82)", full: true, y: 0.88 },
  };
  // options choisies par l'utilisateur : style, taille, position, couleur du mot prononcé
  function subStyle(theme) {
    if (!theme || typeof theme !== "object") return SUB[theme] || SUB.def;
    const b = SUB[theme.key] || SUB.def, o = Object.assign({}, b);
    const sc = { s: 0.8, m: 1, l: 1.25 }[theme.size] || 1;
    if (sc !== 1) o.f = (k) => b.f(k * sc);
    if (theme.pos) o.y = { haut: 0.14, milieu: 0.52, bas: o.full ? 0.88 : 0.82 }[theme.pos] || o.y;
    if (theme.vert && !theme.pos) o.y = 0.62; // Short : sous-titres au milieu, hors de la zone des boutons YouTube
    if (theme.hi) o.hi = theme.hi;
    return o;
  }
  // regroupe les mots en petites lignes lisibles (coupure sur la ponctuation et les pauses)
  const HIDE_SUBS = new Set(["intro", "outro", "quote", "mot", "chapitre", "tactique", "carte", "duel", "frise", "classement", "fiche", "profil", "transfert", "g_carte", "g_chiffre", "g_icones", "g_egal", "g_courbe", "cle", "pile", "contexte"]);
  const KIN_K = new Set(["cle", "pile", "contexte"]);
  const TOP_SUBS = new Set(["joueur", "info", "minute", "stat", "montant", "date"]);
  function subPages(words) {
    const pages = []; let cur = [];
    const flush = () => { if (cur.length) pages.push({ s: cur[0].s, e: cur[cur.length - 1].e, w: cur }); cur = []; };
    for (let i = 0; i < words.length; i++) {
      const w = words[i], prev = cur[cur.length - 1];
      if (prev && (w.s - prev.e > 0.6 || cur.length >= 5 || cur.map((x) => x.w).join(" ").length + w.w.length > 30)) flush();
      cur.push(w);
      if (/[.!?…;:]$/.test(w.w)) flush();
    }
    flush();
    for (let i = 0; i < pages.length; i++) pages[i].e = Math.min(pages[i].e + 0.35, pages[i + 1] ? pages[i + 1].s : 1e9);
    return pages;
  }
  function pageAt(pages, t) {
    let lo = 0, hi = pages.length - 1, ans = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (pages[m].s <= t) { ans = m; lo = m + 1; } else hi = m - 1; }
    return ans >= 0 && t <= pages[ans].e ? pages[ans] : null;
  }
  function drawSubs(ctx, pages, t, W, H, theme, top) {
    const p = pageAt(pages, t);
    if (!p) return false;
    const S = subStyle(theme), k = Math.min(W, H) / 1080;
    const lt = t - p.s, pop = 0.92 + 0.08 * easeOut(lt / 0.15);
    // un seul mot à la fois, en grand (« gros mot », « mot par mot »)
    if (S.mode === "word") {
      let wi = p.w.findIndex((w, i) => t >= w.s && t < (p.w[i + 1] ? p.w[i + 1].s : p.e));
      if (wi < 0) wi = 0;
      const w = p.w[wi], word = S.up ? w.w.toUpperCase() : w.w, a = easeOut(Math.min(1, (t - w.s) / 0.12));
      ctx.save(); ctx.font = S.f(k); ctx.textAlign = "center"; ctx.textBaseline = "middle";
      const y = top ? H * 0.15 : H * (S.y || 0.8);
      ctx.translate(W / 2, y); ctx.scale(0.85 + 0.15 * a, 0.85 + 0.15 * a);
      if (S.stroke) { ctx.lineJoin = "round"; ctx.lineWidth = 12 * k; ctx.strokeStyle = "rgba(0,0,0,0.85)"; ctx.strokeText(word, 0, 0); }
      ctx.shadowColor = "rgba(0,0,0,0.8)"; ctx.shadowBlur = 18 * k; ctx.fillStyle = wi % 3 === 1 ? S.hi : S.ink; ctx.fillText(word, 0, 0);
      ctx.restore(); return true;
    }
    ctx.save(); ctx.font = S.f(k); ctx.textBaseline = "alphabetic"; ctx.textAlign = "left";
    const txt = p.w.map((w) => (S.up ? w.w.toUpperCase() : w.w));
    const gap = ctx.measureText(" ").width * 1.35, widths = txt.map((x) => ctx.measureText(x).width);
    const total = widths.reduce((a, b) => a + b, 0) + gap * (txt.length - 1);
    const y = top ? H * 0.15 : H * (S.y || 0.80);
    // voile sombre doux derrière la ligne : lisible même sur un ciel blanc
    const rw = Math.min(W * 0.55, total * 0.62 + 160 * k), rh = 95 * k;
    ctx.save(); ctx.translate(W / 2, y - 18 * k); ctx.scale(rw, rh);
    const rg = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    rg.addColorStop(0, "rgba(0,0,0,0.5)"); rg.addColorStop(0.6, "rgba(0,0,0,0.3)"); rg.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = rg; ctx.beginPath(); ctx.arc(0, 0, 1, 0, Math.PI * 2); ctx.fill(); ctx.restore();
    ctx.translate(W / 2, y); ctx.scale(pop, pop);
    let x = -total / 2;
    if (S.band) { ctx.fillStyle = S.band; if (S.full) ctx.fillRect(-W / 2 / pop, -56 * k, W / pop, 82 * k); else ctx.fillRect(x - 18 * k, -48 * k, total + 36 * k, 66 * k); }
    txt.forEach((w, i) => {
      if (S.mode === "type" && t < p.w[i].s) { x += widths[i] + gap; return; }  // machine à écrire : le mot n'est pas encore tapé
      const on = t >= p.w[i].s && t < (p.w[i + 1] ? p.w[i + 1].s : p.e);
      if (on && S.box) { ctx.fillStyle = S.box; ctx.fillRect(x - 10 * k, -50 * k, widths[i] + 20 * k, 66 * k); }
      if (S.stroke) { ctx.lineJoin = "round"; ctx.lineWidth = 9 * k; ctx.strokeStyle = "rgba(0,0,0,0.85)"; ctx.strokeText(w, x, 0); }
      else { ctx.lineJoin = "round"; ctx.lineWidth = 5 * k; ctx.strokeStyle = "rgba(0,0,0,0.55)"; ctx.strokeText(w, x, 0); ctx.shadowColor = "rgba(0,0,0,0.9)"; ctx.shadowBlur = 16 * k; }
      if (S.glow) { ctx.shadowColor = S.glow; ctx.shadowBlur = (on ? 26 : 12) * k; }
      ctx.fillStyle = on || (S.fill && t >= p.w[i].s) ? S.hi : S.ink; ctx.globalAlpha = on || t >= p.w[i].s ? 1 : 0.82;
      if (on && !S.box) { ctx.save(); ctx.translate(x + widths[i] / 2, -18 * k); ctx.scale(1.08, 1.08); ctx.fillText(w, -widths[i] / 2, 18 * k); ctx.restore(); }
      else ctx.fillText(w, x, 0);
      ctx.shadowBlur = 0; ctx.globalAlpha = 1;
      x += widths[i] + gap;
    });
    ctx.restore();
    return true;
  }


  // ── animations explicatives plein écran : duel, classement, frise, tactique ──
  const ANIMS = new Set(["duel", "classement", "frise", "tactique", "fiche", "profil", "transfert"]);
  const numOf = (v) => { const m = String(v).replace(/\s/g, "").match(/\d+(?:[.,]\d+)?/); return m ? parseFloat(m[0].replace(",", ".")) : 0; };
  function wrapLines(ctx, txt, maxW, maxLines) {
    const out = []; let cur = "";
    for (const w of String(txt).split(/\s+/)) { const t = cur ? cur + " " + w : w; if (ctx.measureText(t).width > maxW && cur) { out.push(cur); cur = w; } else cur = t; }
    if (cur) out.push(cur);
    return out.slice(0, maxLines);
  }
  function drawAnim(ctx, ov, lt, W, H) {
    const T = THEMES[ov.theme] || THEMES.decryptage, k = Math.min(W, H) / 1080, D = ov.dur, d = ov.data || {};
    const a = Math.min(easeOut(lt / 0.45), easeOut((D - lt) / 0.4));
    const light = T.style === "news" || T.style === "archive";
    const ink = light ? T.ink : "#FFFFFF", soft = light ? "rgba(20,20,30,0.55)" : "rgba(255,255,255,0.6)";
    const big = (px) => (T.abig || T.big)(px)(k), sub = (px) => (T.asub || T.sub)(px)(k), up = (x) => (T.up ? String(x).toUpperCase() : String(x));
    const ph = (t0, dur) => Math.max(0, Math.min(1, (lt - t0) / dur));
    ctx.save();
    ctx.fillStyle = `rgba(0,0,0,${0.55 * a})`; ctx.fillRect(0, 0, W, H);
    const pw = W * 0.7, phh = H * 0.72, px0 = (W - pw) / 2, py0 = (H - phh) / 2 + (1 - a) * 40 * k;
    ctx.globalAlpha = a;
    if (T.style !== "cinema") { rr(ctx, px0, py0, pw, phh, Math.max(T.r, 4) * k * 2); ctx.fillStyle = light ? T.panel : "rgba(9,12,20,0.9)"; ctx.fill(); }
    ctx.fillStyle = T.acc; ctx.fillRect(px0, py0, pw * easeOut(ph(0.15, 0.5)), 8 * k);
    // titre
    ctx.textAlign = "center"; ctx.textBaseline = "alphabetic"; ctx.fillStyle = ink;
    ctx.font = big(62); ctx.fillText(up(ov.title || ""), W / 2, py0 + 95 * k);
    if (ov.sub) { ctx.font = sub(24); ctx.fillStyle = T.acc; ctx.fillText(up(ov.sub), W / 2, py0 + 132 * k); }
    const bx = px0 + 70 * k, bw = pw - 140 * k, by = py0 + 175 * k, bh = phh - 215 * k;
    const K = ov.kind;
    if (K === "duel") {
      const rows = d.rows || [];
      ctx.font = big(54); ctx.textAlign = "left"; ctx.fillStyle = T.acc; ctx.fillText(up(d.a || ""), bx, by + 30 * k);
      ctx.textAlign = "right"; ctx.fillStyle = ink; ctx.fillText(up(d.b || ""), bx + bw, by + 30 * k);
      const rh = Math.min(150 * k, (bh - 70 * k) / Math.max(1, rows.length)), cx = bx + bw / 2, half = bw / 2 - 90 * k;
      const top = by + 70 * k + Math.max(0, (bh - 70 * k - rh * rows.length) / 2);
      rows.forEach((r, i) => {
        const p = easeOut(ph(0.45 + i * 0.25, 0.8)), y = top + i * rh, va = numOf(r.va), vb = numOf(r.vb), mx = Math.max(va, vb, 1e-6);
        ctx.textAlign = "center"; ctx.font = sub(26); ctx.fillStyle = soft; ctx.fillText(up(r.l || ""), cx, y + 18 * k);
        const barY = y + 32 * k, barH = 34 * k, gapB = 130 * k, halfB = bw / 2 - gapB;
        ctx.fillStyle = T.acc; ctx.fillRect(cx - gapB - halfB * (va / mx) * p, barY, halfB * (va / mx) * p, barH);
        ctx.fillStyle = light ? "rgba(20,20,30,0.75)" : "rgba(255,255,255,0.85)"; ctx.fillRect(cx + gapB, barY, halfB * (vb / mx) * p, barH);
        ctx.font = big(44); ctx.fillStyle = va >= vb ? T.acc : ink; ctx.textAlign = "right"; ctx.fillText(countUp(r.va, p), cx - 16 * k, barY + 32 * k);
        ctx.fillStyle = vb > va ? T.acc : ink; ctx.textAlign = "left"; ctx.fillText(countUp(r.vb, p), cx + 16 * k, barY + 32 * k);
      });
    } else if (K === "classement") {
      const rows = (d.rows || []).slice(0, 5), mx = Math.max(1e-6, ...rows.map((r) => numOf(r.v)));
      const rh = Math.min(110 * k, bh / Math.max(1, rows.length));
      rows.forEach((r, i) => {
        const p = easeOut(ph(0.4 + i * 0.18, 0.7)), y = by + i * rh, slide = (1 - p) * 80 * k;
        ctx.globalAlpha = a * p;
        ctx.textAlign = "left"; ctx.font = big(54); ctx.fillStyle = T.acc; ctx.fillText(String(i + 1), bx - slide, y + 56 * k);
        ctx.font = sub(30); ctx.fillStyle = ink; ctx.fillText(up(r.n || ""), bx + 70 * k - slide, y + 36 * k);
        const lw = (bw - 260 * k) * (numOf(r.v) / mx) * easeOut(ph(0.6 + i * 0.18, 0.8));
        ctx.fillStyle = i === 0 ? T.acc : (light ? "rgba(20,20,30,0.55)" : "rgba(255,255,255,0.55)"); ctx.fillRect(bx + 70 * k, y + 50 * k, lw, 20 * k);
        ctx.textAlign = "right"; ctx.font = big(48); ctx.fillStyle = ink; ctx.fillText(countUp(r.v, p), bx + bw, y + 62 * k);
      });
      ctx.globalAlpha = a;
    } else if (K === "frise") {
      const st = (d.steps || []).slice(0, 5), n = st.length, ly = by + bh * 0.42;
      const lp = easeOut(ph(0.3, 0.4 + 0.35 * n));
      ctx.fillStyle = soft; ctx.fillRect(bx, ly - 2 * k, bw * lp, 4 * k);
      st.forEach((s, i) => {
        const x = bx + (n === 1 ? bw / 2 : (bw * i) / (n - 1)), p = easeOut(ph(0.4 + i * 0.35, 0.5));
        if (p <= 0) return;
        ctx.globalAlpha = a * p;
        ctx.beginPath(); ctx.arc(x, ly, 14 * k * (0.6 + 0.4 * p), 0, Math.PI * 2); ctx.fillStyle = T.acc; ctx.fill();
        ctx.textAlign = i === 0 && n > 1 ? "left" : i === n - 1 && n > 1 ? "right" : "center";
        const tx = i === 0 && n > 1 ? x - 14 * k : i === n - 1 && n > 1 ? x + 14 * k : x;
        ctx.font = big(56); ctx.fillStyle = ink; ctx.fillText(countUp(s.d, p), tx, ly - 40 * k - (1 - p) * 20 * k);
        ctx.font = sub(30); ctx.fillStyle = light ? T.ink : "rgba(255,255,255,0.85)";
        wrapLines(ctx, up(s.l || ""), Math.min(340 * k, bw / Math.max(1, n) - 14 * k), 3).forEach((ln, j) => ctx.fillText(ln, tx, ly + 62 * k + j * 38 * k));
      });
      ctx.globalAlpha = a;
    } else if (K === "fiche") {
      // fiche du match : les deux équipes, le score qui tombe, puis les buteurs de chaque côté
      const cx = bx + bw / 2, sy = by + 92 * k, p0 = easeOut(ph(0.3, 0.6));
      ctx.textBaseline = "alphabetic";
      ctx.font = big(58); ctx.fillStyle = ink;
      ctx.textAlign = "right"; ctx.fillText(up(d.e1 || ""), cx - 150 * k - (1 - p0) * 60 * k, sy);
      ctx.textAlign = "left"; ctx.fillText(up(d.e2 || ""), cx + 150 * k + (1 - p0) * 60 * k, sy);
      const ps = easeOut(ph(0.75, 0.5));
      if (ps > 0) {
        ctx.save(); ctx.translate(cx, sy - 22 * k); ctx.scale(0.6 + 0.4 * ps, 0.6 + 0.4 * ps); ctx.globalAlpha = a * ps;
        rr(ctx, -120 * k, -62 * k, 240 * k, 104 * k, 10 * k); ctx.fillStyle = T.acc; ctx.fill();
        ctx.fillStyle = T.accInk || "#000"; ctx.font = big(84); ctx.textAlign = "center"; ctx.fillText(`${d.s1}  -  ${d.s2}`, 0, 28 * k);
        ctx.restore(); ctx.globalAlpha = a;
      }
      ctx.fillStyle = soft; ctx.fillRect(cx - 1 * k, sy + 50 * k, 2 * k, (bh - 150 * k) * easeOut(ph(1.0, 0.6)));
      const L = (d.buts || []).filter((b) => b.e !== 2), R2 = (d.buts || []).filter((b) => b.e === 2);
      const row = (b, i, side) => {
        const p = easeOut(ph(1.25 + i * 0.32 + (side > 0 ? 0.16 : 0), 0.5)); if (p <= 0) return;
        const y = sy + 112 * k + i * 62 * k, x = cx + side * 40 * k;
        ctx.globalAlpha = a * p; ctx.textAlign = side < 0 ? "right" : "left";
        ctx.font = sub(34); ctx.fillStyle = ink;
        const label = up(b.q) + (b.m ? "  " : "");
        ctx.fillText(side < 0 ? up(b.q) : "⚽ " + up(b.q), x - side * (1 - p) * 30 * k, y);
        if (b.m) { const w = ctx.measureText(side < 0 ? up(b.q) : "⚽ " + up(b.q)).width; ctx.fillStyle = T.acc; ctx.font = big(34);
          ctx.fillText(b.m + "'", side < 0 ? x - w - 18 * k : x + w + 18 * k, y); ctx.textAlign = side < 0 ? "right" : "left"; }
        if (side < 0) { ctx.font = sub(34); ctx.fillStyle = ink; ctx.textAlign = "left"; ctx.fillText(" ⚽", x + 2 * k, y); }
        void label;
      };
      L.slice(0, 5).forEach((b, i) => row(b, i, -1)); R2.slice(0, 5).forEach((b, i) => row(b, i, 1));
      ctx.globalAlpha = a;
    } else if (K === "profil") {
      // fiche joueur : pastille avec les initiales, nom, club / poste / âge, puis les chiffres qui montent
      const cxL = bx + 150 * k, cyL = by + 150 * k, R = 118 * k, p0 = easeOut(ph(0.3, 0.6));
      const ini = String(d.nom || ov.title || "").split(/\s+/).filter(Boolean).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
      ctx.save(); ctx.globalAlpha = a * p0; ctx.translate(cxL, cyL); ctx.scale(0.7 + 0.3 * p0, 0.7 + 0.3 * p0);
      ctx.beginPath(); ctx.arc(0, 0, R, 0, Math.PI * 2); ctx.fillStyle = light ? "rgba(20,20,30,0.1)" : "rgba(255,255,255,0.08)"; ctx.fill();
      ctx.lineWidth = 7 * k; ctx.strokeStyle = T.acc; ctx.beginPath(); ctx.arc(0, 0, R, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * easeOut(ph(0.4, 0.9))); ctx.stroke();
      ctx.fillStyle = ink; ctx.font = big(110); ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText(ini || "⚽", 0, 6 * k);
      ctx.restore(); ctx.globalAlpha = a; ctx.textBaseline = "alphabetic";
      const tx = cxL + R + 60 * k, slide = (1 - easeOut(ph(0.5, 0.6))) * 50 * k;
      ctx.textAlign = "left"; ctx.globalAlpha = a * easeOut(ph(0.5, 0.5));
      ctx.font = big(78); ctx.fillStyle = ink; ctx.fillText(up(d.nom || ""), tx + slide, cyL - 20 * k);
      const info = [d.club, d.poste, d.age ? d.age + " ans" : "", d.pays].filter(Boolean).join("  ·  ");
      if (info) { ctx.font = sub(30); ctx.fillStyle = T.acc; ctx.fillText(up(info), tx + slide * 1.4, cyL + 36 * k); }
      ctx.globalAlpha = a;
      const st = (d.stats || []).slice(0, 4), n = st.length;
      if (n) {
        const gy = by + 330 * k, gw = (bw - 30 * k * (n - 1)) / n, gh = Math.min(170 * k, by + bh - gy);
        st.forEach((r, i) => {
          const p = easeOut(ph(0.9 + i * 0.22, 0.7)); if (p <= 0) return;
          const x = bx + i * (gw + 30 * k), y = gy + (1 - p) * 40 * k;
          ctx.globalAlpha = a * p;
          rr(ctx, x, y, gw, gh, 10 * k); ctx.fillStyle = light ? "rgba(20,20,30,0.06)" : "rgba(255,255,255,0.06)"; ctx.fill();
          ctx.fillStyle = T.acc; ctx.fillRect(x, y + gh - 6 * k, gw * easeOut(ph(1.1 + i * 0.22, 0.8)), 6 * k);
          ctx.textAlign = "center"; ctx.font = big(76); ctx.fillStyle = ink; ctx.fillText(countUp(r.v, easeOut(ph(0.9 + i * 0.22, 1.1))), x + gw / 2, y + gh * 0.56);
          ctx.font = sub(24); ctx.fillStyle = soft; wrapLines(ctx, up(r.l || ""), gw - 24 * k, 2).forEach((ln, j) => ctx.fillText(ln, x + gw / 2, y + gh * 0.56 + 40 * k + j * 28 * k));
        });
        ctx.globalAlpha = a;
      }
    } else if (K === "transfert") {
      // transfert : club de départ → club d'arrivée, le ballon voyage sur la flèche, puis le montant tombe
      const cy = by + bh * 0.38, xL = bx + 150 * k, xR = bx + bw - 150 * k, R = 92 * k;
      const badge = (name, x, t0, hi) => {
        const p = easeOut(ph(t0, 0.5)); if (p <= 0) return;
        const nm = String(name || "").trim();
        const ini = nm.length <= 4 ? nm.toUpperCase() : (nm.split(/[\s-]+/).filter((w) => w.length > 2).map((w) => w[0]).join("").slice(0, 3).toUpperCase() || nm.slice(0, 3).toUpperCase());
        ctx.save(); ctx.globalAlpha = a * p; ctx.translate(x, cy); ctx.scale(0.6 + 0.4 * p, 0.6 + 0.4 * p);
        ctx.beginPath(); ctx.arc(0, 0, R, 0, Math.PI * 2); ctx.fillStyle = hi ? T.acc : (light ? "rgba(20,20,30,0.12)" : "rgba(255,255,255,0.1)"); ctx.fill();
        ctx.lineWidth = 4 * k; ctx.strokeStyle = hi ? T.acc : soft; ctx.stroke();
        ctx.fillStyle = hi ? (T.accInk || "#000") : ink; ctx.font = big(64); ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText(ini, 0, 4 * k);
        ctx.restore(); ctx.globalAlpha = a * p; ctx.textBaseline = "alphabetic";
        ctx.font = sub(30); ctx.fillStyle = ink; ctx.textAlign = "center";
        wrapLines(ctx, up(name || ""), 300 * k, 2).forEach((ln, j) => ctx.fillText(ln, x, cy + R + 50 * k + j * 34 * k));
        ctx.globalAlpha = a;
      };
      badge(d.de, xL, 0.3, false);
      badge(d.vers, xR, 1.9, true);
      // flèche en arc
      const pa = easeOut(ph(0.7, 1.4)), x0 = xL + R + 24 * k, x1 = xR - R - 24 * k, lift = 120 * k;
      const at = (u) => [x0 + (x1 - x0) * u, cy - Math.sin(Math.PI * u) * lift];
      if (pa > 0) {
        ctx.strokeStyle = T.acc; ctx.lineWidth = 6 * k; ctx.setLineDash([18 * k, 12 * k]); ctx.beginPath();
        for (let i = 0; i <= 40; i++) { const u = (i / 40) * pa, [x, y] = at(u); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
        ctx.stroke(); ctx.setLineDash([]);
        const [bxp, byp] = at(pa);
        ctx.save(); ctx.translate(bxp, byp); ctx.rotate(pa * Math.PI * 4);
        ctx.font = `${54 * k}px "Noto Color Emoji", "Segoe UI Emoji", "Apple Color Emoji", sans-serif`; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText("⚽", 0, 0);
        ctx.restore(); ctx.textBaseline = "alphabetic";
      }
      if (d.montant) {
        const pm = easeOut(ph(2.3, 0.6));
        if (pm > 0) {
          ctx.save(); ctx.globalAlpha = a * pm; ctx.translate(bx + bw / 2, by + bh - 40 * k); ctx.scale(0.7 + 0.3 * pm, 0.7 + 0.3 * pm);
          ctx.font = big(120); ctx.textAlign = "center"; ctx.fillStyle = T.acc;
          if (!light) { ctx.shadowColor = "rgba(0,0,0,0.5)"; ctx.shadowBlur = 24 * k; } ctx.fillText(countUp(d.montant, easeOut(ph(2.3, 1.2))), 0, 0);
          ctx.restore(); ctx.globalAlpha = a;
        }
      }
    } else if (K === "tactique") {
      // terrain vu de dessus, l'équipe 1 attaque vers la droite
      const fx = bx + 20 * k, fw = bw - 40 * k, fh = Math.min(bh, fw * 0.62), fy = by + (bh - fh) / 2;
      ctx.fillStyle = "#1E6B3A"; ctx.fillRect(fx, fy, fw, fh);
      for (let i = 0; i < 8; i++) if (i % 2) { ctx.fillStyle = "rgba(255,255,255,0.04)"; ctx.fillRect(fx + (fw * i) / 8, fy, fw / 8, fh); }
      ctx.strokeStyle = "rgba(255,255,255,0.75)"; ctx.lineWidth = 3 * k;
      ctx.strokeRect(fx, fy, fw, fh); ctx.beginPath(); ctx.moveTo(fx + fw / 2, fy); ctx.lineTo(fx + fw / 2, fy + fh); ctx.stroke();
      ctx.beginPath(); ctx.arc(fx + fw / 2, fy + fh / 2, fh * 0.15, 0, Math.PI * 2); ctx.stroke();
      ctx.strokeRect(fx, fy + fh * 0.22, fw * 0.14, fh * 0.56); ctx.strokeRect(fx + fw * 0.86, fy + fh * 0.22, fw * 0.14, fh * 0.56);
      const team = (form, side, col, t0) => {
        const lines = String(form || "").split("-").map((x) => parseInt(x, 10)).filter((x) => x > 0 && x < 7);
        if (!lines.length) return;
        const all = [[1], ...lines.map((c) => Array(c).fill(0))];
        let idx = 0;
        all.forEach((row, li) => {
          const depth = li === 0 ? 0.04 : 0.1 + (0.36 * li) / lines.length;
          const xx = side < 0 ? fx + fw * depth : fx + fw * (1 - depth);
          row.forEach((_, j) => {
            const p = easeOut(ph(t0 + idx * 0.06, 0.4)); idx++;
            if (p <= 0) return;
            const yy = fy + (fh * (j + 1)) / (row.length + 1);
            ctx.globalAlpha = a * p; ctx.beginPath(); ctx.arc(xx, yy, 17 * k * p, 0, Math.PI * 2); ctx.fillStyle = col; ctx.fill();
            ctx.strokeStyle = "rgba(0,0,0,0.45)"; ctx.lineWidth = 2 * k; ctx.stroke();
          });
        });
        ctx.globalAlpha = a;
        ctx.font = big(40); ctx.fillStyle = T.style === "cinema" ? "#fff" : ink; ctx.textAlign = side < 0 ? "left" : "right";
        ctx.fillText(up((d[side < 0 ? "e1" : "e2"] || "") + " " + form).trim(), side < 0 ? fx + 16 * k : fx + fw - 16 * k, fy - 16 * k);
      };
      team(d.f1, -1, T.acc === "#FFFFFF" ? "#FF2D3D" : T.acc, 0.5);
      if (d.f2) team(d.f2, 1, "#FFFFFF", 0.9);
      const lane = { gauche: 0.22, axe: 0.5, droite: 0.78 }[d.zone];
      if (lane) {
        const p = easeOut(ph(1.8, 1.1)), x0 = fx + fw * 0.45, x1 = x0 + (fx + fw * 0.88 - x0) * p, yy = fy + fh * lane;
        if (p > 0) {
          ctx.strokeStyle = "#FFE14D"; ctx.lineWidth = 8 * k; ctx.setLineDash([22 * k, 14 * k]); ctx.beginPath(); ctx.moveTo(x0, yy); ctx.lineTo(x1, yy); ctx.stroke(); ctx.setLineDash([]);
          ctx.fillStyle = "#FFE14D"; ctx.beginPath(); ctx.moveTo(x1 + 26 * k, yy); ctx.lineTo(x1 - 6 * k, yy - 20 * k); ctx.lineTo(x1 - 6 * k, yy + 20 * k); ctx.closePath(); ctx.fill();
        }
      }
    }
    ctx.restore();
    return true;
  }


  // ── ouverture (titre) et fermeture (Amen + abonne-toi) ──
  function wrapTxt(ctx, txt, maxW, maxL) {
    const out = []; let cur = "";
    for (const w of String(txt).split(/\s+/)) { const t = cur ? cur + " " + w : w; if (ctx.measureText(t).width > maxW && cur) { out.push(cur); cur = w; } else cur = t; }
    if (cur) out.push(cur); return out.slice(0, maxL);
  }
  function drawIntro(ctx, ov, lt, W, H) {
    const k = Math.min(W, H) / 1080, D = ov.dur, a = Math.min(ez(lt / 0.9), ez((D - lt) / 0.9)), foot = !!THEMES[ov.theme];
    const T = foot ? THEMES[ov.theme] : null;
    ctx.save();
    const g = ctx.createRadialGradient(W / 2, H / 2, 0, W / 2, H / 2, W * 0.65);
    g.addColorStop(0, `rgba(0,0,0,${0.35 * a})`); g.addColorStop(1, `rgba(0,0,0,${0.7 * a})`);
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    ctx.globalAlpha = a; ctx.textAlign = "center"; ctx.textBaseline = "alphabetic";
    const acc = foot ? T.acc : "rgba(236,204,134,1)";
    const rise = (1 - ez(lt / 1.4)) * 30 * k;
    ctx.font = `700 ${22 * k}px Montserrat, sans-serif`; ctx.letterSpacing = `${10 * k}px`; ctx.fillStyle = acc;
    ctx.fillText(String(ov.sub || "").toUpperCase(), W / 2, H * 0.36 + rise);
    ctx.letterSpacing = "0px";
    const big = foot ? (px) => `400 ${px}px Anton, Impact, sans-serif` : (px) => `600 ${px}px "Cormorant Garamond", Georgia, serif`;
    let px = foot ? 112 : 104; const title = foot ? String(ov.text || "").toUpperCase() : String(ov.text || "");
    let lines;
    for (; px > 40; px -= 4) { ctx.font = big(px * k); lines = wrapTxt(ctx, title, W * 0.78, 3); if (lines.join(" ").length >= title.length - 1) break; }
    ctx.fillStyle = "#FFFFFF"; ctx.shadowColor = "rgba(0,0,0,0.6)"; ctx.shadowBlur = 24 * k;
    const lh = px * k * 1.08, y0 = H * 0.5 - ((lines.length - 1) * lh) / 2 + px * k * 0.3 + rise;
    lines.forEach((l, i) => ctx.fillText(l, W / 2, y0 + i * lh));
    ctx.shadowBlur = 0;
    const lw = W * 0.18 * ez(Math.max(0, lt - 0.3) / 1.2), ly = y0 + (lines.length - 1) * lh + 52 * k;
    ctx.fillStyle = acc; ctx.fillRect(W / 2 - lw, ly, lw * 2, Math.max(1.5, 2 * k));
    ctx.restore();
    return true;
  }
  function drawOutro(ctx, ov, lt, W, H) {
    const k = Math.min(W, H) / 1080, D = ov.dur, a = Math.min(ez(lt / 0.8), ez((D - lt) / 0.6)), foot = !!THEMES[ov.theme];
    ctx.save();
    ctx.fillStyle = `rgba(0,0,0,${0.35 * a})`; ctx.fillRect(0, 0, W, H);
    ctx.globalAlpha = a; ctx.textAlign = "center"; ctx.textBaseline = "alphabetic";
    const acc = foot ? THEMES[ov.theme].acc : "rgba(236,204,134,1)";
    const cy = H * 0.42 + (1 - ez(lt / 1.2)) * 26 * k;
    ctx.shadowColor = "rgba(0,0,0,0.6)"; ctx.shadowBlur = 22 * k;
    if (ov.text) {
      ctx.font = foot ? `400 ${120 * k}px Anton, Impact, sans-serif` : `italic 500 ${130 * k}px "Cormorant Garamond", Georgia, serif`;
      ctx.fillStyle = foot ? "#FFFFFF" : acc; ctx.fillText(ov.text, W / 2, cy);
    }
    ctx.font = `600 ${34 * k}px Montserrat, sans-serif`; ctx.fillStyle = "#FFFFFF";
    ctx.fillText(ov.sub || "", W / 2, cy + 70 * k);
    ctx.shadowBlur = 0;
    // bouton « S'abonner » qui se fait cliquer
    const bt = Math.max(0, lt - 1.0), pop = ez(Math.min(1, bt / 0.5)), clicked = bt > 2.1;
    const bw = 380 * k, bh = 92 * k, bx = W / 2 - bw / 2, by = cy + 120 * k;
    ctx.save(); ctx.translate(W / 2, by + bh / 2); const sc = (0.85 + 0.15 * pop) * (bt > 1.9 && bt < 2.2 ? 0.93 : 1); ctx.scale(sc, sc); ctx.translate(-W / 2, -(by + bh / 2));
    ctx.globalAlpha = a * pop;
    rr(ctx, bx, by, bw, bh, bh / 2); ctx.fillStyle = clicked ? "#3A3A3A" : "#E62117"; ctx.fill();
    ctx.font = `800 ${34 * k}px Montserrat, sans-serif`; ctx.fillStyle = "#FFFFFF"; ctx.textBaseline = "middle";
    ctx.fillText(clicked ? "ABONNÉ ✓" : "S'ABONNER", W / 2 + (clicked ? 0 : 22 * k), by + bh / 2 + 2 * k);
    if (!clicked) { // petite cloche
      const cx = bx + 62 * k, cyb = by + bh / 2; ctx.fillStyle = "#FFFFFF"; ctx.beginPath();
      ctx.moveTo(cx - 15 * k, cyb + 10 * k); ctx.quadraticCurveTo(cx - 13 * k, cyb - 16 * k, cx, cyb - 18 * k); ctx.quadraticCurveTo(cx + 13 * k, cyb - 16 * k, cx + 15 * k, cyb + 10 * k); ctx.closePath(); ctx.fill();
      ctx.beginPath(); ctx.arc(cx, cyb + 15 * k, 5 * k, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();
    // curseur qui vient cliquer
    if (bt > 0.9 && bt < 3.4) {
      const p = ez(Math.min(1, (bt - 0.9) / 0.9)), mx = W / 2 + 260 * k - 200 * k * p, my = by + bh + 150 * k - 110 * k * p;
      ctx.globalAlpha = a; ctx.fillStyle = "#FFFFFF"; ctx.strokeStyle = "#000"; ctx.lineWidth = 2.5 * k; ctx.beginPath();
      ctx.moveTo(mx, my); ctx.lineTo(mx, my + 46 * k); ctx.lineTo(mx + 12 * k, my + 35 * k); ctx.lineTo(mx + 21 * k, my + 54 * k); ctx.lineTo(mx + 29 * k, my + 50 * k); ctx.lineTo(mx + 20 * k, my + 32 * k); ctx.lineTo(mx + 35 * k, my + 32 * k); ctx.closePath(); ctx.fill(); ctx.stroke();
      if (bt > 1.9 && bt < 2.5) { const r = (bt - 1.9) / 0.6; ctx.globalAlpha = a * (1 - r); ctx.strokeStyle = "#FFFFFF"; ctx.lineWidth = 3 * k; ctx.beginPath(); ctx.arc(mx, my, 20 * k + 40 * k * r, 0, Math.PI * 2); ctx.stroke(); }
    }
    ctx.restore();
    return true;
  }

  /* ---------- développement personnel : bouton « S'abonner » en coin et onde sonore ---------- */
  function drawAbo(ctx, ov, lt, W, H) {
    const k = Math.min(W, H) / 1080, D = ov.dur, a = Math.min(easeOut(lt / 0.4), easeOut((D - lt) / 0.4));
    const bt = lt, clicked = bt > 1.9, x = 40 * k, y = 40 * k, bw = 250 * k, bh = 62 * k;
    ctx.save(); ctx.globalAlpha = a; ctx.translate(-(1 - easeOut(lt / 0.45)) * 300 * k, 0);
    const sc = bt > 1.7 && bt < 2.0 ? 0.93 : 1; ctx.translate(x + bw / 2, y + bh / 2); ctx.scale(sc, sc); ctx.translate(-(x + bw / 2), -(y + bh / 2));
    rr(ctx, x, y, bw, bh, bh / 2); ctx.fillStyle = clicked ? "#3A3A3A" : "#E62117"; ctx.fill();
    ctx.font = `800 ${24 * k}px Montserrat, sans-serif`; ctx.fillStyle = "#FFFFFF"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillText(clicked ? "ABONNÉ ✓" : "S'ABONNER", x + bw / 2 + (clicked ? 0 : 16 * k), y + bh / 2 + 1 * k);
    if (!clicked) { const cx = x + 40 * k, cy = y + bh / 2; ctx.beginPath(); ctx.moveTo(cx - 10 * k, cy + 7 * k); ctx.quadraticCurveTo(cx - 9 * k, cy - 11 * k, cx, cy - 12 * k);
      ctx.quadraticCurveTo(cx + 9 * k, cy - 11 * k, cx + 10 * k, cy + 7 * k); ctx.closePath(); ctx.fill(); ctx.beginPath(); ctx.arc(cx, cy + 10 * k, 3.5 * k, 0, Math.PI * 2); ctx.fill(); }
    ctx.restore();
    if (bt > 0.7 && bt < 2.8) { // le curseur vient cliquer
      const p = easeOut((bt - 0.7) / 0.9), mx = x + bw * 0.7 + 160 * k * (1 - p), my = y + bh * 0.6 + 90 * k * (1 - p);
      ctx.save(); ctx.globalAlpha = a; ctx.fillStyle = "#FFFFFF"; ctx.strokeStyle = "#000"; ctx.lineWidth = 2 * k; ctx.beginPath();
      ctx.moveTo(mx, my); ctx.lineTo(mx, my + 34 * k); ctx.lineTo(mx + 9 * k, my + 26 * k); ctx.lineTo(mx + 16 * k, my + 40 * k); ctx.lineTo(mx + 22 * k, my + 37 * k); ctx.lineTo(mx + 15 * k, my + 24 * k); ctx.lineTo(mx + 26 * k, my + 24 * k); ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.restore();
    }
    return true;
  }
  // onde sonore qui suit la voix (env : niveau 0-100, 20 valeurs par seconde)
  function drawWave(ctx, env, t, W, H) {
    if (!env || !env.length) return;
    const k = Math.min(W, H) / 1080, i = Math.min(env.length - 1, Math.max(0, Math.floor(t * 20)));
    const lvl = (env[i] * 0.6 + (env[Math.max(0, i - 1)] || 0) * 0.25 + (env[Math.min(env.length - 1, i + 1)] || 0) * 0.15) / 100;
    const n = 31, bw = 5 * k, gap = 5 * k, x0 = 70 * k, cy = H - 120 * k;
    ctx.save(); ctx.fillStyle = "rgba(255,255,255,0.92)"; ctx.shadowColor = "rgba(0,0,0,0.5)"; ctx.shadowBlur = 8 * k;
    for (let b = 0; b < n; b++) {
      const c = 1 - Math.abs(b - (n - 1) / 2) / ((n - 1) / 2);                 // plus haut au centre
      const wob = 0.55 + 0.45 * Math.abs(Math.sin(b * 1.7 + t * 9.3) * Math.cos(b * 0.6 - t * 5.1));
      const h = Math.max(4 * k, (8 + 110 * lvl * (0.25 + 0.75 * c) * wob) * k);
      rr(ctx, x0 + b * (bw + gap), cy - h / 2, bw, h, bw / 2); ctx.fill();
    }
    ctx.restore();
  }

  /* ---------- habillage « chaîne foot premium » : phrases-clés, piles de stats, écrans d'explication ---------- */
  const PHOTOS = {};
  const GOLD2 = "#F5C451";
  const kinTheme = (ov) => THEMES[ov.theme] || THEMES.decryptage;
  const KF = {
    sans: (px, k) => `800 ${px * k}px Manrope, Montserrat, sans-serif`,
    cond: (px, k) => `800 ${px * 0.86 * k}px Manrope, Montserrat, sans-serif`, // droite et épurée (choix de Josias)
    serif: (px, k) => `italic 600 ${px * k}px "Playfair Display", Georgia, serif`,
  };
  const normW = (w) => String(w).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");
  // dessine une ligne mot par mot ; les mots du mot-clé changent de police/couleur
  function wordLine(ctx, words, kwSet, x, y, align, lt, step, fontN, fontK, colN, colK, k) {
    const parts = words.map((w) => { const isK = kwSet.has(normW(w)); ctx.font = isK ? fontK : fontN; return { w, isK, wd: ctx.measureText(w + " ").width }; });
    const tot = parts.reduce((a, p) => a + p.wd, 0);
    let cx = align === "center" ? x - tot / 2 : x;
    ctx.textAlign = "left"; ctx.textBaseline = "alphabetic";
    parts.forEach((p, j) => {
      const pa = easeOut((lt - j * step) / 0.22); if (pa <= 0) { cx += p.wd; return; }
      ctx.save(); ctx.globalAlpha *= pa; ctx.font = p.isK ? fontK : fontN; ctx.fillStyle = p.isK ? colK : colN;
      ctx.shadowColor = "rgba(0,0,0,0.75)"; ctx.shadowBlur = 16 * k; ctx.shadowOffsetY = 2 * k;
      ctx.fillText(p.w, cx, y + (1 - pa) * 14 * k); ctx.restore(); cx += p.wd;
    });
    return tot;
  }
  function drawCle(ctx, ov, lt, W, H) {
    const T = kinTheme(ov), k = Math.min(W, H) / 1080, D = ov.dur;
    const a = Math.min(1, easeOut((D - lt) / 0.3));
    const words = String(ov.title).split(/\s+/), kw = new Set(String(ov.sub || "").split(/\s+/).map(normW));
    const step = Math.min(0.3, Math.max(0.12, (D - 1.3) / words.length));
    ctx.save(); ctx.globalAlpha = a;
    if ((ov.data || {}).pos === "centre") {
      const g = ctx.createRadialGradient(W / 2, H / 2, 0, W / 2, H / 2, W * 0.45); g.addColorStop(0, `rgba(0,0,0,${0.35 * a})`); g.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
      wordLine(ctx, words, kw, W / 2, H * 0.53, "center", lt, step, KF.sans(74, k), KF.serif(80, k), "#FFFFFF", GOLD2, k);
    } else {
      const g = ctx.createLinearGradient(0, H * 0.62, 0, H); g.addColorStop(0, "rgba(0,0,0,0)"); g.addColorStop(1, `rgba(0,0,0,${0.5 * a})`);
      ctx.fillStyle = g; ctx.fillRect(0, H * 0.62, W, H * 0.38);
      const up = words.map((w) => w.toUpperCase());
      wordLine(ctx, up, kw, 96 * k, H * 0.86, "left", lt, step, KF.cond(62, k), KF.cond(62, k), "#FFFFFF", T.acc, k);
    }
    ctx.restore(); return true;
  }
  function photoCircle(ctx, ph, cx, cy, r, ring, k) {
    const img = ph && PHOTOS[ph.rid];
    ctx.save(); ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.closePath();
    if (img) {
      ctx.clip();
      const f = ph.focus || [0.5, 0.35], iw = img.width, ih = img.height, side = Math.min(iw, ih) * 0.72;
      const sx = Math.max(0, Math.min(iw - side, f[0] * iw - side / 2)), sy = Math.max(0, Math.min(ih - side, f[1] * ih - side / 2));
      ctx.drawImage(img, sx, sy, side, side, cx - r, cy - r, r * 2, r * 2);
    } else {
      ctx.fillStyle = "#1b2233"; ctx.fill();
      ctx.fillStyle = "#fff"; ctx.font = `800 ${r * 0.8}px Manrope, sans-serif`; ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText(String((ph && ph.name) || "?").trim().charAt(0).toUpperCase(), cx, cy + r * 0.04);
    }
    ctx.restore();
    ctx.save(); ctx.strokeStyle = ring; ctx.lineWidth = 4 * k; ctx.beginPath(); ctx.arc(cx, cy, r + 3 * k, 0, Math.PI * 2); ctx.stroke(); ctx.restore();
  }
  function drawPile(ctx, ov, lt, W, H) {
    const T = kinTheme(ov), k = Math.min(W, H) / 1080, D = ov.dur, d = ov.data || {}, rows = d.rows || [];
    const a = Math.min(easeOut(lt / 0.3), easeOut((D - lt) / 0.4));
    const ph = (ov.photos || [])[0], x0 = 96 * k, lh = 64 * k, yb = H - 120 * k;
    const g = ctx.createLinearGradient(0, H * 0.5, 0, H); g.addColorStop(0, "rgba(0,0,0,0)"); g.addColorStop(1, `rgba(0,0,0,${0.55 * a})`);
    ctx.save(); ctx.fillStyle = g; ctx.fillRect(0, H * 0.5, W, H * 0.5); ctx.restore();
    const shown = rows.filter((r) => lt >= r[0]);
    const top = yb - (shown.length - 1) * lh;
    let tx = x0;
    if (ph) { const pa = easeOut(lt / 0.4); ctx.save(); ctx.globalAlpha = a * pa; photoCircle(ctx, ph, x0 + 44 * k, top - 22 * k, 44 * k, T.acc, k); ctx.restore(); tx = x0 + 112 * k; }
    shown.forEach((r, j) => {
      const pa = easeOut((lt - r[0]) / 0.3), y = top + j * lh + (1 - pa) * 10 * k;
      ctx.save(); ctx.globalAlpha = a * pa; ctx.translate(-(1 - pa) * 40 * k, 0);
      ctx.fillStyle = T.acc; ctx.beginPath(); ctx.arc(tx + 9 * k, y - 16 * k, 7 * k, 0, Math.PI * 2); ctx.fill();
      const words = String(r[1]).toUpperCase().split(/\s+/), kw = new Set(words.filter((w) => /\d/.test(w)).map(normW));
      if (j === rows.length - 1 && !kw.size) words.forEach((w) => kw.add(normW(w)));
      wordLine(ctx, words, kw, tx + 30 * k, y, "left", 99, 0, KF.cond(50, k), KF.cond(50, k), "#FFFFFF", T.acc, k);
      ctx.restore();
    });
    return true;
  }
  function drawCtx(ctx, ov, lt, W, H) {
    const k = Math.min(W, H) / 1080, D = ov.dur, d = ov.data || {};
    const a = Math.min(easeOut(lt / 0.35), easeOut((D - lt) / 0.4));
    ctx.save(); ctx.globalAlpha = a;
    let g = ctx.createLinearGradient(0, 0, 0, H); g.addColorStop(0, "#0a0f1e"); g.addColorStop(1, "#04060c");
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    g = ctx.createRadialGradient(W / 2, H * 1.05, 0, W / 2, H * 1.05, W * 0.55);
    g.addColorStop(0, `rgba(245,196,81,${0.34 + 0.06 * Math.sin(lt * 2)})`); g.addColorStop(0.5, "rgba(245,150,40,0.08)"); g.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    g = ctx.createRadialGradient(W * 0.2, H * 0.1, 0, W * 0.2, H * 0.1, W * 0.5); g.addColorStop(0, "rgba(60,90,200,0.18)"); g.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    const phs = (ov.photos || []).slice(0, 2), qui = (d.qui || []).slice(0, 2);
    const people = qui.map((n, i) => phs.find((p) => p && p.name && normW(p.name).includes(normW(n).slice(-5))) || { name: n, rid: null });
    const r = 82 * k, cy = H * 0.36;
    people.forEach((p, i) => {
      const cx = W / 2 + (people.length === 2 ? (i ? 1 : -1) * 150 * k : 0), pa = easeOut((lt - 0.15 - i * 0.2) / 0.5);
      ctx.save(); ctx.globalAlpha = a * pa; ctx.translate(0, (1 - pa) * 20 * k);
      photoCircle(ctx, p.rid ? p : { name: p.name }, cx, cy, r, GOLD2, k);
      ctx.fillStyle = "rgba(255,255,255,0.85)"; ctx.font = `700 ${22 * k}px Manrope, sans-serif`; ctx.textAlign = "center"; ctx.textBaseline = "alphabetic";
      ctx.letterSpacing = `${4 * k}px`; ctx.fillText(String(p.name || "").toUpperCase(), cx, cy + r + 44 * k); ctx.letterSpacing = "0px";
      ctx.restore();
    });
    const words = String(ov.title).split(/\s+/), kw = new Set(String(ov.sub || "").split(/\s+/).map(normW));
    const ty = people.length ? H * 0.66 : H * 0.52;
    // titre sur 1 ou 2 lignes
    ctx.font = KF.sans(58, k); const full = ctx.measureText(ov.title).width;
    const lines = full > W * 0.8 ? [words.slice(0, Math.ceil(words.length / 2)), words.slice(Math.ceil(words.length / 2))] : [words];
    const step = Math.min(0.22, 2.4 / words.length);
    let off = 0;
    lines.forEach((ln, li) => { wordLine(ctx, ln, kw, W / 2, ty + li * 74 * k, "center", lt - 0.5 - off * step, step, KF.sans(58, k), KF.serif(62, k), "#FFFFFF", GOLD2, k); off += ln.length; });
    ctx.restore(); return true;
  }
  async function loadPhotos(list) {
    for (const p of list || []) {
      if (!p || !p.rid || PHOTOS[p.rid] || !window.LuminaRes) continue;
      const f = window.LuminaRes.fileOf(p.rid); if (!f) continue;
      try { PHOTOS[p.rid] = await createImageBitmap(f, { resizeWidth: 480, resizeQuality: "high" }); } catch (e) {}
    }
  }

  // arrêt sur image « projecteur » : tout s'assombrit sauf le joueur, un cercle l'entoure, son nom apparaît
  function drawSpot(ctx, ov, lt, W, H) {
    const T = THEMES[ov.theme] || THEMES.decryptage, k = Math.min(W, H) / 1080, D = ov.dur;
    const a = Math.min(easeOut(lt / 0.35), easeOut((D - lt) / 0.35));
    const f = ov._sf || [0.5, 0.42], fx = W * Math.min(0.85, Math.max(0.15, f[0])), fy = H * Math.min(0.8, Math.max(0.2, f[1]));
    const R = H * 0.2 * (1.25 - 0.25 * easeOut(lt / 0.7));
    ctx.save();
    // voile + désaturation hors du cercle
    ctx.save(); ctx.beginPath(); ctx.rect(0, 0, W, H); ctx.arc(fx, fy, R, 0, Math.PI * 2, true); ctx.clip("evenodd");
    ctx.globalAlpha = a; ctx.globalCompositeOperation = "saturation"; ctx.fillStyle = "#808080"; ctx.fillRect(0, 0, W, H);
    ctx.globalCompositeOperation = "source-over"; ctx.fillStyle = "rgba(0,0,0,0.55)"; ctx.fillRect(0, 0, W, H);
    ctx.restore();
    const g = ctx.createRadialGradient(fx, fy, R * 0.85, fx, fy, R * 1.25);
    g.addColorStop(0, "rgba(0,0,0,0)"); g.addColorStop(1, `rgba(0,0,0,${0.35 * a})`);
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(fx, fy, R * 1.25, 0, Math.PI * 2); ctx.fill();
    // cercle qui se dessine + petit battement
    const pc = easeOut(lt / 0.6), pulse = 1 + 0.04 * Math.sin(lt * 5);
    ctx.globalAlpha = a; ctx.strokeStyle = T.acc; ctx.lineWidth = 6 * k;
    ctx.beginPath(); ctx.arc(fx, fy, R * pulse, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * pc); ctx.stroke();
    ctx.lineWidth = 2 * k; ctx.globalAlpha = a * 0.5; ctx.beginPath(); ctx.arc(fx, fy, R * pulse + 14 * k, 0, Math.PI * 2); ctx.stroke();
    // trait vers le nom
    const side = fx > W / 2 ? -1 : 1, ex = fx + side * (R + 40 * k), lx = ex + side * 110 * k, ly = fy - R * 0.55;
    const pl = easeOut((lt - 0.45) / 0.4);
    if (pl > 0) {
      ctx.globalAlpha = a; ctx.lineWidth = 4 * k; ctx.strokeStyle = T.acc;
      const sx = fx + side * R * 0.71, sy = fy - R * 0.71;
      ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(sx + (ex - sx) * pl, sy + (ly - sy) * pl); if (pl >= 1) ctx.lineTo(lx, ly); ctx.stroke();
    }
    const pn = easeOut((lt - 0.8) / 0.45);
    if (pn > 0) {
      ctx.globalAlpha = a * pn; ctx.textBaseline = "alphabetic"; ctx.textAlign = side > 0 ? "left" : "right";
      const tx = lx + side * 14 * k;
      ctx.font = T.big(76)(k); ctx.fillStyle = "#FFFFFF"; ctx.shadowColor = "rgba(0,0,0,0.7)"; ctx.shadowBlur = 18 * k;
      ctx.fillText(T.up ? ov.title.toUpperCase() : ov.title, tx + side * (1 - pn) * 30 * k, ly + 26 * k);
      if (ov.sub) { ctx.shadowBlur = 0; ctx.font = T.sub(26)(k); ctx.fillStyle = T.acc; ctx.fillText(ov.sub.toUpperCase(), tx, ly + 66 * k); }
    }
    ctx.restore();
    return true;
  }
  /* ---------- habillage documentaire : cartes satellites, dates, chiffres, icônes, équivalences, courbes ---------- */
  const GFX = { acc: "#E9C46A", world: null, maps: {}, icons: {} };
  const GFX_FULL = new Set(["g_carte", "g_chiffre", "g_icones", "g_egal", "g_courbe"]);
  function gfxSet(o) { Object.assign(GFX, o || {}); }
  const fmtBig = (v) => String(v).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  // géométrie des pays (Natural Earth, domaine public)
  function ctryOf(a3) { return (GFX.world || []).find((c) => c.a3 === a3); }
  function ringsOf(c) { return c.t === "Polygon" ? [c.c] : c.c; }
  function bboxOf(codes, extra) {
    let x0 = 999, y0 = 999, x1 = -999, y1 = -999;
    const add = (lon, lat) => { x0 = Math.min(x0, lon); x1 = Math.max(x1, lon); y0 = Math.min(y0, lat); y1 = Math.max(y1, lat); };
    for (const a3 of codes || []) { const c = ctryOf(a3); if (!c) continue; for (const poly of ringsOf(c)) for (const [lon, lat] of poly[0]) add(lon, lat); }
    for (const p of extra || []) if (p) add(p.lon, p.lat);
    return x0 > x1 ? null : [x0, y0, x1, y1];
  }
  // cadre 16:9 autour d'une zone (avec marge), corrigé de la latitude pour que les pays gardent leur forme
  function frameBox(b, pad = 0.35, minDeg = 3) {
    let [x0, y0, x1, y1] = b; const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    let w = Math.max(minDeg, (x1 - x0) * (1 + pad * 2)), h = Math.max(minDeg * 0.56, (y1 - y0) * (1 + pad * 2));
    const cos = Math.max(0.25, Math.cos((cy * Math.PI) / 180));
    if ((w * cos) / h < 16 / 9) w = (h * 16) / 9 / cos; else h = (w * cos * 9) / 16;
    w = Math.min(w, 340); h = Math.min(h, 170);
    return [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2];
  }
  function mapPlan(ov) {
    if (ov._plan) return ov._plan;
    const d = ov.data || {}, P = {};
    if (d.mode === "zoom" && d.vers) {
      P.end = frameBox([d.vers.lon - 1, d.vers.lat - 1, d.vers.lon + 1, d.vers.lat + 1], 1.2, 4);
      const wide = bboxOf(d.pays && d.pays.length ? d.pays : [], [d.de, d.vers]) || [d.vers.lon - 20, d.vers.lat - 15, d.vers.lon + 20, d.vers.lat + 15];
      P.start = frameBox([Math.min(wide[0], d.vers.lon - 18), Math.min(wide[1], d.vers.lat - 12), Math.max(wide[2], d.vers.lon + 18), Math.max(wide[3], d.vers.lat + 12)], 0.2);
    } else if (d.mode === "trajet" && d.vers) {
      P.start = P.end = frameBox(bboxOf(d.pays || [], [d.de, d.vers]) || [d.vers.lon - 10, d.vers.lat - 6, d.vers.lon + 10, d.vers.lat + 6], 0.3);
    } else {
      const b = bboxOf(d.pays || [], []) || [-20, -10, 50, 35];
      const f = frameBox(b, d.mode === "compare" ? 0.75 : 0.45);
      P.start = f; const cx = (f[0] + f[2]) / 2, cy = (f[1] + f[3]) / 2, s = 0.93;
      P.end = [cx - ((f[2] - f[0]) * s) / 2, cy - ((f[3] - f[1]) * s) / 2, cx + ((f[2] - f[0]) * s) / 2, cy + ((f[3] - f[1]) * s) / 2];
    }
    ov._plan = P; return P;
  }
  const boxKey = (b) => b.map((x) => x.toFixed(2)).join(",");
  async function loadMaps(ovs, hdrs) {
    const maps = (ovs || []).filter((o) => o.kind === "g_carte");
    if (!maps.length) return;
    if (!GFX.world) { try { GFX.world = await (await fetch("/static/world.json")).json(); } catch (e) { GFX.world = []; } }
    const want = new Set();
    for (const o of maps) { o._plan = null; const P = mapPlan(o); want.add(boxKey(P.start)); want.add(boxKey(P.end)); }
    await Promise.all([...want].filter((k) => !GFX.maps[k]).map(async (k) => {
      try {
        const r = await fetch(`/api/map.jpg?b=${k}&w=2048`, { headers: hdrs || {} });
        if (r.ok) GFX.maps[k] = await createImageBitmap(await r.blob());
      } catch (e) {}
    }));
  }
  function proj(b, W, H) { return (lon, lat) => [((lon - b[0]) / (b[2] - b[0])) * W, ((b[3] - lat) / (b[3] - b[1])) * H]; }
  function drawMapImg(ctx, img, ib, view, W, H, alpha) {
    if (!img) return;
    // partie de l'image (zone ib) qui correspond à la vue
    const sx = ((view[0] - ib[0]) / (ib[2] - ib[0])) * img.width, sw = ((view[2] - view[0]) / (ib[2] - ib[0])) * img.width;
    const sy = ((ib[3] - view[3]) / (ib[3] - ib[1])) * img.height, sh = ((view[3] - view[1]) / (ib[3] - ib[1])) * img.height;
    ctx.globalAlpha = alpha; ctx.drawImage(img, sx, sy, sw, sh, 0, 0, W, H); ctx.globalAlpha = 1;
  }
  function pathCtry(ctx, c, pj, dx = 0, dy = 0, sx = 1) {
    ctx.beginPath();
    for (const poly of ringsOf(c)) for (const ring of poly) ring.forEach(([lon, lat], i) => { const [x, y] = pj(c._cx + (lon - c._cx) * sx + dx, lat + dy); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
  }
  function centerOf(c) { if (c._cx === undefined) { const b = bboxOf([c.a3]); c._cx = c.lx || (b[0] + b[2]) / 2; c._cy = c.ly || (b[1] + b[3]) / 2; } return [c._cx, c._cy]; }
  function pill(ctx, txt, x, y, k, a, acc) {
    ctx.save(); ctx.globalAlpha = a; ctx.font = `800 ${27 * k}px Manrope, Montserrat, sans-serif`; ctx.letterSpacing = `${3.5 * k}px`;
    const w = ctx.measureText(txt).width + 56 * k, h = 54 * k;
    ctx.fillStyle = "rgba(10,10,14,0.72)"; ctx.beginPath(); ctx.roundRect(x - w / 2, y - h / 2, w, h, h / 2); ctx.fill();
    ctx.strokeStyle = "rgba(255,255,255,0.16)"; ctx.lineWidth = 1.2 * k; ctx.stroke();
    ctx.fillStyle = acc; ctx.beginPath(); ctx.arc(x - w / 2 + 20 * k, y, 4.5 * k, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = "#fff"; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText(txt, x + 8 * k, y + 1 * k);
    ctx.restore();
  }
  function drawCarte(ctx, ov, lt, W, H) {
    const d = ov.data || {}, k = Math.min(W, H) / 1080, D = ov.dur, acc = GFX.acc;
    const a = Math.min(ez(lt / 0.5), ez((D - lt) / 0.5));
    const P = mapPlan(ov), e = ez(Math.min(1, lt / (D * 0.85)));
    const lerp = (u, v, t) => u + (v - u) * t;
    // caméra : zoom (échelle logarithmique) ou léger rapprochement
    const zt = d.mode === "zoom" ? ez(Math.min(1, Math.max(0, (lt - 0.6) / (D * 0.7)))) : e;
    const w0 = P.start[2] - P.start[0], w1 = P.end[2] - P.end[0], wv = Math.exp(lerp(Math.log(w0), Math.log(w1), zt));
    const cx = lerp((P.start[0] + P.start[2]) / 2, (P.end[0] + P.end[2]) / 2, zt), cy = lerp((P.start[1] + P.start[3]) / 2, (P.end[1] + P.end[3]) / 2, zt);
    const hv = wv * ((P.start[3] - P.start[1]) / w0) * (1 - zt) + wv * ((P.end[3] - P.end[1]) / w1) * zt;
    const view = [cx - wv / 2, cy - hv / 2, cx + wv / 2, cy + hv / 2], pj = proj(view, W, H);
    ctx.save(); ctx.globalAlpha = a; ctx.fillStyle = "#0a1220"; ctx.fillRect(0, 0, W, H); ctx.restore();
    ctx.save(); ctx.globalAlpha = a;
    const i0 = GFX.maps[boxKey(P.start)], i1 = GFX.maps[boxKey(P.end)];
    drawMapImg(ctx, i0, P.start, view, W, H, 1);
    if (i1 && i1 !== i0) drawMapImg(ctx, i1, P.end, view, W, H, d.mode === "zoom" ? ez((zt - 0.45) / 0.35) : 0);
    // voile et vignette : la carte reste lisible, les couleurs vives ressortent
    ctx.fillStyle = "rgba(6,10,18,0.22)"; ctx.fillRect(0, 0, W, H);
    const vg = ctx.createRadialGradient(W / 2, H / 2, H * 0.35, W / 2, H / 2, W * 0.75); vg.addColorStop(0, "rgba(0,0,0,0)"); vg.addColorStop(1, "rgba(0,0,0,0.55)"); ctx.fillStyle = vg; ctx.fillRect(0, 0, W, H);
    // frontières discrètes
    ctx.strokeStyle = "rgba(255,255,255,0.18)"; ctx.lineWidth = 1 * k;
    for (const c of GFX.world || []) { const b = c._b || (c._b = bboxOf([c.a3])); if (!b || b[2] < view[0] || b[0] > view[2] || b[3] < view[1] || b[1] > view[3]) continue; centerOf(c); pathCtry(ctx, c, pj); ctx.stroke(); }
    // pays mis en valeur
    const show = ez((lt - 0.4) / 0.9);
    for (const a3 of d.pays || []) {
      const c = ctryOf(a3); if (!c) continue; centerOf(c);
      pathCtry(ctx, c, pj); ctx.fillStyle = d.mode === "compare" ? `rgba(226,84,70,${0.55 * show})` : `${acc}${Math.round(0x55 * show).toString(16).padStart(2, "0")}`; ctx.fill();
      ctx.shadowColor = acc; ctx.shadowBlur = 14 * k * show; ctx.strokeStyle = d.mode === "compare" ? "#ff8a7a" : acc; ctx.lineWidth = 2.4 * k; ctx.globalAlpha = a * show; ctx.stroke(); ctx.shadowBlur = 0; ctx.globalAlpha = a;
    }
    // comparaison : la forme d'un pays connu posée sur le territoire, à la même échelle
    if (d.mode === "compare" && d.comme && (d.pays || [])[0]) {
      const T = ctryOf(d.pays[0]), C = ctryOf(d.comme);
      if (T && C) {
        const [tx, ty] = centerOf(T), [ccx, ccy] = centerOf(C), sx = Math.cos((ccy * Math.PI) / 180) / Math.cos((ty * Math.PI) / 180);
        const ca = ez((lt - 1.4) / 0.8), drift = (1 - ez((lt - 1.4) / 1.2)) * 6;
        pathCtry(ctx, C, pj, tx - ccx + drift, ty - ccy, sx); ctx.globalAlpha = a * ca; ctx.fillStyle = "rgba(255,255,255,0.28)"; ctx.fill(); ctx.strokeStyle = "#fff"; ctx.lineWidth = 2 * k; ctx.stroke();
        const [lx, ly] = pj(tx + drift, ty); ctx.font = `800 ${26 * k}px Manrope, sans-serif`; ctx.fillStyle = "#fff"; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText((C.fr || C.en || "").toUpperCase(), lx, ly);
        ctx.globalAlpha = a;
      }
    }
    // trajet qui se dessine, point qui avance
    if ((d.mode === "trajet" || d.mode === "zoom") && d.de && d.vers) {
      const [x0, y0] = pj(d.de.lon, d.de.lat), [x1, y1] = pj(d.vers.lon, d.vers.lat);
      const mx = (x0 + x1) / 2, my = (y0 + y1) / 2 - Math.hypot(x1 - x0, y1 - y0) * 0.22;
      const tp = d.mode === "trajet" ? ez((lt - 0.8) / (D * 0.6)) : ez((lt - 0.2) / 1.2);
      ctx.setLineDash([12 * k, 9 * k]); ctx.lineWidth = 3.2 * k; ctx.strokeStyle = acc; ctx.beginPath();
      const N = 60; for (let i = 0; i <= N * tp; i++) { const u = i / N, x = (1 - u) * (1 - u) * x0 + 2 * (1 - u) * u * mx + u * u * x1, y = (1 - u) * (1 - u) * y0 + 2 * (1 - u) * u * my + u * u * y1; i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
      ctx.stroke(); ctx.setLineDash([]);
      const u = tp, px = (1 - u) * (1 - u) * x0 + 2 * (1 - u) * u * mx + u * u * x1, py = (1 - u) * (1 - u) * y0 + 2 * (1 - u) * u * my + u * u * y1;
      ctx.fillStyle = "#fff"; ctx.beginPath(); ctx.arc(px, py, 7 * k, 0, Math.PI * 2); ctx.fill();
      for (const [p, x, y, on] of [[d.de, x0, y0, 1], [d.vers, x1, y1, tp > 0.97 ? 1 : 0.4]]) {
        ctx.globalAlpha = a * on; ctx.fillStyle = acc; ctx.beginPath(); ctx.arc(x, y, 8 * k, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = "#fff"; ctx.lineWidth = 2 * k; ctx.stroke();
        if (p.nom) { ctx.font = `800 ${24 * k}px Manrope, sans-serif`; ctx.textAlign = "left"; ctx.textBaseline = "middle"; ctx.lineWidth = 5 * k; ctx.strokeStyle = "rgba(0,0,0,0.75)"; ctx.strokeText(p.nom.toUpperCase(), x + 16 * k, y); ctx.fillStyle = "#fff"; ctx.fillText(p.nom.toUpperCase(), x + 16 * k, y); }
      }
      ctx.globalAlpha = a;
    }
    // zoom sans point de départ : le lieu d'arrivée est marqué quand on s'en approche
    if (d.mode === "zoom" && d.vers && !d.de) {
      const [x1, y1] = pj(d.vers.lon, d.vers.lat), on = ez((zt - 0.6) / 0.3), pr = 8 * k + 10 * k * (0.5 + 0.5 * Math.sin(lt * 5));
      ctx.globalAlpha = a * on; ctx.strokeStyle = acc; ctx.lineWidth = 2.5 * k; ctx.beginPath(); ctx.arc(x1, y1, pr + 8 * k, 0, Math.PI * 2); ctx.stroke();
      ctx.fillStyle = acc; ctx.beginPath(); ctx.arc(x1, y1, 8 * k, 0, Math.PI * 2); ctx.fill();
      if (d.vers.nom) { ctx.font = `800 ${34 * k}px Manrope, sans-serif`; ctx.textAlign = "left"; ctx.textBaseline = "middle"; ctx.lineWidth = 6 * k; ctx.strokeStyle = "rgba(0,0,0,0.75)"; ctx.strokeText(d.vers.nom.toUpperCase(), x1 + 30 * k, y1); ctx.fillStyle = "#fff"; ctx.fillText(d.vers.nom.toUpperCase(), x1 + 30 * k, y1); }
      ctx.globalAlpha = a;
    }
    // grande étiquette et petite étiquette en haut
    const la = ez((lt - 0.9) / 0.6);
    if (ov.title || d.texte) {
      const txt = d.mode === "compare" && d.texte ? d.texte : ov.title;
      let [lx, ly] = [W / 2, H * 0.5];
      if (d.mode !== "trajet" && (d.pays || []).length) { const b = bboxOf(d.pays); if (b) [lx, ly] = pj((b[0] + b[2]) / 2, (b[1] + b[3]) / 2); lx = Math.min(W * 0.8, Math.max(W * 0.2, lx)); ly = Math.min(H * 0.8, Math.max(H * 0.25, ly)); }
      if (d.mode === "compare") ly = H * 0.16;
      ctx.globalAlpha = a * la; ctx.font = `800 ${(d.mode === "compare" ? 64 : 44) * k}px Manrope, Montserrat, sans-serif`; ctx.letterSpacing = `${4 * k}px`;
      ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.shadowColor = "rgba(0,0,0,0.8)"; ctx.shadowBlur = 18 * k; ctx.fillStyle = "#fff"; ctx.fillText(txt, lx, ly + (1 - la) * 14 * k); ctx.shadowBlur = 0; ctx.letterSpacing = "0px";
    }
    ctx.restore();
    if (d.haut) pill(ctx, d.haut, W / 2, 64 * k, k, a * ez((lt - 0.3) / 0.5), acc);
    return true;
  }
  function darkBg(ctx, W, H, a) {
    ctx.save(); ctx.globalAlpha = a; ctx.fillStyle = "#07080c"; ctx.fillRect(0, 0, W, H);
    const g = ctx.createRadialGradient(W / 2, H * 0.45, 0, W / 2, H * 0.45, W * 0.6); g.addColorStop(0, "rgba(233,196,106,0.10)"); g.addColorStop(1, "rgba(0,0,0,0)"); ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    ctx.restore();
  }
  function iconImg(ch, px, tint) {
    const key = ch + px + tint;
    if (GFX.icons[key]) return GFX.icons[key];
    const c = new OffscreenCanvas(Math.ceil(px * 1.3), Math.ceil(px * 1.3)), x = c.getContext("2d");
    x.font = `${px}px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif`; x.textAlign = "center"; x.textBaseline = "middle"; x.fillText(ch, c.width / 2, c.height / 2 + px * 0.05);
    x.globalCompositeOperation = "source-in"; x.fillStyle = tint; x.fillRect(0, 0, c.width, c.height);
    return (GFX.icons[key] = c);
  }
  function drawChiffre(ctx, ov, lt, W, H) {
    const d = ov.data || {}, k = Math.min(W, H) / 1080, D = ov.dur, a = Math.min(ez(lt / 0.35), ez((D - lt) / 0.4));
    darkBg(ctx, W, H, a);
    const v = String(d.v || "0"), p = ez(Math.min(1, (lt - 0.3) / 1.8));
    const shown = v.length > 15 ? v : String(Math.round(Number(v) * p)).padStart(1, "0");
    const txt = fmtBig(p >= 1 ? v : shown) + (d.u ? " " + d.u : "");
    ctx.save(); ctx.globalAlpha = a; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    if (ov.title) { ctx.font = `700 ${30 * k}px Manrope, sans-serif`; ctx.letterSpacing = `${6 * k}px`; ctx.fillStyle = "#fff"; ctx.fillText(ov.title, W / 2, H * 0.36); }
    ctx.letterSpacing = `${6 * k}px`; let fs = 150; ctx.font = `800 ${fs * k}px "Barlow Condensed", Manrope, sans-serif`;
    while (ctx.measureText(txt).width > W * 0.86 && fs > 60) { fs -= 6; ctx.font = `800 ${fs * k}px "Barlow Condensed", Manrope, sans-serif`; }
    ctx.shadowColor = GFX.acc; ctx.shadowBlur = 24 * k; ctx.fillStyle = GFX.acc; ctx.fillText(txt, W / 2, H * 0.52); ctx.restore();
    return true;
  }
  function drawIcones(ctx, ov, lt, W, H) {
    const d = ov.data || {}, k = Math.min(W, H) / 1080, D = ov.dur, a = Math.min(ez(lt / 0.35), ez((D - lt) / 0.4));
    darkBg(ctx, W, H, a);
    const n = Math.max(1, Math.min(100, d.n || 10)), cols = n > 50 ? 10 : n > 20 ? 8 : Math.min(n, 6), rows = Math.ceil(n / cols);
    const cell = Math.min((W * 0.5) / cols, (H * 0.7) / rows), px = cell * 0.7, x0 = W * 0.44, y0 = H / 2 - (rows * cell) / 2;
    const on = iconImg(d.ic || "⭐", Math.round(px), GFX.acc), off = iconImg(d.ic || "⭐", Math.round(px), "rgba(255,255,255,0.16)");
    const fill = ez(Math.min(1, (lt - 0.4) / Math.min(2.6, D * 0.6))) * n;
    ctx.save(); ctx.globalAlpha = a;
    for (let i = 0; i < n; i++) { const x = x0 + (i % cols) * cell, y = y0 + Math.floor(i / cols) * cell, img = i < fill ? on : off; ctx.drawImage(img, x, y, cell * 0.95, cell * 0.95); }
    ctx.textAlign = "right"; ctx.textBaseline = "middle"; ctx.font = `800 ${150 * k}px "Barlow Condensed", Manrope, sans-serif`; ctx.fillStyle = "#fff";
    ctx.fillText(String(Math.round(Math.min(n, fill))), W * 0.38, H * 0.46);
    if (ov.title) { ctx.font = `800 ${28 * k}px Manrope, sans-serif`; ctx.letterSpacing = `${3 * k}px`; ctx.fillStyle = GFX.acc; const words = ov.title.split(" "), mid = Math.ceil(words.length / 2);
      ctx.fillText(words.slice(0, mid).join(" "), W * 0.38, H * 0.58); ctx.fillText(words.slice(mid).join(" "), W * 0.38, H * 0.63); }
    ctx.restore(); return true;
  }
  function drawEgal(ctx, ov, lt, W, H) {
    const d = ov.data || {}, k = Math.min(W, H) / 1080, D = ov.dur, a = Math.min(ez(lt / 0.35), ez((D - lt) / 0.4));
    darkBg(ctx, W, H, a);
    ctx.save(); ctx.globalAlpha = a; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    const side = (o, x, delay) => {
      const s = ez((lt - delay) / 0.5); if (s <= 0) return;
      ctx.globalAlpha = a * s; const img = iconImg(o.ic || "⭐", 120, GFX.acc); ctx.drawImage(img, x - 78 * k, H * 0.4 - 78 * k, 156 * k, 156 * k);
      ctx.font = `800 ${120 * k}px "Barlow Condensed", Manrope, sans-serif`; ctx.fillStyle = "#fff";
      const v = o.n >= 10 ? Math.round(o.n * ez((lt - delay) / 1.2)) : o.n; ctx.fillText(fmtBig(v), x, H * 0.6);
      ctx.font = `700 ${24 * k}px Manrope, sans-serif`; ctx.letterSpacing = `${3 * k}px`; ctx.fillStyle = GFX.acc; ctx.fillText(o.t || "", x, H * 0.7); ctx.letterSpacing = "0px";
    };
    side(d.a || {}, W * 0.3, 0.3);
    const e = ez((lt - 0.9) / 0.4); ctx.globalAlpha = a * e; ctx.font = `800 ${110 * k}px Manrope, sans-serif`; ctx.fillStyle = "rgba(255,255,255,0.8)"; ctx.fillText("=", W / 2, H * 0.52);
    side(d.b || {}, W * 0.7, 1.2);
    ctx.restore(); return true;
  }
  function drawCourbe(ctx, ov, lt, W, H) {
    const d = ov.data || {}, k = Math.min(W, H) / 1080, D = ov.dur, a = Math.min(ez(lt / 0.35), ez((D - lt) / 0.4)), pts = d.pts || [];
    darkBg(ctx, W, H, a); if (pts.length < 2) return true;
    const vals = pts.map((p) => +p[1]), mn = Math.min(...vals), mx = Math.max(...vals), pad = (mx - mn || 1) * 0.35;
    const X0 = W * 0.16, X1 = W * 0.84, Y0 = H * 0.3, Y1 = H * 0.76;
    const px = (i) => X0 + ((X1 - X0) * i) / (pts.length - 1), py = (v) => Y1 - ((v - (mn - pad)) / (mx - mn + 2 * pad)) * (Y1 - Y0);
    ctx.save(); ctx.globalAlpha = a;
    if (ov.title) { ctx.font = `italic 600 ${40 * k}px "Playfair Display", Georgia, serif`; ctx.textAlign = "center"; ctx.fillStyle = "#fff"; ctx.fillText(ov.title, W / 2, H * 0.2); }
    ctx.strokeStyle = "rgba(255,255,255,0.18)"; ctx.lineWidth = 1.5 * k; ctx.beginPath(); ctx.moveTo(X0, Y1); ctx.lineTo(X1, Y1); ctx.stroke();
    const p = ez(Math.min(1, (lt - 0.4) / (D * 0.55))), last = p * (pts.length - 1);
    ctx.strokeStyle = GFX.acc; ctx.lineWidth = 4 * k; ctx.shadowColor = GFX.acc; ctx.shadowBlur = 10 * k; ctx.beginPath();
    for (let i = 0; i <= Math.floor(last); i++) { i ? ctx.lineTo(px(i), py(vals[i])) : ctx.moveTo(px(i), py(vals[i])); }
    const fi = Math.floor(last), fr = last - fi; if (fi < pts.length - 1) ctx.lineTo(px(fi) + (px(fi + 1) - px(fi)) * fr, py(vals[fi]) + (py(vals[fi + 1]) - py(vals[fi])) * fr);
    ctx.stroke(); ctx.shadowBlur = 0;
    ctx.textAlign = "center"; ctx.font = `700 ${22 * k}px Manrope, sans-serif`;
    pts.forEach((pt, i) => { if (i > last + 0.01) return; ctx.fillStyle = "rgba(255,255,255,0.75)"; ctx.fillText(pt[0], px(i), Y1 + 34 * k);
      ctx.fillStyle = GFX.acc; ctx.beginPath(); ctx.arc(px(i), py(vals[i]), 7 * k, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = "#fff"; ctx.font = `800 ${28 * k}px Manrope, sans-serif`; ctx.fillText(fmtBig(pt[1]), px(i), py(vals[i]) - 26 * k); ctx.font = `700 ${22 * k}px Manrope, sans-serif`; });
    ctx.restore(); return true;
  }
  function drawGfx(ctx, ov, lt, W, H) {
    if (ov.kind === "g_date") { const k = Math.min(W, H) / 1080, a = Math.min(ez(lt / 0.4), ez((ov.dur - lt) / 0.4)); pill(ctx, ov.title, W / 2, 64 * k + (1 - ez(lt / 0.5)) * -20 * k, k, a, GFX.acc); return true; }
    if (ov.kind === "g_carte") return drawCarte(ctx, ov, lt, W, H);
    if (ov.kind === "g_chiffre") return drawChiffre(ctx, ov, lt, W, H);
    if (ov.kind === "g_icones") return drawIcones(ctx, ov, lt, W, H);
    if (ov.kind === "g_egal") return drawEgal(ctx, ov, lt, W, H);
    if (ov.kind === "g_courbe") return drawCourbe(ctx, ov, lt, W, H);
    return false;
  }

  function drawOverlay(ctx, ov, t, W, H) {
    const lt = t - ov.t;
    if (lt < 0 || lt > ov.dur) return false;
    if (ov.kind && ov.kind.startsWith("g_")) return drawGfx(ctx, ov, lt, W, H);
    if (ANIMS.has(ov.kind)) return drawAnim(ctx, ov, lt, W, H);
    if (ov.kind === "intro") return drawIntro(ctx, ov, lt, W, H);
    if (ov.kind === "outro") return drawOutro(ctx, ov, lt, W, H);
    if (["mot", "joueur", "score", "minute", "stat", "montant", "date", "info", "chapitre"].includes(ov.kind)) return drawFoot(ctx, ov, lt, W, H);
    if (ov.kind === "quote" && THEMES[ov.theme]) return drawFootQuote(ctx, ov, lt, W, H);
    if (ov.kind === "projecteur") return drawSpot(ctx, ov, lt, W, H);
    if (ov.kind === "cle") return drawCle(ctx, ov, lt, W, H);
    if (ov.kind === "abo") return drawAbo(ctx, ov, lt, W, H);
    if (ov.kind === "pile") return drawPile(ctx, ov, lt, W, H);
    if (ov.kind === "contexte") return drawCtx(ctx, ov, lt, W, H);
    const k = Math.min(W, H) / 1080, a = Math.min(ez(lt / 0.8), ez((ov.dur - lt) / 0.8));
    const rise = (1 - ez(lt / 1.1)) * 26 * k;
    const GOLD = "rgba(236,204,134,1)";
    ctx.save();
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    if (ov.kind === "ref") {
      // carte sobre et centrée : la voix et les sous-titres restent libres en bas
      const g = ctx.createRadialGradient(W / 2, H * 0.42, 0, W / 2, H * 0.42, W * 0.42);
      g.addColorStop(0, `rgba(0,0,0,${0.38 * a})`); g.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
      ctx.globalAlpha = a;
      const cy = H * 0.42 + rise;
      ctx.font = `600 ${17 * k}px Montserrat, "Plus Jakarta Sans", sans-serif`;
      ctx.letterSpacing = `${8 * k}px`; ctx.fillStyle = GOLD;
      ctx.fillText((ov.label || "LA PAROLE DE DIEU").toUpperCase(), W / 2, cy - 82 * k);
      ctx.letterSpacing = `${(1 + 6 * (1 - ez(lt / 1.6))) * k}px`;
      ctx.font = `500 ${92 * k}px "Cormorant Garamond", Georgia, serif`;
      ctx.shadowColor = "rgba(0,0,0,0.6)"; ctx.shadowBlur = 30 * k; ctx.fillStyle = "#fff";
      ctx.fillText(ov.title, W / 2, cy);
      const tw = ctx.measureText(ov.title).width;
      ctx.shadowBlur = 0; ctx.fillStyle = GOLD;
      const lw = 90 * k * ez(lt / 1.3), gx = tw / 2 + 34 * k;
      ctx.fillRect(W / 2 - gx - lw, cy + 4 * k, lw, Math.max(1, 1.2 * k));
      ctx.fillRect(W / 2 + gx, cy + 4 * k, lw, Math.max(1, 1.2 * k));
      if (ov.sub) {
        ctx.letterSpacing = `${7 * k}px`; ctx.font = `500 ${22 * k}px Montserrat, "Plus Jakarta Sans", sans-serif`;
        ctx.fillStyle = "rgba(255,255,255,0.85)"; ctx.fillText(ov.sub.toUpperCase(), W / 2, cy + 72 * k);
      }
    } else {
      const g = ctx.createRadialGradient(W / 2, H * 0.46, 0, W / 2, H * 0.46, W * 0.5);
      g.addColorStop(0, `rgba(0,0,0,${0.45 * a})`); g.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
      ctx.globalAlpha = a;
      ctx.font = `italic 500 ${70 * k}px "Cormorant Garamond", Georgia, serif`;
      ctx.letterSpacing = `${0.5 * k}px`;
      const lines = wrap(ctx, "« " + ov.title + " »", W * 0.72), lh = 80 * k;
      const y0 = H * 0.46 - ((lines.length - 1) * lh) / 2 + rise;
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
      await Promise.all(['700 100px Unbounded', '700 40px Manrope', '800 40px Manrope', '800 100px "Barlow Condensed"', '600 40px "Inter Tight"', '500 100px "Cormorant Garamond"', '600 100px "Cormorant Garamond"', 'italic 500 100px "Cormorant Garamond"', "600 40px Montserrat", "800 40px Montserrat", "400 100px Anton", "italic 900 40px Montserrat", "italic 600 100px \"Playfair Display\"", "400 100px \"Special Elite\""].map((f) => document.fonts.load(f)));
    } catch (e) {}
  }

  /* ---------- utilitaires ---------- */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Téléchargement patient : si internet coupe, on attend et on réessaie (jusqu'à ~8 min) au lieu d'abandonner.
  async function fetchBuf(url, hdrs, tries = 3, onWait) {
    let last, netFails = 0, httpFails = 0;
    const t0 = Date.now();
    while (true) {
      // un plan qui ne finit pas de venir (serveur ou banque d'images trop lents) ne doit plus bloquer le montage :
      // au bout de 3 min on abandonne cette vidéo et on passe à une autre vidéo du même plan
      const ac = new AbortController(), to = setTimeout(() => ac.abort(), 180000);
      try {
        const r = await fetch(url, { headers: hdrs, cache: "no-store", signal: ac.signal });
        if (!r.ok) {
          let m = "HTTP " + r.status; try { m = (await r.json()).error || m; } catch (e) {}
          const err = new Error(m); err.http = r.status; throw err;
        }
        const b = await r.arrayBuffer(); clearTimeout(to); return b;
      } catch (e) {
        clearTimeout(to);
        if (e.name === "AbortError") { const err = new Error("ce plan met trop de temps à venir"); err.slow = true; throw err; }
        last = e;
        if (e.http) {
          if (/introuvable/i.test(e.message) || ++httpFails >= tries) throw e;
          if (e.http >= 500 && e.http !== 503 && e.http !== 502) throw e;
          await sleep(2000 * httpFails);
          continue;
        }
        // coupure réseau (« Failed to fetch ») : on patiente
        netFails++;
        if (Date.now() - t0 > 90 * 60000) { const err = new Error("Internet coupé plus d'une heure. Vérifie ta connexion puis relance le montage."); err.net = true; throw err; }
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
    const subs = o.words && o.words.length ? subPages(o.words) : null;
    if (ovs.length || subs) await loadFonts();
    const vert = o.fmt === "9:16", lo = res === "720" ? 720 : 1080, hi = res === "720" ? 1280 : 1920;
    const W = vert ? lo : hi, H = vert ? hi : lo;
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

    const encCfg = await pickEncoder(W, H, res === "720" ? 6_000_000 : 12_000_000);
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
    const T = Math.max(0, Math.min(1, +opt.fade || 0)); // durée du fondu enchaîné (court : 0,6 s par défaut)
    console.log("Lumina rendu", gpu ? "GPU" : "2D", W, H, "fondu", T, "textes", ovs.length);
    const comp = document.createElement("canvas"); comp.width = W; comp.height = H;
    const cctx = comp.getContext("2d", { alpha: false });
    let ovi = 0, frozen = null, frozenFor = null;

    // téléchargements en avance (3 plans)
    const cache = new Map();
    const AHEAD = 8;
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
      for (let k = n; k < Math.min(scenes.length, n + AHEAD); k++) if (scenes[k].clip && !(scenes[k].clip.src === "mine" && scenes[k].clip.kind !== "youtube" && o.sourceFor)) getBuf(k);
      const [fa, fb] = ranges[n];
      const D = (fb - fa) / FPS;
      const sc = scenes[n];
      const mine = sc.clip && sc.clip.src === "mine" && sc.clip.kind !== "youtube" && o.sourceFor; // YouTube : préchargé en avance comme les vidéos en ligne
      let clip = null, lastErr = null, still = null, stillRot = 0;
      if (!sc.clip) {
        // plan sans image : fond sombre (au lieu de bloquer tout le montage)
        const cv = new OffscreenCanvas(W, H), cx = cv.getContext("2d");
        const g = cx.createRadialGradient(W / 2, H / 2, 0, W / 2, H / 2, Math.max(W, H) * 0.7);
        g.addColorStop(0, "#1c2030"); g.addColorStop(1, "#07080c"); cx.fillStyle = g; cx.fillRect(0, 0, W, H);
        still = new VideoFrame(cv, { timestamp: 0 });
      }
      if (mine) {
        try {
          const r = await o.sourceFor(sc, D + T + 0.3, res);
          if (r && r.still) { still = r.still; stillRot = r.rot || 0; } else if (r && r.clip) clip = r.clip; else if (r && r.buf) { bytesIn += r.buf.byteLength; clip = await prepareClip(r.buf); }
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

      const stillFit = !!still && needsFit(still.displayWidth || still.width, still.displayHeight || still.height, stillRot);
      const logo = sc.clip && Array.isArray(sc.clip.logo) && sc.clip.logo.length ? sc.clip.logo : null;
      if (still && logo && !stillRot && !stillFit && sc.clip.kind !== "image") { const cv = unlogo(still, logo); const vf = new VideoFrame(cv, { timestamp: 0 }); try { still.close(); } catch (e) {} still = vf; }
      if (still) still = composeStill(still, W, H, stillRot);
      const fx = sc.fx || (still ? "zoom" : "");
      const track = still ? new StillTrack(still, n % 5, D + T, fx) : new Track(clip, n % 5, D + T, zoom, fx); track.W = W; track.H = H;
      const foc = sc.clip && Array.isArray(sc.clip.focus) ? sc.clip.focus : null;
      if (foc) track.focus = foc;
      if (logo && !still) track.logo = logo;
      if (sc.slow && !still) track.slow = sc.slow;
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
          let out = canvas, drawn = false;
          const ov = ovi < ovs.length && ovs[ovi].t <= tsec && tsec <= ovs[ovi].t + ovs[ovi].dur ? ovs[ovi] : null;
          if (ov && ov.freeze) {
            // arrêt sur image : on garde l'image du début de la carte et on situe le joueur à l'écran
            if (frozenFor !== ov) {
              frozenFor = ov; frozen = frozen || Object.assign(document.createElement("canvas"), { width: W, height: H });
              frozen.getContext("2d").drawImage(canvas, 0, 0);
              const fo = track.focus, sw = track.fit ? 0 : (track.clip ? track.clip.w : track.w), sh = track.fit ? 0 : (track.clip ? track.clip.h : track.h);
              ov._sf = fo && sw && sh && !stillFit ? [((fo[0] * sw - rA[0]) / rA[2]), ((fo[1] * sh - rA[1]) / rA[3])] : [0.5, 0.42];
            }
            cctx.drawImage(frozen, 0, 0); drawn = true; drawOverlay(cctx, ov, tsec, W, H); out = comp;
          } else if (ov) { cctx.drawImage(canvas, 0, 0); drawn = true; drawOverlay(cctx, ov, tsec, W, H); out = comp; }
          if (subs && !(ov && (ov.theme || KIN_K.has(ov.kind)) && HIDE_SUBS.has(ov.kind))) {
            if (!drawn) { cctx.drawImage(canvas, 0, 0); drawn = true; }
            if (drawSubs(cctx, subs, tsec, W, H, o.subTheme, !!(ov && TOP_SUBS.has(ov.kind)))) out = comp;
          }
          if (o.env) { if (!drawn) { cctx.drawImage(canvas, 0, 0); drawn = true; } drawWave(cctx, o.env, tsec, W, H); out = comp; }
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

  window.LuminaLocal = { supported, render, _prepareClip: prepareClip, loadPhotos, drawWave, loadAudio, fetchBuf, _makeGL: makeGL, _LOOKS: LOOKS, drawOverlay, drawSubs, subPages, SUB, loadMaps, gfxSet, GFX, HIDE_SUBS, TOP_SUBS, loadFonts, LocalMp4, decodeOne, needsFit, Composer, rotOf };
})();
