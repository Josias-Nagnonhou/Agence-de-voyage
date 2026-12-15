/* Lumina — « Mes ressources » : photos, vidéos et liens fournis par l'utilisateur.
   Les fichiers restent sur l'ordinateur ; seules de petites vignettes partent vers l'IA. */
(() => {
  const L = { items: [], files: new Map(), mp4: new Map(), seq: 0 };
  const IMG_RE = /\.(jpe?g|png|webp|gif|bmp|avif|heic)$/i, VID_RE = /\.(mp4|m4v|mov|webm|mkv|avi)$/i;
  const kindOf = (f) => (/^image\//.test(f.type) || IMG_RE.test(f.name) ? "image" : /^video\//.test(f.type) || VID_RE.test(f.name) ? "video" : null);
  const uid = () => Math.random().toString(36).slice(2, 10);
  const fmtT = (s) => { s = Math.round(s || 0); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60; return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(x).padStart(2, "0"); };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // le nom du fichier devient l'étiquette « Qui / quoi ? » (modifiable) : « JOÃO CANCELO.jpg » → « JOÃO CANCELO »
  const JUNK = new Set("img image images photo photos pic picture vid video videos mov clip capture screenshot screen ecran whatsapp telegram snapchat tiktok instagram insta fb facebook twitter download telechargement copie copy final edit pxl dsc dscn dcim mvimg vlc frame scaled hd fhd uhd 4k jpg jpeg png webp mp4 untitled sans titre new nouveau file fichier at".split(" "));
  const norm = (t) => t.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  function nameLabel(name) {
    let b = String(name || "").replace(/\.[^.]+$/, "").replace(/[_\-.]+/g, " ").replace(/\(\d+\)|\b\d+\b/g, " ");
    const toks = b.match(/[\p{L}]+(?:['’][\p{L}]+)*/gu) || [];
    const keep = toks.filter((t) => t.length > 1 && !JUNK.has(norm(t)));
    if (!keep.length || keep.length > 8 || !keep.some((t) => t.length >= 3)) return "";
    return keep.join(" ").slice(0, 120);
  }

  /* ---------- ajout ---------- */
  async function addFiles(list) {
    const added = [];
    for (const f of Array.from(list || [])) {
      const kind = kindOf(f);
      if (!kind) continue;
      if (L.items.some((x) => x.name === f.name && x.size === f.size)) continue;
      const it = { rid: uid(), kind, name: f.name, size: f.size, dur: 0, w: 0, h: 0, thumb: "", status: "ok", mode: kind, label: nameLabel(f.name) };
      L.files.set(it.rid, f);
      L.items.push(it);
      added.push(it);
    }
    for (const it of added) {
      try { await probe(it); } catch (e) { it.status = "err"; it.err = e.message; }
      emit();
    }
    emit();
    return added;
  }
  async function probe(it) {
    const f = L.files.get(it.rid);
    if (it.kind === "image") {
      const bmp = await createImageBitmap(f);
      it.w = bmp.width; it.h = bmp.height; it.thumb = await toThumbURL(bmp); bmp.close();
      return;
    }
    // vidéo : lecture directe si MP4/MOV, sinon lecture plus lente image par image
    try {
      const m = await LuminaLocal.LocalMp4.open(f);
      L.mp4.set(it.rid, m);
      it.dur = m.duration; it.mode = "video";
      const R = (m.rot || 0) % 180 !== 0; it.w = R ? m.h : m.w; it.h = R ? m.w : m.h;
      const fr = await m.keyframe(m.sync[Math.min(m.sync.length - 1, Math.floor(m.sync.length / 3))]);
      it.thumb = thumbCanvas(fr, m.rot || 0).toDataURL("image/jpeg", 0.7); fr.close();
    } catch (e) {
      const v = await videoEl(f);
      it.dur = v.duration; it.w = v.videoWidth; it.h = v.videoHeight; it.mode = "videoel";
      it.note = "Format lu image par image : utilisée en arrêts sur image. Convertis-la en MP4 pour garder le mouvement.";
      await seek(v, Math.min(v.duration / 3, 30));
      it.thumb = await toThumbURL(v);
      v.src = "";
    }
  }
  function videoEl(f) {
    return new Promise((res, rej) => {
      const v = document.createElement("video"); v.muted = true; v.preload = "auto"; v.src = URL.createObjectURL(f);
      v.onloadedmetadata = () => res(v); v.onerror = () => rej(new Error("vidéo illisible par Chrome"));
    });
  }
  function seek(v, t) { return new Promise((res) => { const done = () => { v.removeEventListener("seeked", done); res(); }; v.addEventListener("seeked", done); v.currentTime = Math.max(0, Math.min(t, (v.duration || 1) - 0.05)); setTimeout(done, 4000); }); }
  async function toThumbURL(src, w = 320, h = 180) {
    const c = document.createElement("canvas"); c.width = w; c.height = h;
    drawCover(c.getContext("2d"), src, w, h);
    return c.toDataURL("image/jpeg", 0.7);
  }
  function drawCover(ctx, src, W, H, x = 0, y = 0) {
    const sw = src.displayWidth || src.videoWidth || src.width, sh = src.displayHeight || src.videoHeight || src.height;
    const sc = Math.max(W / sw, H / sh), cw = W / sc, ch = H / sc;
    ctx.drawImage(src, (sw - cw) / 2, (sh - ch) / 2, cw, ch, x, y, W, H);
  }

  function ytId(url) { const m = String(url).match(/(?:youtu\.be\/|[?&]v=|\/shorts\/|\/embed\/|\/live\/)([\w-]{11})/); return m ? m[1] : ""; }
  async function addLink(url) {
    if (L.items.some((x) => x.url === url)) return null;
    const id = ytId(url);
    const it = { rid: uid(), kind: "youtube", name: url, url, size: 0, dur: 0, w: 1920, h: 1080, thumb: id ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : "", status: "wait", mode: "youtube" };
    L.items.push(it); emit();
    // titre et durée affichés tout de suite (sans attendre la préparation)
    if (id) { try { const r = await fetch(`/api/yt-oembed?url=${encodeURIComponent(url)}`); if (r.ok) { const d = await r.json(); if (d.title) { it.title = d.title; it.author = d.author || ""; emit(); } } } catch (e) {} }
    return it;
  }
  /* ---------- sauvegarde dans le navigateur (photos, vidéos et liens retrouvés au prochain passage) ---------- */
  function snapshot() {
    return { items: L.items.filter((x) => x.status !== "err").map((x) => { const o = Object.assign({}, x); delete o.meta; delete o.lid; if (o.kind === "youtube") o.status = "wait"; return o; }),
      files: [...L.files.entries()].filter(([rid]) => L.items.some((x) => x.rid === rid)) };
  }
  function restore(snap, replace) {
    if (!snap || !snap.items) return 0;
    if (replace) { L.items = []; L.files.clear(); L.mp4.clear(); }
    let n = 0;
    for (const it of snap.items) {
      if (L.items.some((x) => x.rid === it.rid || (it.url && x.url === it.url) || (!it.url && x.name === it.name && x.size === it.size))) continue;
      L.items.push(Object.assign({}, it)); n++;
    }
    for (const [rid, f] of snap.files || []) if (f && !L.files.has(rid)) L.files.set(rid, f);
    emit(); return n;
  }

  function setLabel(rid, v) { const it = L.items.find((x) => x.rid === rid); if (it) it.label = v; }
  function remove(rid) { L.items = L.items.filter((x) => x.rid !== rid); L.files.delete(rid); L.mp4.delete(rid); emit(); }

  /* ---------- liste à l'écran ---------- */
  let listeners = [];
  const emit = () => listeners.forEach((f) => f(L.items));
  function onChange(f) { listeners.push(f); }

  /* ---------- extraction des vignettes pour l'IA ---------- */
  function sig(src) {
    const c = sig.c || (sig.c = Object.assign(document.createElement("canvas"), { width: 16, height: 9 }));
    const x = c.getContext("2d", { willReadFrequently: true });
    drawCover(x, src, 16, 9);
    const d = x.getImageData(0, 0, 16, 9).data, out = new Float32Array(16 * 9);
    for (let i = 0; i < out.length; i++) out[i] = (d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11) / 255;
    return out;
  }
  const dist = (a, b) => { if (!a || !b) return 1; let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };

  // Renvoie [{rid, t, shot, canvas(320x180)}]
  async function extract(onProg, linkMetas, pid) {
    const out = [];
    const N = L.items.length;
    for (let k = 0; k < N; k++) {
      const it = L.items[k];
      if (it.status === "err") continue;
      onProg(k / N, `Lecture de « ${it.name.slice(0, 40)} »…`);
      const shotBase = k * 100000;
      if (it.kind === "image") {
        const bmp = await createImageBitmap(L.files.get(it.rid));
        out.push({ rid: it.rid, t: 0, shot: shotBase, canvas: thumbCanvas(bmp) }); bmp.close();
        continue;
      }
      const frames = [];
      if (it.mode === "video") {
        const m = L.mp4.get(it.rid) || (await LuminaLocal.LocalMp4.open(L.files.get(it.rid)));
        L.mp4.set(it.rid, m);
        const step = Math.max(1.2, Math.min(6, m.duration / 300));
        let lastT = -1e9;
        const pick = m.sync.filter((i) => { const t = m.samples[i].c / m.ts; if (t - lastT >= step) { lastT = t; return true; } return false; });
        for (let j = 0; j < pick.length; j++) {
          try { const fr = await m.keyframe(pick[j]); const cv = thumbCanvas(fr, m.rot || 0); frames.push({ t: m.samples[pick[j]].c / m.ts, canvas: cv, s: sig(cv) }); fr.close(); } catch (e) {}
          if (j % 10 === 0) onProg((k + j / pick.length) / N, `« ${it.name.slice(0, 36)} » : ${j + 1}/${pick.length} images`);
        }
      } else if (it.mode === "videoel") {
        const v = await videoEl(L.files.get(it.rid));
        const step = Math.max(2, Math.min(8, v.duration / 200));
        for (let t = 0.5, j = 0; t < v.duration; t += step, j++) {
          await seek(v, t); frames.push({ t, canvas: thumbCanvas(v), s: sig(v) });
          if (j % 10 === 0) onProg((k + t / v.duration) / N, `« ${it.name.slice(0, 36)} » : ${fmtT(t)} / ${fmtT(v.duration)}`);
        }
        v.src = "";
      } else if (it.mode === "youtube" && it.meta) {
        const mt = it.meta;
        let idx = 0;
        for (const sp of mt.sprites) {
          const img = await loadImg(`/api/project/${pid}/link/${mt.lid}/sprite/${sp.n}.jpg`);
          const tw = img.width / mt.cols, th = img.height / mt.rows;
          for (let r = 0; r < mt.rows; r++) for (let c = 0; c < mt.cols; c++) {
            const t = (sp.n * mt.cols * mt.rows + r * mt.cols + c) * mt.every;
            if (mt.duration && t > mt.duration) continue;
            const cv = document.createElement("canvas"); cv.width = 320; cv.height = 180;
            cv.getContext("2d").drawImage(img, c * tw, r * th, tw, th, 0, 0, 320, 180);
            frames.push({ t, canvas: cv, s: sig(cv) });
            idx++;
          }
          onProg((k + sp.n / mt.sprites.length) / N, `« ${(mt.title || "").slice(0, 36)} » : planche ${sp.n + 1}/${mt.sprites.length}`);
        }
      }
      // découpage en plans (changement d'image) et suppression des noirs
      let shot = shotBase, prevS = null;
      for (const f of frames) {
        if (dist(prevS, f.s) > 0.12) shot++;
        prevS = f.s;
        const mean = f.s.reduce((a, b) => a + b, 0) / f.s.length;
        if (mean < 0.04 || mean > 0.97) continue; // écran noir ou blanc
        out.push({ rid: it.rid, t: f.t, shot, canvas: f.canvas });
      }
    }
    return out;
  }
  function thumbCanvas(src, rot = 0) {
    const c = document.createElement("canvas"); c.width = 320; c.height = 180; const x = c.getContext("2d");
    if (!rot) { drawCover(x, src, 320, 180); return c; }
    const sw = src.displayWidth || src.width, sh = src.displayHeight || src.height, R = rot % 180 !== 0, iw = R ? sh : sw, ih = R ? sw : sh;
    const sc = Math.max(320 / iw, 180 / ih); x.translate(160, 90); x.rotate((rot * Math.PI) / 180); x.drawImage(src, (-sw * sc) / 2, (-sh * sc) / 2, sw * sc, sh * sc);
    return c;
  }
  function loadImg(url) { return new Promise((res, rej) => { const i = new Image(); i.crossOrigin = "anonymous"; i.onload = () => res(i); i.onerror = () => rej(new Error("vignette introuvable")); i.src = url; }); }

  // Choix des images à montrer à l'IA : une par plan, réparties, au maximum `cap`
  function select(frames, cap = 360) {
    const byShot = new Map();
    for (const f of frames) { if (!byShot.has(f.shot)) byShot.set(f.shot, []); byShot.get(f.shot).push(f); }
    let reps = [];
    for (const list of byShot.values()) {
      reps.push(list[Math.floor(list.length / 2)]);
      if (list.length >= 6) reps.push(list[Math.floor(list.length * 0.85)]); // plans longs : une 2e image
    }
    if (reps.length > cap) { const step = reps.length / cap; reps = Array.from({ length: cap }, (_, i) => reps[Math.floor(i * step)]); }
    return reps;
  }

  // Planche 3x3 numérotée pour l'IA
  function sheet(cells) {
    const W = 384, H = 216, c = document.createElement("canvas"); c.width = W * 3; c.height = H * 3;
    const x = c.getContext("2d"); x.fillStyle = "#000"; x.fillRect(0, 0, c.width, c.height);
    cells.forEach((f, i) => {
      const cx = (i % 3) * W, cy = Math.floor(i / 3) * H;
      x.drawImage(f.canvas, cx, cy, W, H);
      x.fillStyle = "#fff"; x.fillRect(cx + 6, cy + 6, 58, 34);
      x.fillStyle = "#000"; x.font = "bold 26px Arial"; x.textBaseline = "middle"; x.fillText(String(f.n), cx + 12, cy + 24);
      x.strokeStyle = "#000"; x.lineWidth = 3; x.strokeRect(cx, cy, W, H);
    });
    return c;
  }
  const blobOf = (c, q = 0.78) => new Promise((r) => c.toBlob(r, "image/jpeg", q));

  async function upload(pid, chosen, headers, onProg) {
    const res = L.items.filter((x) => x.status !== "err").map((x) => ({ rid: x.rid, kind: x.mode === "videoel" ? "videoel" : x.kind === "youtube" ? "youtube" : x.kind, name: x.name, dur: x.dur, w: x.w, h: x.h, size: x.size, lid: x.lid || null, label: (x.label || "").trim().slice(0, 120) }));
    chosen.forEach((f, i) => (f.n = i + 1));
    const groups = [];
    for (let i = 0; i < chosen.length; i += 9) groups.push(chosen.slice(i, i + 9));
    for (let g = 0; g < groups.length; g++) {
      const fd = new FormData();
      const sh = await blobOf(sheet(groups[g]));
      fd.append("sheet", sh, `s${g + 1}.jpg`);
      for (const f of groups[g]) fd.append("thumb", await blobOf(f.canvas, 0.75), `${f.n}.jpg`);
      fd.append("manifest", JSON.stringify({ resources: g === 0 ? res : [], frames: groups[g].map((f) => ({ n: f.n, rid: f.rid, t: +f.t.toFixed(2), shot: f.shot })) }));
      let ok = false, last;
      for (let a = 0; a < 5 && !ok; a++) {
        try { const r = await fetch(`/api/project/${pid}/frames`, { method: "POST", headers, body: fd }); if (!r.ok) throw new Error("HTTP " + r.status); ok = true; }
        catch (e) { last = e; await sleep(2000 * (a + 1)); }
      }
      if (!ok) throw new Error("Envoi des vignettes impossible (" + (last && last.message) + ")");
      onProg((g + 1) / groups.length, `Envoi des vignettes à l'IA : ${g + 1}/${groups.length}`);
    }
  }

  /* ---------- pour le montage ---------- */
  async function sourceFor(sc, need, res, pid, headers) {
    const c = sc.clip, it = L.items.find((x) => x.rid === c.rid);
    if (c.kind === "youtube") {
      const buf = await LuminaLocal.fetchBuf(`/api/project/${pid}/clip/${sc.i}?res=${res}`, headers, 3);
      return { buf };
    }
    if (!it || !L.files.has(c.rid)) throw new Error(`le fichier « ${c.name || "?"} » n'est plus là : rattache tes fichiers dans le studio`);
    const f = L.files.get(c.rid);
    if (c.kind === "image") {
      const bmp = await createImageBitmap(f);
      const max = 2560, k = Math.min(1, max / Math.max(bmp.width, bmp.height));
      let src = bmp;
      if (k < 1) { const cv = new OffscreenCanvas(Math.round(bmp.width * k), Math.round(bmp.height * k)); cv.getContext("2d").drawImage(bmp, 0, 0, cv.width, cv.height); src = cv; }
      const vf = new VideoFrame(src, { timestamp: 0 }); bmp.close();
      return { still: vf };
    }
    if (it.mode === "videoel" || c.kind === "videoel") {
      const v = await videoEl(f); await seek(v, c.t + 0.2);
      const vf = new VideoFrame(v, { timestamp: 0 }); v.src = "";
      return { still: vf };
    }
    const m = L.mp4.get(c.rid) || (await LuminaLocal.LocalMp4.open(f));
    L.mp4.set(c.rid, m);
    const t0 = sc.st != null ? sc.st : c.t;
    if (sc.fx === "arret") return { still: await m.frameAt(t0 + 0.3), rot: m.rot || 0 };
    const start = Math.max(0, Math.min(t0, m.duration - need - 0.3));
    return { clip: await m.segment(start, need) };
  }

  // Rattacher les fichiers après un rechargement (même nom + même taille)
  function attach(resources, list) {
    let n = 0;
    for (const f of Array.from(list || [])) {
      const r = resources.find((x) => x.name === f.name && (!x.size || x.size === f.size));
      if (!r) continue;
      L.files.set(r.rid, f);
      if (!L.items.some((x) => x.rid === r.rid)) L.items.push({ rid: r.rid, kind: r.kind === "videoel" ? "video" : r.kind, mode: r.kind, name: r.name, size: r.size, dur: r.dur, w: r.w, h: r.h, status: "ok", thumb: "" });
      n++;
    }
    return n;
  }
  function missing(resources) { return (resources || []).filter((r) => r.kind !== "youtube" && !L.files.has(r.rid)); }
  function fileOf(rid) { return L.files.get(rid); }

  window.LuminaRes = { L, addFiles, addLink, remove, setLabel, onChange, extract, select, upload, sourceFor, attach, missing, fileOf, fmtT, snapshot, restore, ytId };
})();
