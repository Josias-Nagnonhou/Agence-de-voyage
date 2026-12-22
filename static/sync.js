/* Lumina — compte et synchronisation entre appareils (ordinateur, téléphone).
   - l'état (réglages, chaînes, « Mes vidéos », clés, styles, gabarits) est envoyé au serveur à chaque changement
     et récupéré à l'ouverture et quand on revient sur l'onglet ;
   - les musiques et voix sont envoyées une fois ; les autres appareils les téléchargent seulement si besoin ;
   - les projets eux-mêmes sont gardés par le serveur (copie permanente), rien à faire ici. */
(function () {
  const AK = "lumina_account", AT = "lumina_sync_at";
  const KEYS = [STORE, "lumina_script_tpl", "lumina_thumb_styles", "lumina_yt_cookies", "lumina_theme"];
  const ls = { get: (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } }, set: (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch (e) {} } };
  let INFO2 = null, applying = false, pushT = 0, lists = {}, uploading = false, upMsg = "", upPct = 0, lastSync = 0;
  const acct = () => ls.get(AK) || "";
  const H = () => Object.assign(headers(false), { "X-Lumina-Account": acct() });
  async function j(path, opt = {}) {
    const r = await fetch(path, { method: opt.method || (opt.body ? "POST" : "GET"), headers: Object.assign(H(), opt.body ? { "Content-Type": "application/json" } : {}), body: opt.body ? JSON.stringify(opt.body) : undefined });
    let d = {}; try { d = await r.json(); } catch (e) {}
    if (r.status === 401 && d.account) { ls.set(AK, null); render(); }
    if (!r.ok) throw new Error(d.error || "Erreur " + r.status);
    return d;
  }

  /* ---------- état ---------- */
  function snapshot() { const o = {}; for (const k of KEYS) o[k] = ls.get(k); return o; }
  function mergeRecent(a, b) {
    const m = new Map();
    for (const x of [].concat(a || [], b || [])) { if (!x || !x.id) continue; const o = m.get(x.id); if (!o || (x.at || 0) >= (o.at || 0)) m.set(x.id, Object.assign({}, o || {}, x)); }
    return [...m.values()].sort((x, y) => (y.at || 0) - (x.at || 0));
  }
  function mergeById(a, b) { try { const A = JSON.parse(a || "[]"), B = JSON.parse(b || "[]"); if (!Array.isArray(A) || !Array.isArray(B)) return b || a; const ids = new Set(B.map((x) => x && x.id)); return JSON.stringify(B.concat(A.filter((x) => x && !ids.has(x.id)))); } catch (e) { return b || a; } }
  // fusion : l'état du compte gagne, mais on ne perd ni une vidéo, ni une clé, ni un gabarit présents seulement ici
  function merge(remote) {
    const out = Object.assign({}, remote);
    let L = {}, R = {};
    try { L = JSON.parse(ls.get(STORE) || "{}"); } catch (e) {}
    try { R = JSON.parse(remote[STORE] || "{}"); } catch (e) {}
    if (remote[STORE]) {
      R.recent = mergeRecent(L.recent, R.recent);
      R.keys = Object.assign({}, L.keys || {}, Object.fromEntries(Object.entries(R.keys || {}).filter(([, v]) => v)));
      for (const k of ["spyHist", "adHist", "chaines"]) if (Array.isArray(L[k]) && Array.isArray(R[k])) R[k] = JSON.parse(mergeById(JSON.stringify(L[k]), JSON.stringify(R[k])));
      out[STORE] = JSON.stringify(R);
    } else out[STORE] = ls.get(STORE);
    for (const k of ["lumina_script_tpl", "lumina_thumb_styles"]) out[k] = mergeById(ls.get(k), remote[k]);
    for (const k of ["lumina_yt_cookies", "lumina_theme"]) if (remote[k] == null) out[k] = ls.get(k);
    return out;
  }
  async function pull(reason) {
    if (!acct()) return false;
    const st = await j("/api/sync/state");
    lastSync = Date.now();
    const at = +ls.get(AT) || 0;
    if (!st.at || st.at <= at) return false;
    const m = merge(st.data && st.data.ls ? st.data.ls : {});
    applying = true;
    for (const k of KEYS) ls.set(k, m[k]);
    ls.set(AT, String(st.at));
    applying = false;
    return true;
  }
  async function push() {
    if (!acct() || applying) return;
    try {
      const at = Date.now();
      const d = await j("/api/sync/state", { body: { at, data: { ls: snapshot() } } });
      if (d.ok) { ls.set(AT, String(at)); lastSync = Date.now(); }
      else if (await pull("conflit")) { reloadState(); schedule(); }
      render();
    } catch (e) { console.warn("synchro", e); }
  }
  function schedule() { clearTimeout(pushT); pushT = setTimeout(push, 2500); }
  window.onLuminaSave = () => { if (!applying && acct()) schedule(); };
  // l'état a changé depuis un autre appareil : on recharge la page si on n'est pas en plein travail
  function reloadState() {
    const busy = document.body.dataset.view === "studio" && (S.screen === "s3" || S.screen === "wait");
    if (busy) { toast("Des changements sont arrivés de ton autre appareil : ils s'afficheront à la prochaine ouverture.", 5000); return; }
    location.reload();
  }

  /* ---------- musiques et voix ---------- */
  async function list(store, fresh) {
    if (!acct()) return [];
    const c = lists[store];
    if (c && !fresh && Date.now() - c.t < 30000) return c.items;
    try { const d = await j("/api/sync/" + store); lists[store] = { t: Date.now(), items: d.items || [] }; return lists[store].items; } catch (e) { return c ? c.items : []; }
  }
  const url = (store, id) => `/api/sync/${store}/${encodeURIComponent(id)}?acct=${encodeURIComponent(acct())}&pw=${pw()}`;
  async function fetchBlob(store, id) {
    const r = await fetch(url(store, id)); if (!r.ok) throw new Error("Introuvable sur ton compte.");
    const b = await r.blob();
    const m = (await list(store)).find((x) => x.id === id) || {};
    const blob = new Blob([b], { type: m.type || "audio/mpeg" });
    const rec = Object.assign({}, m, { id, blob }); delete rec.size; delete rec.type;
    await dbPut(store, rec);
    return blob;
  }
  async function hasOnServer(store, id) { return (await list(store)).some((x) => x.id === id); }
  async function remove(store, id) { try { await j(`/api/sync/${store}/${encodeURIComponent(id)}`, { method: "DELETE" }); } catch (e) {} delete lists[store]; }
  function audioDur(blob) { return new Promise((res) => { const a = new Audio(); a.preload = "metadata"; a.onloadedmetadata = () => { res(isFinite(a.duration) ? a.duration : 0); URL.revokeObjectURL(a.src); }; a.onerror = () => res(0); a.src = URL.createObjectURL(blob); }); }
  function putBlob(store, rec, onp) {
    return new Promise((res, rej) => {
      const meta = {}; for (const [k, v] of Object.entries(rec)) if (k !== "blob" && (typeof v !== "object" || v === null)) meta[k] = v;
      meta.type = rec.blob.type || "";
      const x = new XMLHttpRequest();
      x.open("PUT", `/api/sync/${store}/${encodeURIComponent(rec.id)}`);
      const h = H(); for (const k in h) if (h[k]) x.setRequestHeader(k, h[k]);
      x.setRequestHeader("X-Meta", encodeURIComponent(JSON.stringify(meta)));
      x.upload.onprogress = (e) => e.lengthComputable && onp && onp(e.loaded, e.total);
      x.onload = () => (x.status < 300 ? res() : rej(new Error("Envoi refusé (" + x.status + ")")));
      x.onerror = () => rej(new Error("Connexion coupée"));
      x.send(rec.blob);
    });
  }
  // envoie une seule fois ce qui n'est pas encore sur ton compte (les musiques d'abord : le montage sur le serveur s'en sert)
  async function pushBlobs() {
    if (!acct() || uploading) return;
    uploading = true; window.LUMINA_UPLOADING = true;
    try {
      for (const store of ["music", "voices"]) {
        const on = new Set((await list(store, true)).map((x) => x.id));
        const loc = (await dbAll(store)).filter((r) => r.blob && !on.has(r.id));
        for (const r of loc) {
          if (store === "music" && !r.dur) r.dur = await audioDur(r.blob);
          const mb = (r.blob.size / 1e6).toFixed(0);
          await putBlob(store, r, (a, t) => { upPct = a / t; upMsg = `Envoi ${store === "music" ? "de ta musique « " + (r.name || "") + " »" : "d'une voix"} vers ton compte : ${Math.round(upPct * 100)} % (${mb} Mo)`; renderUp(); });
        }
        delete lists[store];
      }
      // tes vidéos d'avant le compte : on remet sur le serveur celles qui n'y sont plus (leur copie est dans ce navigateur)
      for (const r of (S.recent || []).slice(0, 15)) {
        try {
          const x = await fetch(`/api/project/${r.id}`, { headers: H() });
          if (x.ok) continue;
          const rec = await dbGet("projects", r.id);
          if (rec && rec.audio) { upMsg = `Mise à l'abri de « ${r.title || "ta vidéo"} » sur ton compte…`; upPct = 0; renderUp(); await restoreProject(r.id); }
        } catch (e) {}
      }
    } catch (e) { upMsg = "Envoi interrompu (" + e.message + ") : il reprendra tout seul plus tard."; renderUp(); console.warn(e); }
    uploading = false; window.LUMINA_UPLOADING = false; upPct = 0; if (!upMsg.startsWith("Envoi interrompu")) upMsg = ""; renderUp(); render();
  }
  async function musicStart(id, sb) {
    const m = (await list("music")).find((x) => x.id === id) || {};
    const need = ((sb && sb.duration) || 600) + 15, dur = +m.dur || 0;
    if (!dur || dur <= need + 5) return "0";
    let seed = 0; for (const c of String((sb && sb.id) || "x")) seed = (seed * 31 + c.charCodeAt(0)) >>> 0;
    return ((seed % 1000) / 1000 * (dur - need)).toFixed(2);
  }

  /* ---------- interface ---------- */
  const $id = (x) => document.getElementById(x);
  function renderUp() { const e = $id("acctUp"); if (!e) return; e.classList.toggle("hidden", !upMsg); $id("acctUpMsg").textContent = upMsg; $id("acctUpBar").style.width = (upPct * 100).toFixed(1) + "%"; }
  function render() {
    const b = $id("acctBody"), ban = $id("acctBan"); if (!b) return;
    const I = INFO2 || {};
    if (I.local) {
      b.innerHTML = `<p class="meta">La synchronisation se fait sur Lumina en ligne. Ici, sur ton ordinateur, tout reste sur ton disque.</p>`;
      ban && ban.classList.add("hidden"); return;
    }
    const warn = I.persistent === false ? `<div class="warn">Le stockage permanent n'est pas encore branché sur le serveur : ce qui est sur ton compte peut s'effacer quand le serveur redémarre. Ajoute un disque permanent dans Render pour que tout soit gardé.</div>` : "";
    if (acct()) {
      const t = lastSync ? new Date(lastSync).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }) : "—";
      b.innerHTML = `<div class="row"><span class="ok"><i></i>Cet appareil est connecté à ton compte</span><span class="meta">Dernière synchro : ${t}</span>
        <button class="btn ghost sm" id="acctNow">Synchroniser maintenant</button><button class="btn ghost sm" id="acctOut">Déconnecter cet appareil</button></div>
        <div id="acctUp" class="hidden mt8"><div class="meta" id="acctUpMsg"></div><div class="bar"><b id="acctUpBar"></b></div></div>${warn}`;
      $id("acctNow").onclick = async () => { $id("acctNow").disabled = true; try { await push(); if (await pull()) return reloadState(); await pushBlobs(); toast("Synchronisé ✓"); } catch (e) { toast(e.message); } render(); };
      $id("acctOut").onclick = async () => { if (!(await uiAsk("Déconnecter cet appareil ?", "Ce qui est sur cet appareil reste ici, mais ne se synchronise plus avec ton compte.", "Déconnecter"))) return; ls.set(AK, null); render(); };
      renderUp();
      ban && ban.classList.add("hidden");
      return;
    }
    const create = !I.account;
    b.innerHTML = `<div class="row"><input type="password" id="acctPw" placeholder="${create ? "Choisis un mot de passe (6 caractères min.)" : "Mot de passe de ton compte"}" autocomplete="${create ? "new-password" : "current-password"}">
      <button class="btn dark" id="acctGo">${create ? "Créer mon compte" : "Me connecter"}</button></div><p class="meta" id="acctMsg"></p>${warn}`;
    $id("acctGo").onclick = async () => {
      const p = $id("acctPw").value.trim(); if (!p) return;
      $id("acctGo").disabled = true; $id("acctMsg").textContent = create ? "Création…" : "Connexion…";
      try {
        await j(create ? "/api/sync/create" : "/api/sync/login", { body: { password: p } });
        ls.set(AK, p); if (create) ls.set(AT, "0");
        INFO2 = Object.assign(I, { account: true });
        $id("acctMsg").textContent = "Connecté ✓ Synchronisation…";
        const changed = await pull("login");
        await push();
        if (changed) { toast("Tes vidéos et réglages sont arrivés ✓", 4000); setTimeout(() => location.reload(), 900); return; }
        render(); pushBlobs();
      } catch (e) { $id("acctMsg").textContent = e.message; $id("acctGo").disabled = false; }
    };
    if (ban) {
      ban.classList.toggle("hidden", !I.account);
      ban.innerHTML = `<span><b>Connecte cet appareil à ton compte Lumina</b> pour retrouver tes vidéos, chaînes, voix et musiques.</span><button class="btn dark sm" id="acctBanGo">Me connecter</button>`;
      const g = $id("acctBanGo"); if (g) g.onclick = () => { go("reglages"); setTimeout(() => { const i = $id("acctPw"); if (i) i.focus(); }, 200); };
    }
  }

  window.LSync = { on: () => !!acct(), persistent: () => !!(INFO2 && INFO2.persistent), list, url, fetchBlob, hasOnServer, remove, pushBlobs, musicStart, pull, push };

  (async function start() {
    try { INFO2 = await (await fetch("/api/sync/info", { headers: H() })).json(); } catch (e) { INFO2 = {}; }
    if (acct() && INFO2 && !INFO2.signed && INFO2.account) ls.set(AK, null);
    if (acct() && INFO2 && !INFO2.account) ls.set(AK, null); // compte effacé côté serveur
    render();
    if (!acct()) return;
    try {
      const changed = await pull("ouverture");
      if (changed && !sessionStorage.getItem("lumina_synced_once")) { sessionStorage.setItem("lumina_synced_once", "1"); location.reload(); return; }
      sessionStorage.removeItem("lumina_synced_once");
      await push();
    } catch (e) { console.warn("synchro", e); }
    render();
    setTimeout(pushBlobs, 4000);
    document.addEventListener("visibilitychange", async () => {
      if (document.visibilityState !== "visible" || !acct()) return;
      try { if (await pull("retour")) reloadState(); } catch (e) {}
    });
    setInterval(async () => { if (document.visibilityState === "visible" && acct()) { try { if (await pull("minute")) reloadState(); } catch (e) {} } }, 60000);
  })();
})();
