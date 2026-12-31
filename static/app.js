/* Lumina — interface (design D : clair, guidé, studio) */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const STORE = "lumina_state_v2";
const DEF = { keys: {}, preset: "matin", project: null, voiceProject: null, voiceMode: "upload", jobs: {}, screen: "s1",
  opts: { res: "1080", grade: null, pan: true, vignette: true, fade: 0.6, ovRefs: true, ovQuotes: true, mvol: 18, music: "" } };
let S = JSON.parse(JSON.stringify(DEF));
try { const raw = localStorage.getItem(STORE) || localStorage.getItem("lumina_state"); if (raw) S = Object.assign(S, JSON.parse(raw)); } catch (e) {}
S.opts = Object.assign({}, DEF.opts, S.opts || {}); S.jobs = S.jobs || {};
if (!S.opts.v2) { S.opts.v2 = 1; }
if (!S.opts.v4) { S.opts.v4 = 1; S.opts.mvol = 18; }
if (!S.opts.v3) { S.opts.v3 = 1; if (!(S.opts.fade <= 0.8)) S.opts.fade = 0.6; } // fondus plus courts et fluides
if (!S.opts.cineOff1) { S.opts.cineOff1 = 1; S.opts.grain = false; S.opts.leaks = false; S.opts.bands = false; } // filtre cinéma retiré par défaut
if (S.opts.ovRefs === undefined) { S.opts.ovRefs = true; S.opts.ovQuotes = true; }
// v2 : la poussière dorée n'était jamais choisie par l'utilisateur (simple valeur par défaut) : on laisse jouer le nouveau défaut
if ((S.optsV || 1) < 2) { if (S.opts.particles === false) delete S.opts.particles; S.optsV = 2; }
if ((S.optsV || 1) < 3) { S.opts.particles = false; S.optsV = 3; }   // effet de particules retiré partout (tu peux le remettre à la main)
const save = () => { try { localStorage.setItem(STORE, JSON.stringify(S)); } catch (e) {} try { window.onLuminaSave && window.onLuminaSave(); } catch (e) {} };
let INFO = null, SB = null, PEAKS = [], cur = -1, audioFile = null, audioDur = 0;

const esc = (t) => String(t ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (s) => { s = Math.max(0, Math.round(s || 0)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60; return (h ? h + ":" + String(m).padStart(2, "0") : String(m).padStart(2, "0")) + ":" + String(x).padStart(2, "0"); };
const num = (n) => (n || 0).toLocaleString("fr-FR");
const kfmt = (n) => n >= 1e6 ? (n / 1e6).toFixed(1).replace(".", ",") + " M" : n >= 1e3 ? Math.round(n / 1e3) + " k" : String(n || 0);
const pw = () => encodeURIComponent((S.keys || {}).pw || "");
function toast(msg, ms = 2800) { const t = $("#toast"); t.textContent = msg; t.classList.add("on"); clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove("on"), ms); }

function headers(json) {
  const k = S.keys || {};
  const h = { "X-Ai33": k.ai33 || "", "X-Eleven": k.eleven || "", "X-Groq": k.groq || "", "X-Pexels": k.pexels || "", "X-Pixabay": k.pixabay || "", "X-Minimax": k.minimax || "", "X-Minimax-Base": k.minimaxBase || "", "X-Supadata": k.supadata || "", "X-Gemini": k.gemini || "", "X-Brave": k.brave || "", "X-Claude": k.claude || "", "X-App-Password": k.pw || "", "X-Lumina-Account": (() => { try { return localStorage.getItem("lumina_account") || ""; } catch (e) { return ""; } })() };
  if (json) h["Content-Type"] = "application/json";
  return h;
}
async function api(path, opts = {}) {
  const isForm = opts.body instanceof FormData;
  let r;
  try { r = await fetch(path, { method: opts.method || (opts.body ? "POST" : "GET"), headers: headers(!isForm && !!opts.body), body: isForm ? opts.body : opts.body ? JSON.stringify(opts.body) : undefined }); }
  catch (e) { throw new Error("Connexion au serveur impossible. Il se réveille peut-être : réessaie dans 30 secondes."); }
  let d = {};
  try { d = await r.json(); } catch (e) { d = { error: "Le serveur ne répond pas correctement (HTTP " + r.status + "). Réessaie dans un instant." }; }
  if (r.status === 401 && d.login) { go("reglages"); $("#pwRow").classList.remove("hidden"); setTimeout(() => { try { $("#pwRow").scrollIntoView({ block: "center" }); $("#k-pw").focus(); } catch (e) {} }, 200); throw new Error("Entre le mot de passe de l'outil dans Réglages (tout en haut des clés)."); }
  if (!r.ok || (d.error && !opts.raw)) throw new Error(d.error || "Erreur " + r.status);
  return d;
}

/* ---- réveil du serveur gratuit + envoi de l'audio en petits morceaux (résiste aux coupures) ---- */
async function wakeServer(onWait) {
  const t0 = Date.now();
  while (Date.now() - t0 < 150000) {
    try { const r = await fetch("/health", { cache: "no-store" }); if (r.ok) return true; } catch (e) {}
    onWait && onWait(Math.round((Date.now() - t0) / 1000));
    await new Promise((r) => setTimeout(r, 4000));
  }
  throw new Error("Le serveur ne répond pas. Vérifie ta connexion internet puis réessaie dans une minute.");
}
async function uploadAudio(blob, name, onProg) {
  const CH = 4 * 1024 * 1024, n = Math.max(1, Math.ceil(blob.size / CH));
  const uid = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
  for (let i = 0; i < n; i++) {
    let ok = false, last = null;
    for (let a = 0; a < 6 && !ok; a++) {
      try {
        const r = await fetch(`/api/upload/${uid}/${i}`, { method: "POST", headers: Object.assign(headers(false), { "Content-Type": "application/octet-stream" }), body: blob.slice(i * CH, (i + 1) * CH) });
        if (r.status === 401) throw new Error("Entre le mot de passe de l'outil dans Réglages.");
        if (!r.ok) throw new Error("HTTP " + r.status);
        ok = true;
      } catch (e) {
        last = e; if (/mot de passe/.test(e.message)) throw e;
        onProg && onProg(i / n, `Connexion coupée, nouvel essai (${a + 1}/6)…`);
        await new Promise((r) => setTimeout(r, 2500 * (a + 1)));
        try { await wakeServer(); } catch (e2) {}
      }
    }
    if (!ok) throw new Error("L'envoi de l'audio a échoué plusieurs fois (" + (last ? last.message : "connexion") + "). Vérifie ta connexion et réessaie : rien n'est perdu.");
    onProg && onProg((i + 1) / n, `Envoi de l'audio : ${Math.round(((i + 1) / n) * 100)} % (${(Math.min(blob.size, (i + 1) * CH) / 1048576).toFixed(0)} / ${(blob.size / 1048576).toFixed(0)} Mo)`);
  }
  return { upload_id: uid, upload_name: name || "voix.mp3", upload_parts: n };
}
async function attachAudio(fd, blob, name) {
  const show = (p, m) => { $("#waitMsg").textContent = m; $("#waitBar").style.width = (p * 100).toFixed(1) + "%"; $("#waitPct").textContent = Math.round(p * 100) + " %"; };
  await wakeServer((s) => show(0, `Le serveur se réveille… (${s} s, ça peut prendre jusqu'à 1 minute)`));
  const u = await uploadAudio(blob, name, show);
  for (const [k, v] of Object.entries(u)) fd.append(k, v);
}

/* ================= navigation ================= */
function go(view) {
  const launch = view === "espaces" || view === "chaine" || ((view === "reglages" || view === "espion" || view === "adapter") && !S.inSpace);
  if (view === "espaces" || view === "chaine") { S.inSpace = false; delete document.documentElement.dataset.niche; chColor(null); }
  document.body.classList.toggle("launcher", launch); document.body.dataset.view = view;
  if (view === "espaces") renderSpaces();
  $$("#nav button").forEach((b) => b.classList.toggle("on", b.dataset.go === view));
  sbMark(view);
  if (view === "videos") renderVideos();
  if (view === "espion" && typeof spyHome === "function") spyHome();
  if (view === "adapter" && typeof adHome === "function" && !ADAPT_KEEP) adHome();
  ADAPT_KEEP = false;
  $$(".view").forEach((v) => v.classList.toggle("on", v.id === "v-" + view));
  window.scrollTo({ top: 0 });
  if (view === "musique") renderMusic();
  if (view === "miniatures") { MN = null; renderMN(); }
  if (view === "scripts") { SC = null; renderSC(); }
  if (view === "accueil") renderHome();
  if (view === "studio") enterStudio();
  if (view !== "studio") pausePlayer();
  stopAllAudio();
}
document.addEventListener("click", (e) => {
  const g = e.target.closest("[data-go]");
  if (g) { e.preventDefault(); SBK = g.dataset.k || "";
    if (g.closest("#sbnav") && g.dataset.go === "videos") VIDF = "all";
    if (g.dataset.go === "studio" && BG) { bgOpen(); return; }
    go(g.dataset.go);
    if (g.dataset.k === "chaines") setTimeout(() => { const el = $("#spChTitle"); if (el) el.scrollIntoView({ behavior: "smooth", block: "start" }); }, 60);
    if (g.dataset.k === "yt") setTimeout(() => { const el = $("#ytCard"); if (el) el.scrollIntoView({ behavior: "smooth", block: "start" }); }, 60);
    sbMark(g.dataset.go); }
  const c = e.target.closest("[data-copy]");
  if (c) { const el = document.getElementById(c.dataset.copy); navigator.clipboard.writeText(el ? el.value ?? el.textContent : "").then(() => toast("Copié ✓"), () => toast("Copie impossible")); }
});
/* ---- boîte de dialogue de Lumina (à la place des fenêtres grises du navigateur) ---- */
function uiAsk(title, text, ok = "Continuer", no = "Annuler", input) {
  return new Promise((res) => {
    const m = $("#askM"), I = $("#askI");
    $("#askT").textContent = title; $("#askX").textContent = text || ""; $("#askX").classList.toggle("hidden", !text);
    $("#askOk").textContent = ok; $("#askNo").textContent = no; $("#askNo").classList.toggle("hidden", !no);
    I.classList.toggle("hidden", input === undefined); if (input !== undefined) I.value = input;
    m.classList.remove("hidden"); (input !== undefined ? I : $("#askOk")).focus();
    const done = (v) => { m.classList.add("hidden"); document.removeEventListener("keydown", key); res(v); };
    const key = (e) => { if (e.key === "Escape") done(input !== undefined ? null : false); if (e.key === "Enter" && input !== undefined) done(I.value); };
    document.addEventListener("keydown", key);
    $("#askOk").onclick = () => done(input !== undefined ? I.value : true);
    $("#askNo").onclick = () => done(input !== undefined ? null : false);
    m.onclick = (e) => { if (e.target === m) done(input !== undefined ? null : false); };
  });
}
/* ---- barre latérale ---- */
let SBK = "", ADAPT_KEEP = false, BG = null;
/* Lumina sur ton ordinateur (http://127.0.0.1:5099) */
const IS_LOCAL = /^(127\.0\.0\.1|localhost)$/.test(location.hostname);
if (IS_LOCAL) { $("#localCard").classList.add("hidden"); $("#localOn").classList.remove("hidden"); }
/* montage qui tourne sur le serveur pendant que tu étais parti : on le montre sur l'accueil, on ne t'y emmène pas de force */
async function bgOpen() {
  const b = BG; if (!b) return; BG = null; studioReady = true; go("studio");
  if (b.kind === "prep") { const r = S.liveJob ? await liveScreen(b.id) : await waitScreen("prep", b.id); if (r) openStudio(S.project); }
  else { SB = await api("/api/project/" + S.project).catch(() => null); const r = await waitScreen("render", b.id); if (r && SB) { await showDone(); autoDownload(); } }
}
function bgWatch() {
  if (!BG) return;
  api(`/api/job/${BG.id}`, { raw: true }).then((j) => { if (!BG) return; BG.job = j; if (document.body.dataset.view === "espaces") renderSpaces(); if (j.status === "en_cours" || j.status === "attente" || !j.status) setTimeout(bgWatch, 5000); })
    .catch((e) => { if (/introuvable/i.test(e.message) && BG) { delete (S.jobs || {})[BG.kind]; BG = null; save(); renderSpaces(); } else setTimeout(bgWatch, 15000); });
}
function sbMark(view) {
  const L = $$("#sbnav a");
  L.forEach((a) => a.classList.remove("on"));
  let el = null;
  if (view === "espaces" || view === "accueil") el = L.find((a) => a.dataset.go === "espaces" && a.dataset.k === (SBK === "chaines" ? "chaines" : "home"));
  else if (view === "chaine") el = L.find((a) => a.dataset.k === "chaines");
  else if (view === "reglages") el = L.find((a) => a.dataset.go === "reglages" && (a.dataset.k || "") === (SBK === "yt" ? "yt" : ""));
  else el = L.find((a) => a.dataset.go === view);
  if (el) el.classList.add("on");
  $("#sbStudio").classList.toggle("hidden", !(SB || BG || view === "studio"));
}
$("#sbNew").onclick = () => {
  const c = chaine();
  if (!c) { go("espaces"); toast("Choisis d'abord la chaîne de ta vidéo : clique sur « Ouvrir » sur sa carte.", 4500); return; }
  S.inSpace = true; chApply(c); save(); newVideo();
};
$("#sbStyles").onclick = (e) => {
  e.preventDefault(); const c = chaine();
  if (!c) { go("espaces"); toast("Les styles de montage se règlent par chaîne : clique sur « Régler » sur une carte.", 5000); return; }
  openChForm(c.id); setTimeout(() => { const el = $("#chStyles"); if (el) el.scrollIntoView({ behavior: "smooth", block: "center" }); }, 120);
};
function copyBtn(text) { return `<button class="link" data-txt="${esc(encodeURIComponent(text || ""))}">Copier</button>`; }
document.addEventListener("click", (e) => { const b = e.target.closest("[data-txt]"); if (b) navigator.clipboard.writeText(decodeURIComponent(b.dataset.txt)).then(() => toast("Copié ✓")); });

const PROG = { live: [[1, 2], 3], s1: [[], 1], s2: [[1], 2], prep: [[1, 2], 3], s3: [[1, 2], 3], render: [[1, 2, 3], 4], s4: [[1, 2, 3, 4], 0] };
function screen(name, kind) {
  const id = name === "wait" ? "sWait" : name;
  // nouvelle vidéo sur une seule page : la voix (s1) et le style (s2) l'un sous l'autre
  const one = (name === "s1" || name === "s2") && !S.reuse;
  document.body.classList.toggle("onepage", one);
  $$("#v-studio .screen").forEach((s) => s.classList.toggle("hidden", !(s.id === id || (one && (s.id === "s1" || s.id === "s2")))));
  const [done, c] = PROG[name === "wait" ? kind : name] || [[], 1];
  $$("#progress > div").forEach((d) => { const k = +d.dataset.s; d.classList.toggle("done", done.includes(k)); d.classList.toggle("cur", k === c); });
  if (name !== "wait") { S.screen = name; save(); }
  if (name !== "s3") pausePlayer();
  stopAllAudio();
  if ((name === "s2" || one) && typeof s2Texts === "function" && INFO) { s2Texts(); setImgSrc(imgSrc()); fmtInit(); }
  window.scrollTo({ top: 0 });
}

/* ================= niches ================= */
const NICON = {
  christianisme: `<path d="M12 3v18M7 8h10"/>`,
  islam: `<path d="M15.5 4.5a8 8 0 1 0 4 12.5 6.5 6.5 0 1 1-4-12.5z"/><path d="M18 6.5l.6 1.4 1.4.2-1 1 .3 1.4-1.3-.7-1.3.7.3-1.4-1-1 1.4-.2z"/>`,
  devperso: `<path d="M3 20l6-7 4 4 8-10"/><path d="M15 7h6v6"/>`,
  cinema: `<rect x="3.5" y="6" width="17" height="12" rx="2"/><path d="M3.5 10h17M7.5 6l2 4M12 6l2 4M16.5 6l2 4"/>`,
  astro: `<circle cx="12" cy="12" r="8.5"/><path d="M12 6.5l1.4 3.4 3.6.3-2.7 2.3.8 3.5L12 14.1 8.9 16l.8-3.5L7 10.2l3.6-.3z"/>`,
  general: `<path d="M4 5h16v14H4z"/><path d="M4 9h16M9 5v4"/>`,
  football: `<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5l3.3 2.4-1.3 3.9h-4l-1.3-3.9zM12 3.5v4M15.3 9.9l4-1.3M14 13.8l2.5 3.4M10 13.8l-2.5 3.4M8.7 9.9l-4-1.3"/>`,
};
function niche() { return S.niche || "christianisme"; }
function renderNiches() {
  if (!INFO || !INFO.niches) return;
  $("#niches").innerHTML = Object.entries(INFO.niches).map(([k, n]) => `<button class="niche ${k === niche() ? "on" : ""} ${n.ready ? "" : "off"}" data-n="${k}"><span class="ni"><svg viewBox="0 0 24 24">${NICON[k] || ""}</svg></span><span><b>${esc(n.label)}</b><small>${esc(n.desc)}</small></span>${n.ready ? "" : `<span class="soon">Bientôt</span>`}</button>`).join("");
  $$(".niche").forEach((b) => (b.onclick = () => {
    const n = INFO.niches[b.dataset.n];
    if (!n.ready) return toast("La niche Football arrive : je te prépare d'abord une démo.", 3500);
    setNiche(b.dataset.n);
  }));
  applySpace();
}
// entrer dans un espace : sa couleur, son menu, ses vidéos
function enterSpace(n) {
  S.inSpace = true;
  if (S.niche !== n) setNiche(n, true); else applySpace();
  save(); const c = chaine(); if (c) VIDF = c.id; go("videos");
}
function applySpace() {
  const n = niche();
  if (S.inSpace) document.documentElement.dataset.niche = n;
  const music = !noMusic();
  chColor(chaine());
  $$('#nav [data-go="musique"]').forEach((b) => b.classList.toggle("hidden", !music));
  const cur = INFO && INFO.niches[n];
  const ch = chaine(), short = ch ? ch.name : { devperso: "Dév. perso" }[n] || (cur ? cur.label : "");
  $("#nicheChip").innerHTML = `<svg viewBox="0 0 24 24" style="width:15px;height:15px">${NICON[n] || ""}</svg>${esc(short)}`;
}
const SP_COL = { christianisme: "#C9962B", islam: "#139A72", football: "#2FA84F", devperso: "#E07B1A", astro: "#7B5CE6", cinema: "#D9443A" };
/* ================= chaînes : un seul studio, des chaînes que tu règles toi-même ================= */
const CH_COLORS = ["#2B59F5", "#B5462E", "#2FA84F", "#C9962B", "#139A72", "#E07B1A", "#8A4FD8", "#D64A7A", "#1E9BB8"];
const CH_TYPES = { general: "Tout sujet (récit, documentaire, histoire, business…)", football: "Football", christianisme: "Prière chrétienne", islam: "Islam", devperso: "Développement personnel", astro: "Astrologie & numérologie", cinema: "Films & séries" };
const CH_SUBS = { auto: "Auto", impact: "Impact", karaoke: "Karaoké", box: "Box", documentaire: "Documentaire", minimal: "Minimal", aucun: "Aucun" };
const CH_OPTS = {
  blur: ["Flouter logos et filigranes", "Chaînes TV, marques, noms de chaînes sur les extraits"],
  kin: ["Phrases-clés, chiffres et explications animés", "Écrits pour la phrase qu'ils illustrent"],
  goals: ["Buts, ralentis et ouverture choc", "Repère les actions dans les vidéos de match"],
  refs: ["Versets et références à l'écran", "Bible, Coran, citées par la voix"],
  quotes: ["Citations fortes à l'écran", "Les phrases marquantes de la voix"],
  wave: ["Onde de la voix", "Animée sur la voix off"],
  abo: ["Bouton « S'abonner »", "Petit rappel toutes les 3 min 30"],
};
function chDefaults(base) {
  const d = {
    general: { color: "#2B59F5", src: { youtube: true, stock: true, mine: false, archives: true, web: false }, grade: "cinema", rythme: 5, music: true, sfx: true, sub: "auto", opts: { blur: true, kin: true, goals: false, refs: false, quotes: true, wave: false, abo: false } },
    football: { color: "#2FA84F", src: { youtube: true, stock: false, mine: true, archives: false, web: false }, grade: "signature", rythme: 3.5, music: false, sfx: true, sub: "aucun", opts: { blur: true, kin: true, goals: true, refs: false, quotes: true, wave: false, abo: false } },
    christianisme: { color: "#C9962B", src: { youtube: false, stock: true, mine: false, archives: false, web: false }, grade: "chaud", rythme: 9, music: true, sfx: false, sub: "auto", opts: { blur: true, kin: false, goals: false, refs: true, quotes: true, wave: false, abo: false } },
    islam: { color: "#139A72", src: { youtube: false, stock: true, mine: false, archives: false, web: false }, grade: "nuit", rythme: 9, music: true, sfx: false, sub: "auto", opts: { blur: true, kin: false, goals: false, refs: true, quotes: true, wave: false, abo: false } },
    devperso: { color: "#E07B1A", src: { youtube: false, stock: true, mine: false, archives: false, web: false }, grade: "sepia", rythme: 6, music: true, sfx: false, sub: "auto", opts: { blur: true, kin: false, goals: false, refs: false, quotes: true, wave: true, abo: true } },
    cinema: { color: "#D9443A", src: { youtube: true, stock: true, mine: true, archives: false, web: false }, grade: "cinema", rythme: 4, music: true, sfx: true, sub: "auto", opts: { blur: true, kin: true, goals: false, refs: false, quotes: true, wave: false, abo: true } },
    astro: { color: "#7B5CE6", src: { youtube: true, stock: true, mine: false, archives: false, web: false }, grade: "cosmos", rythme: 7, music: true, sfx: false, sub: "auto", opts: { blur: true, kin: false, goals: false, refs: true, quotes: true, wave: false, abo: true } },
  }[base] || {};
  return JSON.parse(JSON.stringify(Object.assign({ base, name: "", sujet: "", consignes: "", preset: "", voice: "", tpl: "", thumb: "" }, d)));
}
function chInit() {
  if (Array.isArray(S.chaines) && S.chaines.length) { chAddAstro(); chAddCinema(); chFootNoSubs(); return; }
  const names = { football: "Foot", christianisme: "Prière", islam: "Islam", devperso: "Développement personnel", astro: "Astrologie", cinema: "Films & séries" };
  S.chaines = Object.keys(names).map((b) => Object.assign(chDefaults(b), { id: "ch_" + b, name: names[b], created: Date.now() }));
  save();
}
/* nouvelle niche ajoutée après coup : on crée sa chaîne une seule fois */
function chAddAstro() {
  if (!Array.isArray(S.chaines) || !S.chaines.length) return;
  if (!S.astroYt) {   // l'astrologie cherche aussi ses plans sur YouTube
    S.astroYt = 1;
    S.chaines.filter((c) => c.base === "astro").forEach((c) => { c.src = Object.assign({}, c.src, { youtube: true }); });
    save();
  }
  if (S.astroAdded) return;
  S.astroAdded = 1;
  if (!S.chaines.some((c) => c.base === "astro")) S.chaines.push(Object.assign(chDefaults("astro"), { id: "ch_astro", name: "Astrologie", created: Date.now() }));
  save();
}
function chFootNoSubs() {
  if (!Array.isArray(S.chaines) || S.footNoSubs) return;
  S.footNoSubs = 1;
  S.chaines.filter((c) => c.base === "football").forEach((c) => { c.sub = "aucun"; });
  save();
}
function chAddCinema() {
  if (!Array.isArray(S.chaines) || !S.chaines.length || S.cinemaAdded) return;
  S.cinemaAdded = 1;
  if (!S.chaines.some((c) => c.base === "cinema")) S.chaines.push(Object.assign(chDefaults("cinema"), { id: "ch_cinema", name: "Films & séries", created: Date.now() }));
  save();
}
function chaine() { return (S.chaines || []).find((c) => c.id === S.chaine) || null; }
function chOfRecent(r) { return r.chaine || "ch_" + (r.niche || "christianisme"); }
function chBadges(c) {
  const b = [];
  const src = [c.src.youtube && "YouTube", c.src.archives && "Archives", c.src.stock && "Banques gratuites", c.src.web && "Tout le web", c.src.mine && "Mes fichiers"].filter(Boolean);
  if (src.length) b.push(src.join(" + "));
  if (c.opts.blur) b.push("Logos floutés");
  if (c.opts.goals && c.base === "football") b.push("Buts + ralentis");
  if (c.opts.refs) b.push("Références");
  if (c.opts.kin) b.push("Chiffres animés");
  if (c.opts.wave) b.push("Onde de voix");
  b.push(c.music ? "Musique" : "Sans musique");
  if (c.sub === "aucun") b.push("Sans sous-titres");
  else if (c.sub && c.sub !== "auto") b.push("Sous-titres " + ((SUB_STYLES.find((x) => x[0] === (c.sub.startsWith("s_") ? c.sub : "s_" + c.sub)) || [0, c.sub])[1]));
  return b;
}
function chIcon(c) { return NICON[c.base] || `<path d="M4 5h16v14H4z"/><path d="M4 9h16M9 5v4"/>`; }
function renderSpaces() {
  if (!INFO || !INFO.niches) return;
  chInit();
  const h = new Date().getHours(), name = (S.keys || {}).name || "";
  $("#spHello").textContent = (h >= 18 || h < 4 ? "Bonsoir" : "Bonjour") + (name ? " " + name : "");
  const rec = S.recent || [];
  $("#spaces").innerHTML = S.chaines.map((c) => {
    const mine = rec.filter((r) => chOfRecent(r) === c.id);
    const stat = mine.length ? `${mine.length} vidéo${mine.length > 1 ? "s" : ""} · dernière ${ago(mine[0].at)}` : "Aucune vidéo pour l'instant";
    return `<div class="space chc" data-sp="${c.id}" style="--sp:${c.color}"><span class="spi"><svg viewBox="0 0 24 24">${chIcon(c)}</svg></span>
      <b>${esc(c.name)}</b><span class="spd">${esc(c.sujet || (INFO.niches[c.base] || {}).desc || "")}</span>
      <div class="cbadges">${chBadges(c).map((x) => `<span>${esc(x)}</span>`).join("")}</div>
      <span class="sps">${stat}</span><div class="cgo"><button class="open" data-chopen="${c.id}" type="button">Ouvrir →</button><button class="edit" data-edit="${c.id}" type="button">Régler</button></div></div>`;
  }).join("") + `<div class="space chc chnew"><span class="plus">+</span><b>Nouvelle chaîne</b><span class="spd">Histoire, business, couple… tu choisis tout.</span>
      <div class="row gap" style="justify-content:center;flex-wrap:wrap"><button class="btn dark sm" id="chNew" type="button">Créer une chaîne</button></div></div>`;
  $$("#spaces [data-chopen]").forEach((b) => (b.onclick = () => enterChaine(b.dataset.chopen)));
  $$("#spaces [data-sp]").forEach((el) => (el.onclick = (e) => { if (!e.target.closest("button")) enterChaine(el.dataset.sp); }));
  $$("#spaces [data-edit]").forEach((b) => (b.onclick = () => openChForm(b.dataset.edit)));
  $("#chNew").onclick = () => openChForm(null);
  const last = rec.find((r) => !r.done && Date.now() - r.at < 864e5);
  $("#spCont").classList.toggle("hidden", !last && !BG);
  if (BG) {
    const j = BG.job || {}, pct = Math.round((j.progress || 0) * 100), fin = j.status === "termine";
    const r0 = rec.find((r) => r.id === S.project) || {};
    $("#spResume").innerHTML = `<span class="spth" style="background:#1E2433">${r0.thumb ? `<img src="${esc(r0.thumb)}" alt="" onerror="this.remove()">` : ""}<span class="live"><i></i>${fin ? "Terminé" : BG.kind === "render" ? "Montage en cours" : "Préparation en cours"}</span></span>
      <span class="sptx"><b>${esc(r0.title || (BG.kind === "render" ? "Ta vidéo" : "Ta nouvelle vidéo"))}</b><small>${fin ? "C'est prêt : ouvre-la." : esc(j.message || "Lumina travaille sur le serveur.") + ` (${pct} %)`}</small>
      <span class="pbar" style="margin-top:12px"><i style="width:${pct}%"></i></span><span class="spbtn">${fin ? "Ouvrir" : "Suivre le montage"}</span></span>`;
    $("#spResume").onclick = (e) => { if (e.target.closest(".spbtn")) bgOpen(); };
  } else if (last) {
    const c = S.chaines.find((x) => x.id === chOfRecent(last)) || chDefaults(last.niche || "christianisme");
    const a = ART[last.preset] || ART.matin;
    $("#spResume").innerHTML = `<span class="spth" style="background:${a.bg}">${last.thumb ? `<img src="${esc(last.thumb)}" alt="" onerror="this.remove()">` : `<span class="s" style="background:${a.sun};left:${a.x}"></span>`}<span class="live"><i></i>${last.done ? "Vidéo prête" : "À continuer"}</span></span>
      <span class="sptx"><span class="sptag" style="--sp:${c.color}"><svg viewBox="0 0 24 24">${chIcon(c)}</svg>${esc(c.name || "")}</span><b>${esc(last.title)}</b><small>${fmt(last.duration)}, modifiée ${ago(last.at)}${projFmt(last.id) === "9:16" ? ", Short 9:16" : ""}</small>
      <span class="spbtn">Reprendre</span></span>`;
    $("#spResume").onclick = (e) => { if (!e.target.closest(".spbtn")) return; if (c.id) chApply(c); S.inSpace = true; applySpace(); save(); openProject(last.id); };
  }
  const done = rec.filter((r) => r.done).slice(0, 4);
  $("#spRecHead").classList.toggle("hidden", !done.length);
  $("#spRecent").innerHTML = done.map(vCardX).join("");
  bindVCards($("#spRecent"));
}
/* ---- cartes vidéo (accueil, mes vidéos) ---- */
function chOf(r) { return (S.chaines || []).find((x) => x.id === chOfRecent(r)) || null; }
function vCardX(r) {
  const c = chOf(r), a = ART[r.preset] || ART.matin;
  return `<div class="vcwrap" data-vid="${esc(r.id)}"><button class="vcardx" data-vopen="${esc(r.id)}" type="button"><span class="t" style="background:${a.bg}">${r.thumb ? `<img src="${esc(r.thumb)}" alt="" loading="lazy" onerror="this.remove()">` : ""}<em>${r.done ? "Prête" : "À continuer"}</em><span>${fmt(r.duration)}</span></span>
    <b>${esc(r.title || "Ma vidéo")}</b><small style="--c:${c ? c.color : "#686B76"}"><i></i>${esc(c ? c.name : "")}${c ? ", " : ""}${ago(r.at)}${projFmt(r.id) === "9:16" ? ", Short" : ""}</small></button>
    <button class="vdl${r.done ? "" : " hidden"}" data-vdl="${esc(r.id)}" type="button" title="Télécharger la vidéo" aria-label="Télécharger la vidéo"><svg viewBox="0 0 24 24"><path d="M12 4v11M7 10l5 5 5-5M5 19h14"/></svg><span>Télécharger</span></button></div>`;
}
/* télécharger une vidéo finie : on choisit le dossier (Chrome/Edge), sinon téléchargement normal */
async function downloadVideo(pid, btn) {
  const r = (S.recent || []).find((x) => x.id === pid) || {};
  const nm = ((r.title || "").replace(/[^\p{L}\p{N}\- ]+/gu, "").trim() || "Lumina " + pid.slice(0, 6)) + ".mp4";
  const url = `/api/project/${pid}/download?pw=${pw()}`;
  if (window.showSaveFilePicker) {
    let h;
    try { h = await window.showSaveFilePicker({ suggestedName: nm, types: [{ description: "Vidéo MP4", accept: { "video/mp4": [".mp4"] } }] }); }
    catch (e) { if (e.name === "AbortError") return; h = null; }
    if (h) {
      const lab = btn && btn.querySelector("span"), old = lab ? lab.textContent : "";
      if (btn) btn.disabled = true;
      try {
        const res = await fetch(url); if (!res.ok || !res.body) throw new Error("vidéo introuvable sur le serveur");
        const total = +res.headers.get("content-length") || 0, w = await h.createWritable(), rd = res.body.getReader();
        let got = 0;
        for (;;) { const { done, value } = await rd.read(); if (done) break; await w.write(value); got += value.length; if (lab && total) lab.textContent = Math.round((got / total) * 100) + " %"; }
        await w.close(); toast("Vidéo enregistrée dans ton dossier ✓", 5000);
      } catch (e) { toast("Téléchargement impossible : " + e.message, 6000); }
      if (btn) { btn.disabled = false; if (lab) lab.textContent = old; }
      return;
    }
  }
  const a = document.createElement("a"); a.href = url; a.download = nm; document.body.appendChild(a); a.click(); a.remove();
  toast("Téléchargement de ta vidéo lancé ✓", 5000);
}
// une vidéo finie sur le serveur reçoit son bouton « Télécharger » (même si elle a été montée ailleurs)
async function markFinals(box) {
  let moved = false;
  for (const w of $$("[data-vid]", box).slice(0, 16)) {
    const id = w.dataset.vid;
    try {
      const r = await fetch(`/api/project/${id}/download?pw=${pw()}`, { method: "HEAD" });
      if (!r.ok) continue;
      w.querySelector(".vdl").classList.remove("hidden");
      const rec = (S.recent || []).find((x) => x.id === id);
      if (rec && !rec.done) { rec.done = true; moved = true; }
    } catch (e) {}
  }
  if (moved) { save(); if (document.body.dataset.view === "videos") renderVideos(); }
}
function bindVCards(box) {
  $$("[data-vdl]", box).forEach((b) => (b.onclick = (e) => { e.stopPropagation(); downloadVideo(b.dataset.vdl, b); }));
  markFinals(box);
  $$("[data-vopen]", box).forEach((b) => (b.onclick = () => {
    const r = (S.recent || []).find((x) => x.id === b.dataset.vopen); if (!r) return;
    const c = chOf(r); if (c) chApply(c); S.inSpace = true; applySpace(); save(); openProject(r.id);
  }));
}
var VIDF = "all";
function renderVideos() {
  chInit();
  const rec = S.recent || [];
  const used = (S.chaines || []).filter((c) => rec.some((r) => chOfRecent(r) === c.id));
  const fc = (S.chaines || []).find((c) => c.id === VIDF);
  if (VIDF !== "all" && !fc) VIDF = "all";
  if (fc && !used.includes(fc)) used.push(fc);
  $("#vidTitle").textContent = fc ? fc.name : "Mes vidéos";
  $("#vidActs").classList.toggle("hidden", !fc);
  if (fc) { $("#vidNew").onclick = () => { S.inSpace = true; chApply(fc); save(); newVideo(); }; $("#vidEdit").onclick = () => openChForm(fc.id); }
  $("#vidFilter").innerHTML = `<button data-f="all" class="${VIDF === "all" ? "on" : ""}" type="button">Toutes</button>` + used.map((c) => `<button data-f="${c.id}" class="${VIDF === c.id ? "on" : ""}" style="--c:${c.color}" type="button"><i></i>${esc(c.name)}</button>`).join("");
  $$("#vidFilter [data-f]").forEach((b) => (b.onclick = () => { VIDF = b.dataset.f; renderVideos(); }));
  const L = rec.filter((r) => VIDF === "all" || chOfRecent(r) === VIDF);
  const cur = L.filter((r) => !r.done), done = L.filter((r) => r.done);
  $("#vidSub").textContent = fc ? (fc.sujet || "Toutes les vidéos de cette chaîne.") : rec.length ? `${rec.length} vidéo${rec.length > 1 ? "s" : ""}, dont ${rec.filter((r) => !r.done).length} à continuer. Lumina garde tes 12 dernières vidéos.` : "";
  $("#vidCur").innerHTML = cur.map(vCardX).join("") || `<div class="vempty">Aucune vidéo en cours.</div>`;
  $("#vidDone").innerHTML = done.map(vCardX).join("") || `<div class="vempty">Tes vidéos terminées apparaîtront ici.</div>`;
  bindVCards($("#vidCur")); bindVCards($("#vidDone"));
}
/* une vidéo rouverte garde les réglages de SA chaîne (couleurs, versets, sous-titres),
   même si la dernière chaîne ouverte était une autre (ex. le foot) */
function projChaine(sb) {
  try {
    if (!sb || !Array.isArray(S.chaines)) return;
    const r = (S.recent || []).find((x) => x.id === sb.id);
    const name = sb.options && sb.options.chaine;
    const c = (r && r.chaine && S.chaines.find((x) => x.id === r.chaine))
      || S.chaines.find((x) => x.base === sb.niche && name && x.name === name)
      || S.chaines.find((x) => x.id === "ch_" + sb.niche) || S.chaines.find((x) => x.base === sb.niche);
    if (!c || (S.chaine === c.id && S.niche === c.base)) return;
    S.chaine = c.id;
    S.opts.grade = c.grade || (INFO && INFO.presets[sb.preset] || {}).grade || S.opts.grade;
    S.opts.ovRefs = !!(c.opts || {}).refs; S.opts.ovQuotes = (c.opts || {}).quotes !== false;
    S.opts.subs = c.sub === "aucun" ? false : c.sub && c.sub !== "auto" ? true : undefined;
    S.opts.subKey = "auto"; S.opts.wave = !!(c.opts || {}).wave; S.opts.abo = !!(c.opts || {}).abo; S.opts.sfx = !!c.sfx;
    save();
    try { ["ovRefs", "ovQuotes"].forEach((k) => ($("#" + k).checked = S.opts[k] !== false)); renderGrades(); } catch (e) {}
  } catch (e) { console.warn(e); }
}
// appliquer les réglages d'une chaîne au studio
function chApply(c) {
  S.chaine = c.id;
  if (S.niche !== c.base) { S.inSpace = true; setNiche(c.base, true); }
  const P = INFO.presets;
  if (c.preset && P[c.preset] && P[c.preset].niche === c.base) S.preset = c.preset;
  else if (!P[S.preset] || P[S.preset].niche !== c.base) { const f = Object.entries(P).find(([, p]) => p.niche === c.base); if (f) S.preset = f[0]; }
  S.opts.grade = c.grade || (P[S.preset] || {}).grade || S.opts.grade;
  S.imgSrc = c.src.mine ? "mine" : c.src.youtube || c.src.archives || c.src.web ? "web" : "stock";
  S.rythmeTouched = true; $("#rythme").value = c.rythme; $("#rythme").oninput();
  S.opts.sfx = !!c.sfx; S.opts.wave = !!c.opts.wave; S.opts.abo = !!c.opts.abo;
  S.opts.ovRefs = !!c.opts.refs; S.opts.ovQuotes = c.opts.quotes !== false;
  S.opts.subs = c.sub === "aucun" ? false : c.sub && c.sub !== "auto" ? true : undefined;
  S.opts.subKey = "auto";
  S.curStyle = c.style || "";
  if (c.style && styleById(c.style)) { const f = styleById(c.style).fiche; if (f.grade) S.opts.grade = f.grade; if (f.rythme) { $("#rythme").value = f.rythme; $("#rythme").oninput(); }
    if (f.subs && c.base !== "football") { S.opts.subs = true; S.opts.subKey = f.sub || "auto"; S.opts.subPos = f.subpos && f.subpos !== "bas" ? f.subpos : ""; } else S.opts.subs = false; }
  if (c.voice) { S.vLast = S.vLast || {}; S.vLast[c.base] = c.voice; }
  if (c.tpl) { S.tplDef = S.tplDef || {}; S.tplDef[c.base] = c.tpl; }
  if (c.thumb) { S.thumbDef = S.thumbDef || {}; S.thumbDef[c.base] = c.thumb; }
  save();
  try { ["ovRefs", "ovQuotes"].forEach((k) => ($("#" + k).checked = S.opts[k] !== false)); } catch (e) {}
  try { renderMoods(); renderGrades(); setImgSrc && setImgSrc(S.imgSrc, true); } catch (e) {}
  applySpace();
}
function enterChaine(id) {
  const c = S.chaines.find((x) => x.id === id); if (!c) return;
  S.inSpace = true; chApply(c); save(); VIDF = c.id; go("videos");
}
function chColor(c) {
  const r = document.documentElement;
  // une seule couleur d'interface (bleu) : la couleur de la chaîne ne sert qu'à la repérer
  r.style.removeProperty("--accent"); r.style.removeProperty("--accentsoft");
  if (c && S.inSpace) r.style.setProperty("--chc", c.color); else r.style.removeProperty("--chc");
}
/* ---- formulaire Nouvelle chaîne / Régler ---- */
let CHF = null;
function openChForm(id) {
  chInit();
  const src = id ? S.chaines.find((c) => c.id === id) : null;
  CHF = src ? JSON.parse(JSON.stringify(src)) : Object.assign(chDefaults("general"), { id: "ch_" + Date.now().toString(36), _new: true, name: "" });
  $("#chName").dataset.bound = ""; go("chaine"); renderChForm();
}
function chPresets(base) { return Object.entries(INFO.presets).filter(([, p]) => p.niche === base); }
function renderChForm() {
  const c = CHF, isNew = !!c._new;
  // on garde ce qui est déjà tapé avant de redessiner
  if ($("#chName").dataset.bound) { c.name = $("#chName").value; c.sujet = $("#chSujet").value; c.consignes = $("#chCons").value; }
  $("#chName").dataset.bound = "1";
  $("#chTitle").textContent = isNew ? "Nouvelle chaîne" : "Régler « " + (c.name || "ma chaîne") + " »";
  $("#chSave").textContent = isNew ? "Créer la chaîne" : "Enregistrer";
  $("#chDel").classList.toggle("hidden", isNew || S.chaines.length < 2);
  $("#chName").value = c.name; $("#chSujet").value = c.sujet || ""; $("#chCons").value = c.consignes || "";
  $("#chColors").innerHTML = CH_COLORS.map((k) => `<button type="button" data-col="${k}" class="${k === c.color ? "on" : ""}" style="background:${k}" aria-label="Couleur"></button>`).join("");
  $$("#chColors [data-col]").forEach((b) => (b.onclick = () => { c.color = b.dataset.col; renderChForm(); }));
  $("#chType").innerHTML = Object.entries(CH_TYPES).filter(([k]) => INFO.niches[k]).map(([k, v]) => `<option value="${k}" ${k === c.base ? "selected" : ""}>${esc(v)}</option>`).join("");
  $("#chType").onchange = () => { $("#chName").dataset.bound = ""; const keep = { id: c.id, _new: c._new, style: c.style, name: $("#chName").value, sujet: $("#chSujet").value, consignes: $("#chCons").value, color: c.color, voice: c.voice };
    CHF = Object.assign(chDefaults($("#chType").value), keep, isNew ? { color: chDefaults($("#chType").value).color } : {}); renderChForm(); };
  const ps = chPresets(c.base);
  $("#chPreset").innerHTML = ps.map(([k, p]) => `<option value="${k}" ${k === c.preset ? "selected" : ""}>${esc(p.label)}</option>`).join("");
  if (!c.preset && ps[0]) c.preset = ps[0][0];
  $("#chPreset").onchange = () => { c.preset = $("#chPreset").value; const g = (INFO.presets[c.preset] || {}).grade; if (g) { c.grade = g; renderChForm(); } };
  const hasBrave = !!((S.keys || {}).brave);
  const SRC = { youtube: ["YouTube", "Extraits réels pour chaque plan. Pubs coupées, logos floutés."], archives: ["Archives libres", "Wikimedia Commons et Openverse : photos d'époque, portraits, cartes, documents."],
    stock: ["Banques gratuites", "Pixabay / Pexels : ambiances, paysages, gestes (clé gratuite)."], web: ["Tout le web", hasBrave ? "Brave Images, en dernier recours. Droits non vérifiés." : "Brave Images : ajoute ta clé Brave dans Réglages."],
    mine: ["Mes fichiers", "Tes photos et vidéos, reconnues par leur nom."] };
  $("#chSrc").innerHTML = Object.entries(SRC).map(([k, [t, d]]) => `<button type="button" class="src ${c.src[k] ? "on" : ""} ${k === "web" && !hasBrave ? "soon" : ""}" data-src="${k}" ${k === "web" && !hasBrave ? "disabled" : ""}><b>${t}<span class="ck"></span></b><small>${d}</small></button>`).join("");
  $$("#chSrc [data-src]").forEach((b) => (b.onclick = () => { c.src[b.dataset.src] = !c.src[b.dataset.src]; renderChForm(); }));
  const anyWeb = c.src.youtube || c.src.archives || c.src.stock || c.src.web;
  $("#chSrcNote").textContent = !anyWeb && !c.src.mine ? "Coche au moins une source." : c.src.mine && anyWeb ? "Avec « Mes fichiers » coché, la vidéo part de tes fichiers et liens (YouTube peut les compléter tout seul). Sans « Mes fichiers », Lumina cherche lui-même une image pour chaque plan dans les sources cochées." : anyWeb ? "Lumina cherche une image pour chaque plan, dans l'ordre le plus logique : YouTube pour une action, les archives pour une photo d'époque ou un portrait, les banques pour une ambiance." : "";
  const vs = MINE || [];
  $("#chVoice").innerHTML = `<option value="">La dernière voix utilisée</option>` + vs.map((v) => `<option value="${esc(v.id)}" ${v.id === c.voice ? "selected" : ""}>${esc(v.name)}</option>`).join("");
  $("#chVoice").onchange = () => (c.voice = $("#chVoice").value);
  const curSub = c.sub === "aucun" ? "Aucun" : ((SUB_STYLES.find((x) => x[0] === (c.sub && c.sub !== "auto" ? (c.sub.startsWith("s_") ? c.sub : "s_" + c.sub) : "auto")) || SUB_STYLES[0])[1]);
  $("#chSubs").innerHTML = `<div class="row gap" style="flex-wrap:wrap;align-items:center"><button type="button" class="btn ghost sm" id="chSubPick">🎨 ${esc(curSub)} ▸</button>
    <label class="switch" style="margin:0"><input type="checkbox" id="chSubOff" ${c.sub === "aucun" ? "checked" : ""}><i></i><span>Pas de sous-titres</span></label></div>`;
  $("#chSubPick").onclick = () => openSubGallery({ key: c.sub && !["auto", "aucun"].includes(c.sub) ? (c.sub.startsWith("s_") ? c.sub : "s_" + c.sub) : "auto" }, (cfg) => { c.sub = cfg.key === "auto" ? "auto" : cfg.key; renderChForm(); });
  $("#chSubOff").onchange = () => { c.sub = $("#chSubOff").checked ? "aucun" : "auto"; renderChForm(); };
  $("#chGrades").innerHTML = Object.entries(INFO.grades).map(([k, v]) => `<button type="button" data-g="${k}" class="${k === c.grade ? "on" : ""}">${esc(v.split(" (")[0])}</button>`).join("");
  $$("#chGrades [data-g]").forEach((b) => (b.onclick = () => { c.grade = b.dataset.g; renderChForm(); }));
  $("#chRythme").value = c.rythme; $("#chRythmeVal").textContent = String(c.rythme).replace(".", ",") + " s";
  $("#chRythme").oninput = () => { c.rythme = +$("#chRythme").value; $("#chRythmeVal").textContent = String(c.rythme).replace(".", ",") + " s"; };
  $("#chMusic").checked = !!c.music; $("#chMusic").onchange = () => (c.music = $("#chMusic").checked);
  $("#chSfx").checked = !!c.sfx; $("#chSfx").onchange = () => (c.sfx = $("#chSfx").checked);
  $("#chOpts").innerHTML = Object.entries(CH_OPTS).filter(([k]) => k !== "goals" || c.base === "football").map(([k, [t, d]]) => `<label class="tg"><span class="switch"><input type="checkbox" data-opt="${k}" ${c.opts[k] ? "checked" : ""}><i></i></span><span><b>${t}</b><small>${d}</small></span></label>`).join("");
  $$("#chOpts [data-opt]").forEach((i) => (i.onchange = () => (c.opts[i.dataset.opt] = i.checked)));
  const ts = (typeof tsOf === "function" ? tsOf(c.base) : []) || [], sc = (typeof scOf === "function" ? scOf(c.base) : []) || [];
  $("#chTpl").innerHTML = `<option value="">Aucun / celui par défaut</option>` + sc.map((t) => `<option value="${esc(t.id)}" ${t.id === c.tpl ? "selected" : ""}>${esc(t.nom || t.name || "Gabarit")}</option>`).join("");
  $("#chTpl").onchange = () => (c.tpl = $("#chTpl").value);
  $("#chThumb").innerHTML = `<option value="">Aucun / celui par défaut</option>` + ts.map((t) => `<option value="${esc(t.id)}" ${t.id === c.thumb ? "selected" : ""}>${esc((t.style || {}).nom || "Style")}</option>`).join("");
  $("#chThumb").onchange = () => (c.thumb = $("#chThumb").value);
  renderChStyles();
}
$("#chSave").onclick = () => {
  const c = CHF;
  c.name = $("#chName").value.trim(); c.sujet = $("#chSujet").value.trim(); c.consignes = $("#chCons").value.trim();
  if (!c.name) { $("#chName").focus(); return toast("Donne un nom à ta chaîne."); }
  if (!c.src.youtube && !c.src.stock && !c.src.mine && !c.src.archives && !c.src.web) return toast("Coche au moins une source d'images.");
  if (c._new) { delete c._new; c.created = Date.now(); S.chaines.push(c); }
  else S.chaines = S.chaines.map((x) => (x.id === c.id ? c : x));
  save();
  if (S.chaine === c.id && S.inSpace) chApply(c);
  toast(`Chaîne « ${c.name} » enregistrée ✓`); go("espaces");
};
$("#chCancel").onclick = () => go("espaces");
$("#chBack").onclick = () => go("espaces");
$("#chDel").onclick = () => {
  const b = $("#chDel");
  if (!b.dataset.sure) { b.dataset.sure = "1"; b.textContent = "Confirmer la suppression"; setTimeout(() => { delete b.dataset.sure; b.textContent = "Supprimer la chaîne"; }, 4000); return; }
  S.chaines = S.chaines.filter((x) => x.id !== CHF.id); if (S.chaine === CHF.id) S.chaine = null; save();
  toast("Chaîne supprimée. Ses vidéos restent dans « Reprendre »."); go("espaces");
};

function setNiche(n, quiet) {
  if (S.niche === n) return;
  S.niche = n; S.imgSrc = undefined;
  if (VG.loaded) setTimeout(loadGallery, 50);
  const first = Object.entries(INFO.presets).find(([, p]) => p.niche === n);
  if (first && (!INFO.presets[S.preset] || INFO.presets[S.preset].niche !== n)) { S.preset = first[0]; S.opts.grade = first[1].grade; }
  save(); renderNiches(); renderMoods(); renderGrades(); renderHome(); applySpace();
  if (!quiet) toast("Espace " + INFO.niches[n].label + " ✓", 1800);
}

/* ================= accueil ================= */
const TIPS = [
  "colle le texte de ta prière avec l'audio : les images suivent chaque passage, et c'est gratuit.",
  "dans le studio, la barre Espace lance la lecture et les flèches ← → passent d'un plan à l'autre.",
  "avant de publier, mets ta vidéo en « non répertoriée » quelques minutes pour vérifier qu'il n'y a pas de réclamation sur la musique.",
  "L'Espion te donne 15 idées de vidéos tirées d'une chaîne qui cartonne déjà.",
  "les plans de 10 à 12 secondes donnent une ambiance plus apaisante pour les prières du soir.",
];
function remember(sb, extra = {}) {
  if (!sb) return;
  const prev = (S.recent || []).find((r) => r.id === sb.id);
  S.recent = (S.recent || []).filter((r) => r.id !== sb.id);
  const first = (sb.scenes || []).find((x) => x.clip);
  S.recent.unshift(Object.assign({ niche: sb.niche || niche(), chaine: (prev && prev.chaine) || S.chaine || undefined, id: sb.id, title: sb.title || (INFO && INFO.presets[sb.preset] ? INFO.presets[sb.preset].label : "Ma vidéo"), preset: sb.preset, duration: sb.duration,
    thumb: first ? first.clip.thumb : "", done: !!sb.has_final, at: Date.now() }, extra));
  S.recent = S.recent.slice(0, 12); save();
}
function ago(t) { const m = Math.round((Date.now() - t) / 60000); if (m < 2) return "à l'instant"; if (m < 60) return `il y a ${m} min`; const h = Math.round(m / 60); if (h < 24) return `il y a ${h} h`; const d = Math.round(h / 24); return d === 1 ? "hier" : `il y a ${d} jours`; }
let showAll = false;
function renderHome() {
  const h = new Date().getHours(), name = (S.keys || {}).name || "";
  $("#hello").textContent = (h >= 18 || h < 4 ? "Bonsoir" : "Bonjour") + (name ? ", " + name : "");
  $("#heroNew").firstChild.textContent = niche() === "islam" ? "Créer une vidéo islamique " : niche() === "football" ? "Créer une vidéo foot " : niche() === "devperso" ? "Créer une vidéo de motivation " : niche() === "astro" ? "Créer une vidéo d'astrologie " : niche() === "cinema" ? "Créer un décryptage " : "Créer ma vidéo ";
  const nn = INFO && INFO.niches[niche()]; $("#hello").textContent = (h >= 18 || h < 4 ? "Bonsoir" : "Bonjour") + (name ? " " + name : "") + (nn ? " · espace " + nn.label : "");
  $("#tileNew span:last-child").textContent = { football: "Ta voix + tes images et liens, montés au rythme du match", islam: "Ta voix + des images apaisantes et respectueuses", devperso: "Ta voix + des images inspirantes, sous-titres et onde sonore", astro: "Ta voix + des images cosmiques, chiffres et signes en grand", cinema: "Ta voix + les vraies images du film ou de la série, montées comme un décryptage", christianisme: "Ta voix + des images apaisantes, montées pour toi" }[niche()] || "";
  if (niche() === "cinema") { $("#heroSub").innerHTML = "Dépose ta voix off&#8239;: Lumina cherche les vraies images du film ou de la série dont tu parles (bandes-annonces, scènes, personnages), affiche en grand les détails et les chiffres que tu cites, ajoute les sous-titres, puis monte tout."; } else
  if (niche() === "astro") { $("#heroSub").innerHTML = "Dépose ta voix off&#8239;: Lumina choisit des images cosmiques (étoiles, lune, galaxies), affiche en grand les chiffres et les signes que tu cites, ajoute les sous-titres, puis monte tout."; } else
  if (niche() === "devperso" || niche() === "islam") { $("#heroSub").innerHTML = niche() === "devperso" ? "Dépose ta voix off&#8239;: Lumina choisit des images inspirantes, ajoute les sous-titres, l'onde sonore et le bouton S'abonner, puis monte tout. Sur ton ordinateur, gratuitement." : "Dépose ton rappel ou ton invocation&#8239;: Lumina choisit des images respectueuses, monte, étalonne et affiche les versets. Sur ton ordinateur, gratuitement."; } else
  $("#heroSub").innerHTML = niche() === "football" ? "Donne tes photos, vidéos et liens&#8239;: Lumina choisit les meilleurs moments, les place sur ta voix et monte une vidéo propre. Sur ton ordinateur, gratuitement." : "Dépose ta prière ou ton commentaire&#8239;: Lumina choisit les images, monte, étalonne et affiche les versets. Le montage se fait sur ton ordinateur, gratuitement.";
  $("#tileNew b").textContent = niche() === "islam" ? "Nouvelle vidéo islamique" : niche() === "football" ? "Nouvelle vidéo foot" : niche() === "devperso" ? "Nouvelle vidéo de motivation" : niche() === "astro" ? "Nouvelle vidéo d'astrologie" : niche() === "cinema" ? "Nouveau décryptage" : "Nouvelle vidéo de prière";
  { const c = chaine();
    if (c && c.base === niche()) {
      $("#hello").textContent = (h >= 18 || h < 4 ? "Bonsoir" : "Bonjour") + (name ? " " + name : "") + " · chaîne " + c.name;
      if (niche() === "general") { $("#heroNew").firstChild.textContent = "Créer une vidéo "; $("#tileNew b").textContent = "Nouvelle vidéo"; $("#tileNew span:last-child").textContent = "Ta voix + des images trouvées pour chaque passage";
        $("#heroSub").innerHTML = "Dépose ta voix off&#8239;: Lumina cherche les images qui vont avec chaque passage, ajoute sous-titres et animations, puis monte tout. Sur ton ordinateur, gratuitement."; }
    } }
  if (typeof s2Texts === "function") s2Texts();
  $("#tipText").innerHTML = "<b>Astuce :</b> " + esc(TIPS[Math.floor(Date.now() / 3.6e6) % TIPS.length]);
  const rec = (S.recent || []).filter((r) => (r.niche || "christianisme") === niche());
  $("#heroResume").classList.toggle("hidden", !rec.length);
  $("#allRecent").classList.toggle("hidden", rec.length <= 3);
  $("#allRecent").textContent = showAll ? "Voir moins" : "Tout voir";
  const list = showAll ? rec : rec.slice(0, 3);
  $("#recent").innerHTML = list.length ? list.map((r) => { const a = ART[r.preset] || ART.matin;
    return `<button class="rcard" data-open="${r.id}"><span class="art" style="background:${a.bg}">${r.thumb ? `<img src="${esc(r.thumb)}" alt="" loading="lazy" onerror="this.remove()">` : `<span class="s" style="background:${a.sun};left:${a.x}"></span><span class="g" style="background:${a.g}"></span>`}<span class="st ${r.done ? "ok" : ""}">${r.done ? "Prête" : "Storyboard"}</span></span><b>${esc(r.title)}</b><small>${fmt(r.duration)} · ${ago(r.at)}</small></button>`; }).join("")
    : `<div class="noproj">Tes vidéos ${niche() === "islam" ? "islamiques" : niche() === "football" ? "foot" : niche() === "devperso" ? "de motivation" : niche() === "astro" ? "d'astrologie" : niche() === "cinema" ? "films et séries" : "de prière"} apparaîtront ici.</div>`;
  $$("[data-open]").forEach((b) => (b.onclick = () => openProject(b.dataset.open)));
}
$("#allRecent").onclick = () => { showAll = !showAll; renderHome(); };
function newVideo() {
  S.project = null; S.reuse = null; SB = null; S.screen = "s1"; studioReady = true;
  // nouvelle vidéo = page vierge : infos, script, voix, idées de séquences et titre de la vidéo précédente sont effacés
  // (la vidéo précédente garde tout : on la retrouve dans « Reprendre »)
  S.wrInfos = ""; S.wrScript = ""; S.shots = null; S.voiceProject = null; S.voiceDur = 0;
  ["#wrInfos", "#wrScript", "#scriptText", "#ttsText", "#projTitle", "#resLink", "#altQuery"].forEach((q) => { const el = $(q); if (el) el.value = ""; });
  try { $("#wrOut").classList.add("hidden"); $("#wrCount").textContent = ""; $("#wrJob").innerHTML = ""; $("#ttsCount").textContent = ""; } catch (e) {}
  try { $("#voiceOk").classList.add("hidden"); $("#voicePlayer").removeAttribute("src"); $("#voiceJob").innerHTML = ""; } catch (e) {}
  audioFile = null; audioParts = []; audioDur = 0;
  try { drop.classList.remove("has"); $("#partsBox").classList.add("hidden"); $("#shotList").innerHTML = ""; $("#shotJob").innerHTML = ""; } catch (e) {}
  try { $("#audioName").textContent = "Dépose ton audio ici"; $("#audioMeta").textContent = "ou clique pour le choisir · tu peux aussi mettre toutes ses parties d'un coup";
    const up = $("#uploadPlayer"); up.pause(); up.removeAttribute("src"); up.classList.add("hidden"); $("#audioFile").value = ""; } catch (e) {}
  save();
  // nouvelle vidéo = ressources vierges (celles de l'ancienne vidéo restent rangées avec elle)
  resRestoring = true; LuminaRes.restore({ items: [] }, true); resRestoring = false;
  clearTimeout(resSaveT); dbPut("res", { id: "draft", at: Date.now(), items: [], files: [] });
  go("studio"); screen("s1");
}
$("#heroNew").onclick = newVideo; $("#tileNew").onclick = newVideo;
$("#heroResume").onclick = () => { const r = (S.recent || []).find((x) => (x.niche || "christianisme") === niche()); if (r) openProject(r.id); };
async function openProject(id) {
  S.project = id; S.screen = "s3"; save(); studioReady = true; go("studio");
  await openStudio(id);

}
let studioReady = false;
async function enterStudio() {
  if (studioReady) return; studioReady = true;
  const wanted = S.screen;
  if (SB && S.project === SB.id && (wanted === "s3" || wanted === "s4")) return screen(wanted);
  screen("s1");
}

/* ================= mode sombre ================= */
function setThemeIcon() {
  const dark = document.documentElement.dataset.theme === "dark";
  $("#themeIc").innerHTML = dark ? `<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>` : `<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>`;
  $("#themeBtn").setAttribute("aria-label", dark ? "Passer en mode clair" : "Passer en mode sombre");
  const m = document.querySelector('meta[name=theme-color]'); if (m) m.content = dark ? "#0E0E11" : "#F7F7F5";
}
$("#themeBtn").onclick = () => {
  const n = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = n;
  try { localStorage.setItem("lumina_theme", n); } catch (e) {}
  setThemeIcon(); toast(n === "dark" ? "Mode sombre" : "Mode clair", 1200);
};
setThemeIcon();

/* ================= clés ================= */
async function loadInfo() {
  try { INFO = await api("/api/info"); } catch (e) { toast(e.message, 5000); return; }
  if (INFO.password) $("#pwRow").classList.remove("hidden");
  let n = 0;
  for (const k of ["pexels", "pixabay", "groq", "minimax", "ai33", "eleven", "supadata", "gemini", "claude"]) { const p = $("#st-" + k); const ok = INFO.keys[k]; n += ok ? 1 : 0; if (!/marche|refusée/.test(p.textContent)) { p.textContent = ok ? "enregistrée" : (["pexels", "ai33", "eleven", "supadata", "gemini", "claude"].includes(k) ? "facultative" : "manquante"); p.classList.toggle("ok", ok); } }
  const chip = $("#keysChip"), vid = INFO.keys.pexels || INFO.keys.pixabay;
  chip.classList.toggle("ok", vid && INFO.keys.groq); chip.classList.toggle("miss", !(vid && INFO.keys.groq));
  chip.querySelector("span").textContent = vid && INFO.keys.groq ? `${n} clé${n > 1 ? "s" : ""} prête${n > 1 ? "s" : ""}` : `Clés : ${n}/3`;
  if (S.preset && INFO.presets[S.preset]) S.niche = S.niche || INFO.presets[S.preset].niche;
  renderNiches(); renderMoods(); renderGrades(); renderProviders();
  if (document.body.classList.contains("launcher") || $("#v-espaces").classList.contains("on")) renderSpaces();
}
function fillKeys() {
  const k = S.keys || {};
  $("#k-pexels").value = k.pexels || ""; $("#k-pixabay").value = k.pixabay || ""; $("#k-groq").value = k.groq || "";
  $("#k-minimax").value = k.minimax || ""; $("#k-minimax-base").value = k.minimaxBase || "https://api.minimax.io"; $("#k-pw").value = k.pw || ""; $("#k-name").value = k.name || ""; $("#k-ai33").value = k.ai33 || ""; $("#k-eleven").value = k.eleven || ""; $("#k-supadata").value = k.supadata || ""; $("#k-gemini").value = k.gemini || ""; $("#k-brave").value = k.brave || ""; $("#k-claude").value = k.claude || "";
}
$("#saveKeys").onclick = async () => {
  const clean = (v) => v.trim().replace(/^.*key=/, "").replace(/&.*$/, "").trim();
  S.keys = { pexels: clean($("#k-pexels").value), pixabay: clean($("#k-pixabay").value), groq: $("#k-groq").value.trim(), minimax: $("#k-minimax").value.trim(), minimaxBase: $("#k-minimax-base").value, pw: $("#k-pw").value, name: $("#k-name").value.trim(), ai33: $("#k-ai33").value.trim(), eleven: $("#k-eleven").value.trim(), supadata: $("#k-supadata").value.trim(), gemini: $("#k-gemini").value.trim(), brave: $("#k-brave").value.trim(), claude: $("#k-claude").value.trim() };
  save(); fillKeys();
  const btn = $("#saveKeys"); btn.disabled = true; btn.textContent = "Vérification…";
  $("#savedMsg").textContent = "Enregistré dans ce navigateur ✓ Je vérifie tes clés…";
  for (const k of ["pexels", "pixabay", "groq", "minimax", "ai33", "eleven", "supadata", "gemini", "claude"]) { const p = $("#st-" + k); if (S.keys[k]) { p.textContent = "vérification…"; p.className = "pill"; } }
  try {
    const r = await api("/api/check-keys", { body: {} });
    let ok = 0, bad = 0;
    for (const k of ["pexels", "pixabay", "groq", "minimax", "ai33", "eleven", "supadata", "gemini", "claude"]) {
      const p = $("#st-" + k), x = r[k] || {};
      p.textContent = x.ok === null ? (["pexels", "ai33", "eleven", "supadata", "gemini", "claude"].includes(k) ? "facultative" : "manquante") : x.ok ? "marche ✓" : "refusée ✗";
      p.className = "pill" + (x.ok ? " ok" : x.ok === false ? " bad" : "");
      p.title = x.msg || "";
      if (x.ok) ok++; if (x.ok === false) bad++;
    }
    const det = ["pixabay", "groq", "minimax", "ai33", "eleven", "pexels", "supadata", "gemini"].filter((k) => r[k] && r[k].ok !== null).map((k) => `${k[0].toUpperCase() + k.slice(1)} : ${r[k].msg}`).join(" · ");
    $("#savedMsg").textContent = det || "Aucune clé à vérifier.";
    toast(bad ? `${bad} clé(s) refusée(s) : regarde le détail sous le bouton` : `${ok} clé(s) vérifiée(s) ✓`, 4000);
    await loadInfo();
  } catch (e) { $("#savedMsg").textContent = "Clés enregistrées, mais la vérification a échoué : " + e.message; }
  btn.disabled = false; btn.textContent = "Enregistrer et vérifier";
};

/* ================= petites tâches (Espion, Adapter, Voix) ================= */
function track(jobId, box, { slot, onDone, onError } = {}) {
  if (slot) { S.jobs[slot] = jobId; save(); }
  box.innerHTML = `<div class="job"><div class="jm"><span class="m">Démarrage…</span><span><b class="p">0 %</b> <button class="cancel">annuler</button></span></div><div class="pbar"><i></i></div></div>`;
  const el = box.firstElementChild;
  el.querySelector(".cancel").onclick = () => api(`/api/job/${jobId}/cancel`, { body: {} }).catch(() => {});
  return poll(jobId, (j) => {
    el.querySelector(".m").textContent = j.message; el.querySelector(".p").textContent = Math.round(j.progress * 100) + " %";
    el.querySelector(".pbar i").style.width = (j.progress * 100).toFixed(1) + "%";
  }).then((j) => {
    if (slot) { delete S.jobs[slot]; save(); }
    if (j && j.status === "termine") { box.innerHTML = ""; onDone && onDone(j.result, j); return j.result; }
    el.classList.add("err"); el.innerHTML = esc(j ? (j.error || "Annulé") : "La tâche a été perdue (le serveur a redémarré). Relance-la.");
    onError && onError(); return null;
  });
}
function poll(jobId, onTick, onNet) {
  let fails = 0;
  return new Promise((resolve) => {
    const tick = async () => {
      let j;
      try { j = await api(`/api/job/${jobId}`, { raw: true }); if (fails && onNet) onNet(""); fails = 0; }
      catch (e) {
        // tâche inconnue du serveur (il a redémarré) : on s'arrête ; sinon c'est internet qui coupe : on attend, sans limite
        if (/introuvable/i.test(e.message)) return resolve(null);
        fails++;
        if (onNet) onNet(navigator.onLine ? "Connexion instable… je réessaie, ton travail continue sur le serveur." : "Connexion internet perdue… rien n'est perdu : ça reprend tout seul dès qu'elle revient.");
        if (!navigator.onLine) { await new Promise((r) => { const f = () => { window.removeEventListener("online", f); r(); }; window.addEventListener("online", f); setTimeout(f, 20000); }); return tick(); }
        return setTimeout(tick, Math.min(20000, 3000 * fails));
      }
      onTick(j);
      if (j.status === "en_cours") return setTimeout(tick, 2000);
      resolve(j);
    };
    tick();
  });
}

/* ================= écran d'attente ================= */
const WAIT = {
  prep: { title: "Lumina prépare ton storyboard", steps: [["Lecture de l'audio", 0], ["Calage du texte sur la voix", 0.03], ["L'IA choisit les images", 0.14], ["Recherche des vidéos", 0.32]] },
  render: { title: "Montage de ta vidéo", steps: [["Téléchargement et montage des plans", 0], ["Assemblage des scènes", 0.9], ["Mixage de la voix et de la musique", 0.93], ["Finalisation du MP4", 0.98]] },
};
async function waitScreen(kind, jobId) {
  const W = WAIT[kind];
  S.jobs[kind] = jobId; save();
  screen("wait", kind);
  const box = $(".waitbox"); box.classList.remove("err");
  $("#waitTitle").textContent = W.title; $("#waitMsg").textContent = "Démarrage…";
  $("#waitBar").style.width = "0"; $("#waitPct").textContent = "0 %";
  $("#waitNote").textContent = kind === "render" ? "Tu peux fermer cette page : la progression reprend quand tu reviens. Sur le serveur gratuit, garde-la ouverte." : "Ça prend en général 1 à 3 minutes.";
  $("#waitSteps").innerHTML = W.steps.map(([t]) => `<li>${esc(t)}</li>`).join("");
  $("#waitLog").classList.add("hidden"); $("#waitLog").innerHTML = "";
  if (kind === "prep" && imgSrc() === "web") $("#waitNote").textContent = "Lumina cherche une image pour chaque plan : compte 20 à 60 minutes selon la durée. Tu peux laisser la page ouverte et faire autre chose.";
  $("#waitCancel").classList.remove("hidden");
  $("#waitCancel").onclick = () => api(`/api/job/${jobId}/cancel`, { body: {} }).catch(() => {});
  const j = await poll(jobId, (j) => {
    $("#waitMsg").textContent = j.message; $("#waitBar").style.width = (j.progress * 100).toFixed(1) + "%"; $("#waitPct").textContent = Math.round(j.progress * 100) + " %";
    if (j.log && j.log.length) { const L = $("#waitLog"); L.classList.remove("hidden"); L.innerHTML = j.log.slice(-14).map((x) => `<div>${esc(x)}</div>`).join(""); L.scrollTop = L.scrollHeight; }
    const lis = $$("#waitSteps li");
    W.steps.forEach(([, th], i) => { const next = (W.steps[i + 1] || [0, 2])[1]; lis[i].className = j.progress >= next ? "done" : j.progress >= th ? "cur" : ""; });
  }, (m) => { if (m) $("#waitMsg").textContent = m; });
  if (j && j.status === "termine") { delete S.jobs[kind]; save(); return j.result; }
  if (!j && kind === "prep" && S.project) {
    // le serveur a perdu la tâche (redémarrage) : on propose de continuer là où on en était
    box.classList.add("err");
    $("#waitTitle").textContent = "La préparation s'est interrompue";
    $("#waitMsg").textContent = "Rien n'est perdu : ce qui est déjà trouvé est gardé. Clique sur Continuer pour reprendre là où elle s'est arrêtée.";
    $("#waitCancel").classList.add("hidden");
    $("#waitSteps").innerHTML = `<li style="justify-content:center;gap:10px"><button class="btn dark" id="waitGo">Continuer</button><button class="btn ghost" id="waitBack">Revenir</button></li>`;
    $("#waitBack").onclick = () => { delete S.jobs[kind]; save(); screen("s2"); };
    return await new Promise((res) => {
      $("#waitGo").onclick = async () => {
        try { const d = await api(`/api/project/${S.project}/resume`, { body: {} }); res(S.liveJob ? await liveScreen(d.job) : await waitScreen("prep", d.job)); }
        catch (e) { toast(e.message.includes("introuvable") ? "Le serveur a perdu ce projet : relance la préparation depuis « Nouvelle vidéo » (ta voix est gardée dans « Mes audios gardés »)." : e.message, 7000); delete S.jobs[kind]; save(); screen("s2"); res(null); }
      };
    });
  }
  delete S.jobs[kind]; save();
  box.classList.add("err");
  $("#waitTitle").textContent = j && j.status === "annule" ? "Annulé" : "Oups, ça n'a pas marché";
  $("#waitMsg").textContent = j ? (j.error || "Annulé") : "La tâche a été perdue (le serveur a redémarré). Relance-la.";
  $("#waitCancel").classList.add("hidden");
  $("#waitSteps").innerHTML = `<li style="justify-content:center"><button class="btn dark" id="waitBack">Revenir</button></li>`;
  $("#waitBack").onclick = () => screen(kind === "render" ? "s3" : "s2");
  return null;
}

/* ================= timeline multipiste : plans, animations, sous-titres, voix, musique, bruitages ================= */
const MTL = { pps: 12 };
const SFX_IC = { whoosh: "〰", impact: "💥", pop: "•", riser: "↗", swell: "∿" };
function mtlX(t) { return t * MTL.pps; }
function drawMtl() {
  if (!SB || !$("#mtl")) return;
  const d = SB.duration || 1, W = Math.max($("#mtlScroll").clientWidth, Math.ceil(d * MTL.pps)), inner = $("#mtlInner");
  inner.style.width = W + "px";
  // règle
  const step = MTL.pps >= 30 ? 5 : MTL.pps >= 14 ? 10 : MTL.pps >= 7 ? 30 : 60;
  let r = ""; for (let t = 0; t <= d; t += step) r += `<i style="left:${mtlX(t)}px"></i><span style="left:${mtlX(t)}px">${fmt(t)}</span>`;
  $("#mtlRuler").innerHTML = r;
  // plans (largeur = durée)
  $("#mtlPlans").innerHTML = SB.scenes.map((s, k) => `<div class="bl ${k === cur ? "on" : ""}" data-k="${k}" title="${esc((s.clip && (s.clip.d || s.clip.name)) || "")}" style="left:${mtlX(s.start)}px;width:${Math.max(2, mtlX(s.end - s.start) - 1)}px;${s.clip && s.clip.thumb ? `background-image:url('${esc(s.clip.thumb)}')` : ""}">${MTL.pps * (s.end - s.start) >= 22 ? `<b>${k + 1}</b>` : ""}</div>`).join("")
    + (MTL.pps >= 6 ? SB.scenes.slice(0, -1).map((s, k) => `<span class="cut" data-k="${k}" style="left:${mtlX(SB.scenes[k + 1].start)}px" title="Tire pour allonger ou raccourcir les plans ${k + 1} et ${k + 2}"></span>`).join("") : "");
  // animations et textes à l'écran (clic : activer / désactiver)
  const KLB = { profil: "Fiche joueur", transfert: "Transfert", duel: "Duel", classement: "Classement", frise: "Frise", tactique: "Tactique", fiche: "Fiche du match", g_carte: "Carte", g_date: "Date", g_chiffre: "Chiffre", g_icones: "Icônes", g_egal: "Égal", g_courbe: "Courbe", ref: "Verset", quote: "Citation", cle: "Phrase-clé", pile: "Stats", contexte: "Explication", intro: "Titre", outro: "Fin", abo: "S'abonner" };
  const ovs = (SB.overlays || []).concat(aboOverlays(activeOverlays0()));
  $("#mtlOv").innerHTML = ovs.map((o) => `<div class="bl ${o.on === false ? "off" : ""} ${o.kind && o.kind.startsWith("g_") ? (LuminaLocal.HIDE_SUBS.has(o.kind) ? "full" : "g") : ""}" data-ov="${esc(o.id || "")}" title="${esc((KLB[o.kind] || o.kind) + " · " + (o.title || ""))}" style="left:${mtlX(o.t)}px;width:${Math.max(4, mtlX(o.dur))}px">${esc(KLB[o.kind] || o.kind)}${o.title ? " · " + esc(o.title) : ""}</div>`).join("");
  // sous-titres
  const pages = subsOn() && WORDS.pid === SB.id && WORDS.pages ? WORDS.pages : [];
  $("#mtlSubs").innerHTML = pages.map((p) => `<div class="bl" style="left:${mtlX(p.s)}px;width:${Math.max(3, mtlX(p.e - p.s) - 1)}px" title="${esc(p.w.map((x) => x.w).join(" "))}">${MTL.pps >= 20 ? esc(p.w.map((x) => x.w).join(" ")) : ""}</div>`).join("") || (subsOn() ? `<span class="meta" style="position:absolute;left:8px;top:12px;font-size:11px">calage des mots…</span>` : `<span class="meta" style="position:absolute;left:8px;top:12px;font-size:11px">sous-titres désactivés</span>`);
  // voix : forme d'onde
  const cv = $("#mtlWave"), dpr = Math.min(2, window.devicePixelRatio || 1);
  cv.style.width = W + "px"; cv.width = Math.min(16000, Math.round(W * dpr)); cv.height = Math.max(20, ($("#mtlVoice").clientHeight || 40)) * dpr;
  const x = cv.getContext("2d"); x.clearRect(0, 0, cv.width, cv.height); x.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--accent") || "#4C74FF";
  const P = PEAKS.length ? PEAKS : [], n = cv.width;
  const pxs = cv.width / W;  // pixels du canevas par pixel affiché
  for (let i = 0; i < n; i += 2) { const tt = i / pxs / MTL.pps; if (tt > d) break; const v = P.length ? P[Math.min(P.length - 1, Math.floor((tt / d) * P.length))] : 0.3; const h = Math.max(1, v * cv.height * 0.9); x.fillRect(i, (cv.height - h) / 2, 1.4, h); }
  // musique
  const mus = musicNow(), mt = MUSICS.find((t) => t.id === mus);
  $("#mtlMusic").innerHTML = mus ? `<div class="bl" style="left:0;width:${mtlX(d)}px">♪ ${esc(mt ? mt.name : "Musique")} · niveau ${mvolLabel(S.opts.mvol).toLowerCase()} · s'efface sous la voix</div>` : `<span class="meta" style="position:absolute;left:8px;top:12px;font-size:11px">${noMusic() ? "pas de musique pour cette chaîne" : "aucune musique choisie"}</span>`;
  // bruitages
  const ev = sfxOn() ? sfxEvents(SB, activeOverlays()) : [];
  $("#mtlSfx").innerHTML = ev.map((e) => `<span class="mk" style="left:${mtlX(e.t)}px" title="${e.k} · ${fmt(e.t)}">${SFX_IC[e.k] || "•"}</span>`).join("") || `<span class="meta" style="position:absolute;left:8px;top:12px;font-size:11px">${sfxOn() ? "aucun bruitage" : "bruitages désactivés"}</span>`;
  $("#mtlInfo").textContent = `${SB.scenes.length} plans · ${ovs.filter((o) => o.on !== false).length} animations · ${ev.length} bruitages`;
  mtlHead();
}
function mtlHead() {
  if (!SB || !$("#mtlPh")) return;
  const t = au.currentTime || 0, x = mtlX(t), sc = $("#mtlScroll");
  $("#mtlPh").style.left = x + "px";
  if (!au.paused && (x < sc.scrollLeft + 40 || x > sc.scrollLeft + sc.clientWidth - 60)) sc.scrollLeft = x - sc.clientWidth * 0.3;
  $$("#mtlPlans .bl").forEach((b) => b.classList.toggle("on", +b.dataset.k === cur));
}
$("#mtlZoom").oninput = () => { const sc = $("#mtlScroll"), mid = (sc.scrollLeft + sc.clientWidth / 2) / MTL.pps; MTL.pps = +$("#mtlZoom").value; drawMtl(); sc.scrollLeft = mid * MTL.pps - sc.clientWidth / 2; };
$("#mtlInner").addEventListener("click", (e) => {
  if (e.target.closest(".cut")) return;
  const ov = e.target.closest("[data-ov]");
  if (ov && ov.dataset.ov) {
    const id = ov.dataset.ov, o = (SB.overlays || []).find((x) => x.id === id);
    if (o) api(`/api/project/${SB.id}/overlay`, { body: { id, on: o.on === false } }).then((r) => { SB.overlays = r.overlays; drawMtl(); drawOv(); drawOvList(); backupSoon(SB.id); toast(o.on === false ? "Animation activée ✓" : "Animation retirée", 1500); }).catch((er) => toast(er.message));
    return;
  }
  const r = $("#mtlInner").getBoundingClientRect(), t = Math.max(0, Math.min(SB.duration, (e.clientX - r.left) / MTL.pps));
  au.currentTime = t; updateTime();
  const pb = e.target.closest("#mtlPlans .bl"); if (pb) selectScene(+pb.dataset.k, true);
});

/* ---- passages vidéo préparés en avance (YouTube, images) : l'export file ensuite ---- */
let WARM_PID = null;
async function warmWatch(pid) {
  if (!SB || SB.mode !== "web" || WARM_PID === pid) return;
  WARM_PID = pid;
  const base = $("#stMeta").textContent;
  try { await api(`/api/project/${pid}/warm`, { body: {} }); } catch (e) { WARM_PID = null; return; }
  while (WARM_PID === pid && SB && SB.id === pid) {
    let w = {}; try { w = await api(`/api/project/${pid}/warm`); } catch (e) {}
    if (!w.total) break;
    const ok = w.done || 0, all = w.total;
    $("#stMeta").textContent = base + (w.running ? ` · passages vidéo prêts : ${ok} / ${all}` : ` · passages vidéo prêts ✓${w.fail ? ` (${w.fail} à remplacer)` : ""}`);
    if (!w.running) break;
    await new Promise((r) => setTimeout(r, 4000));
  }
}
/* ---- panneau de droite en onglets ---- */
const SD_TABS = [["plan", "Plan"], ["textes", "Textes"], ["image", "Image"], ["audio", "Audio"], ["export", "Export"]];
function sdTabsInit() {
  const side = $("#v-studio .side"); if (!side) return;
  const blocks = $$(".sblock", side);
  const map = ["plan", "textes", "image", "image", "audio", "audio", "export"];
  blocks.forEach((b, i) => { if (!b.dataset.tab) b.dataset.tab = map[i] || "export"; });
  if (!$(".sdtabs", side)) { side.insertAdjacentHTML("afterbegin", `<div class="sdtabs">${SD_TABS.map(([k, l]) => `<button type="button" data-t="${k}">${l}</button>`).join("")}</div>`);
    $$(".sdtabs button", side).forEach((b) => (b.onclick = () => { S.sdTab = b.dataset.t; save(); sdTabsInit(); })); }
  const t = S.sdTab || "plan";
  $$(".sdtabs button", side).forEach((b) => b.classList.toggle("on", b.dataset.t === t));
  blocks.forEach((b) => b.classList.toggle("tabhide", b.dataset.tab !== t));
}
/* ---- timeline : taille, zoom, molette, coupes ---- */
function mtlSize(h) {
  if (h) S.mtlH = Math.round(h);
  const H = Math.max(190, Math.min(Math.round(window.innerHeight * 0.7), S.mtlH || 310));
  document.documentElement.style.setProperty("--mtlh", H + "px");
  const tk = Math.max(0.75, Math.min(2.2, (H - 90) / 250));
  $("#mtl").style.setProperty("--tk", tk.toFixed(3));
}
(() => {
  const g = $("#mtlGrip"); if (!g) return;
  g.addEventListener("pointerdown", (e) => {
    e.preventDefault(); g.setPointerCapture(e.pointerId);
    const y0 = e.clientY, h0 = $("#mtl").getBoundingClientRect().height;
    const mv = (ev) => { mtlSize(h0 + (y0 - ev.clientY)); };
    const up = () => { g.removeEventListener("pointermove", mv); g.removeEventListener("pointerup", up); save(); drawMtl(); };
    g.addEventListener("pointermove", mv); g.addEventListener("pointerup", up);
  });
  $("#mtlBig").onclick = () => { const big = (S.mtlH || 310) < window.innerHeight * 0.55; mtlSize(big ? window.innerHeight * 0.68 : 310); save(); drawMtl(); };
  const zoomTo = (pps) => { const sc = $("#mtlScroll"), mid = (sc.scrollLeft + sc.clientWidth / 2) / MTL.pps; MTL.pps = Math.max(+$("#mtlZoom").min, Math.min(+$("#mtlZoom").max, pps)); $("#mtlZoom").value = MTL.pps; drawMtl(); sc.scrollLeft = mid * MTL.pps - sc.clientWidth / 2; };
  $("#mtlIn").onclick = () => zoomTo(MTL.pps * 1.5);
  $("#mtlOut").onclick = () => zoomTo(MTL.pps / 1.5);
  $("#mtlFit").onclick = () => { if (!SB) return; const sc = $("#mtlScroll"); MTL.pps = Math.max(0.5, (sc.clientWidth - 20) / (SB.duration || 1)); $("#mtlZoom").value = Math.max(+$("#mtlZoom").min, MTL.pps); drawMtl(); sc.scrollLeft = 0; };
  $("#mtlScroll").addEventListener("wheel", (e) => { if (!(e.ctrlKey || e.metaKey)) return; e.preventDefault(); zoomTo(MTL.pps * (e.deltaY < 0 ? 1.18 : 1 / 1.18)); }, { passive: false });
  // allonger / raccourcir un plan : on tire la coupe entre deux plans
  $("#mtlPlans").addEventListener("pointerdown", (e) => {
    const c = e.target.closest(".cut"); if (!c || !SB) return;
    e.preventDefault(); e.stopPropagation(); c.setPointerCapture(e.pointerId); c.classList.add("drag");
    const k = +c.dataset.k, a = SB.scenes[k], b = SB.scenes[k + 1]; if (!a || !b) return;
    const lo = a.start + 0.8, hi = b.end - 0.8, x0 = e.clientX, t0 = b.start;
    let t = t0;
    const mv = (ev) => { t = Math.max(lo, Math.min(hi, t0 + (ev.clientX - x0) / MTL.pps)); c.style.left = mtlX(t) + "px";
      const ba = $(`#mtlPlans .bl[data-k="${k}"]`), bb = $(`#mtlPlans .bl[data-k="${k + 1}"]`);
      if (ba) ba.style.width = Math.max(2, mtlX(t - a.start) - 1) + "px"; if (bb) { bb.style.left = mtlX(t) + "px"; bb.style.width = Math.max(2, mtlX(b.end - t) - 1) + "px"; } };
    const up = async () => {
      c.removeEventListener("pointermove", mv); c.removeEventListener("pointerup", up); c.classList.remove("drag");
      if (Math.abs(t - t0) < 0.05) return drawMtl();
      const prev = [a.end, b.start];
      MTL.undo.push({ k, t: t0 }); MTL.redo = [];
      try { await mtlCut(k, t); } catch (er) { a.end = prev[0]; b.start = prev[1]; drawMtl(); toast(er.message); }
    };
    c.addEventListener("pointermove", mv); c.addEventListener("pointerup", up);
  });
})();
MTL.undo = []; MTL.redo = [];
window.addEventListener("resize", () => { if (S.screen === "s3") { mtlSize(); drawMtl(); } });
async function mtlCut(k, t) {
  const a = SB.scenes[k], b = SB.scenes[k + 1];
  const r = await api(`/api/project/${SB.id}/cut`, { body: { i: a.i, t } });
  SB.scenes[k] = r.a; SB.scenes[k + 1] = r.b; SB.has_final = false;
  drawMtl(); drawStrip(); backupSoon(SB.id);
  toast(`Plan ${k + 1} : ${(r.a.end - r.a.start).toFixed(1).replace(".", ",")} s · plan ${k + 2} : ${(r.b.end - r.b.start).toFixed(1).replace(".", ",")} s`, 1800);
}
document.addEventListener("keydown", async (e) => {
  if (!(e.ctrlKey || e.metaKey) || !SB || S.screen !== "s3" || /input|textarea|select/i.test((e.target.tagName || ""))) return;
  const k = e.key.toLowerCase(), redo = k === "y" || (k === "z" && e.shiftKey);
  if (k !== "z" && k !== "y") return;
  const from = redo ? MTL.redo : MTL.undo, to = redo ? MTL.undo : MTL.redo, op = from.pop(); if (!op) return;
  e.preventDefault();
  const sc = SB.scenes[op.k + 1]; if (!sc) return;
  to.push({ k: op.k, t: sc.start });
  try { await mtlCut(op.k, op.t); } catch (er) { toast(er.message); }
});

/* ================= styles de montage (copiés sur des vidéos que tu aimes) ================= */
function stylesOf(chId) { return (S.styles || []).filter((x) => x.chaine === chId); }
function styleById(id) { return (S.styles || []).find((x) => x.id === id) || null; }
function applyStyle(st) {
  S.curStyle = st ? st.id : ""; 
  if (st) {
    const f = st.fiche;
    if (f.grade) S.opts.grade = f.grade;
    if (f.rythme) { S.rythmeTouched = true; $("#rythme").value = Math.max(2, Math.min(15, f.rythme)); $("#rythme").oninput(); }
    // foot : pas de sous-titres par défaut, même si la chaîne copiée en met (tu peux toujours les activer à la main)
    if (f.subs && niche() !== "football") { S.opts.subs = true; S.opts.subKey = f.sub || "auto"; S.opts.subPos = f.subpos && f.subpos !== "bas" ? f.subpos : ""; } else S.opts.subs = false;
    S.opts.fade = f.fondus >= 50 ? 0.9 : 0.3;
  }
  save(); try { renderGrades(); syncSubPick(); bindOpts(); } catch (e) {}
}
function renderStylePick() {
  const c = chaine(), L = c ? stylesOf(c.id) : [];
  $("#stPick").classList.toggle("hidden", !L.length);
  if (S.curStyle === undefined && c && c.style) S.curStyle = c.style;
  $("#s2Style").innerHTML = `<option value="">Aucun (réglages de la chaîne)</option>` + L.map((x) => `<option value="${esc(x.id)}" ${x.id === S.curStyle ? "selected" : ""}>${esc(x.name)}</option>`).join("");
}
$("#s2Style").onchange = () => { const st = styleById($("#s2Style").value); applyStyle(st); toast(st ? `Style « ${st.name} » appliqué ✓` : "Réglages de la chaîne ✓", 2500); };
function renderChStyles() {
  const c = CHF; if (!c) return;
  const L = stylesOf(c.id);
  $("#chStyles").innerHTML = L.length ? L.map((x) => `<div class="stit ${c.style === x.id ? "def" : ""}"><div class="sp"><b>${esc(x.name)}</b>${c.style === x.id ? ' <span class="meta">· par défaut</span>' : ""}<p>${esc(x.fiche.resume || "")}</p>${(x.fiche.titles || []).length ? `<p>D'après : ${esc(x.fiche.titles.join(" · ").slice(0, 160))}</p>` : ""}</div>
      <button type="button" data-sdef="${x.id}">${c.style === x.id ? "Ne plus utiliser par défaut" : "Par défaut"}</button><button type="button" data-sdel="${x.id}">Supprimer</button></div>`).join("") : `<p class="meta" style="margin:0 0 6px">Aucun style pour l'instant.</p>`;
  $$("#chStyles [data-sdef]").forEach((b) => (b.onclick = () => { c.style = c.style === b.dataset.sdef ? "" : b.dataset.sdef; renderChStyles(); }));
  $$("#chStyles [data-sdel]").forEach((b) => (b.onclick = () => {
    if (!b.dataset.sure) { b.dataset.sure = "1"; b.textContent = "Confirmer"; return; }
    S.styles = (S.styles || []).filter((x) => x.id !== b.dataset.sdel); if (c.style === b.dataset.sdel) c.style = ""; save(); renderChStyles();
  }));
}
$("#stGo").onclick = async () => {
  const urls = ($("#stUrls").value.match(/https?:\/\/\S+/g) || []).slice(0, 3);
  if (!urls.length) return toast("Colle au moins un lien YouTube complet (https://…).");
  if (!(INFO && (INFO.keys.gemini || INFO.keys.groq))) return toast("Ajoute ta clé Gemini ou Groq dans Réglages : c'est elle qui regarde les vidéos.", 5000);
  $("#stGo").disabled = true; $("#stRes").innerHTML = "";
  try {
    await ensureYt();
    const d = await api("/api/style/analyse", { body: { urls } });
    const f = await track(d.job, $("#stJob"), { slot: "style" });
    if (f) showStyleResult(f);
  } catch (e) { toast(e.message, 6000); }
  $("#stGo").disabled = false;
};
function showStyleResult(f) {
  const def = (f.titles && f.titles[0] ? "Style " + f.titles[0].split(/[|:–-]/)[0].trim().slice(0, 30) : "Mon style");
  const grades = Object.entries(INFO.grades).map(([k, v]) => `<option value="${k}" ${k === f.grade ? "selected" : ""}>${esc(v)}</option>`).join("");
  const subs = `<option value="">Sans sous-titres</option>` + SUB_STYLES.filter(([k]) => k !== "auto").map(([k, n]) => `<option value="${k}" ${f.subs && k === f.sub ? "selected" : ""}>${n}</option>`).join("");
  $("#stRes").innerHTML = `<div class="stres"><b>Style trouvé ✓</b><p class="meta" style="margin:4px 0 0">${esc(f.resume || "")}</p>
    <div class="grid"><div><label class="lbl" for="stName">Nom du style</label><input id="stName" value="${esc(def)}" maxlength="40"></div>
      <div><label class="lbl" for="stRy">Un plan toutes les <b id="stRyV">${String(f.rythme).replace(".", ",")} s</b></label><input type="range" id="stRy" min="2" max="15" step="0.5" value="${f.rythme}"></div>
      <div><label class="lbl" for="stGr">Couleurs</label><select id="stGr">${grades}</select></div>
      <div><label class="lbl" for="stSub">Sous-titres</label><select id="stSub">${subs}</select></div></div>
    <div class="row gap mt12"><button class="btn dark sm" id="stSave" type="button">Enregistrer ce style</button><label class="switch" style="margin:0"><input type="checkbox" id="stDef" checked><i></i><span>Style par défaut de la chaîne</span></label></div></div>`;
  $("#stRy").oninput = () => ($("#stRyV").textContent = String($("#stRy").value).replace(".", ",") + " s");
  $("#stSave").onclick = () => {
    const fiche = Object.assign({}, f, { rythme: +$("#stRy").value, grade: $("#stGr").value, subs: !!$("#stSub").value, sub: $("#stSub").value || f.sub });
    const st = { id: "st_" + Date.now().toString(36), name: $("#stName").value.trim() || def, chaine: CHF.id, fiche, at: Date.now() };
    S.styles = (S.styles || []).concat([st]); if ($("#stDef").checked) CHF.style = st.id; save();
    $("#stRes").innerHTML = ""; $("#stUrls").value = ""; renderChStyles();
    toast(`Style « ${st.name} » enregistré ✓ Pense à cliquer sur « Enregistrer » en bas.`, 5000);
  };
}

/* ================= tableau de montage en direct (recherche plan par plan) ================= */
const LV = { pid: null, scenes: [], sel: -1, follow: true, timer: 0, logN: 0 };
const LV_SRC = { youtube: "YouTube", wiki: "Archives (Wikimedia)", openverse: "Archives (Openverse)", pixabay: "Pixabay", pexels: "Pexels", brave: "Web (Brave)" };
const LV_STEPS = [["Calage de la voix (mot à mot)", 0, 0.12], ["Découpage en plans", 0.12, 0.16], ["L'IA décide quoi montrer", 0.16, 0.25], ["Recherche des visuels", 0.25, 0.94], ["Textes et animations à l'écran", 0.94, 0.999], ["Storyboard prêt", 0.999, 2]];
function lvClass(s) { return s.status === "ok" ? "c-" + (s.src || "wait") : s.status === "cherche" ? "searching" : "wait"; }
function lvThumb(s) { return s.thumb ? `url('${String(s.thumb).replace(/'/g, "%27")}')` : ""; }
function lvShow(k) {
  const s = LV.scenes[k]; if (!s) return;
  LV.sel = k;
  $("#lvImg").style.backgroundImage = s.thumb ? lvThumb(s) : "none";
  $("#lvSrc").textContent = `S${String(k + 1).padStart(3, "0")} · ${fmt(s.start)}` + (s.status === "ok" ? ` · ${LV_SRC[s.src] || s.src}${s.lic && s.src !== "youtube" ? " · " + s.lic : ""}` : s.status === "cherche" ? " · recherche…" : " · en attente");
  $("#lvLogo").classList.toggle("hidden", !s.logo);
  $("#lvCap").textContent = s.txt || "";
  $("#lvPos").textContent = `Plan ${k + 1} / ${LV.scenes.length}`;
  $$("#lvStrip span").forEach((x, i) => x.classList.toggle("cur", i === k));
  $$("#lvList .lvit").forEach((x) => x.classList.toggle("sel", +x.dataset.k === k));
}
function lvItem(s, k) {
  const tags = s.status === "ok" ? `<span>${esc(LV_SRC[s.src] || s.src)}</span>${s.logo ? "<span>logo flouté</span>" : ""}${s.nalts ? `<span>${s.nalts} remplaçant${s.nalts > 1 ? "s" : ""}</span>` : ""}` : `<span>${s.status === "cherche" ? "recherche…" : s.status === "redo" ? "à refaire" : "en attente"}</span>`;
  return `<div class="lvit ${s.status === "ok" ? "" : s.status === "cherche" ? "searching" : "wait"}" data-k="${k}"><div class="th" style="${s.thumb ? `background-image:${lvThumb(s)}` : ""}"></div>
    <div><div class="m"><b>S${String(k + 1).padStart(3, "0")}</b> ${fmt(s.start)} · ${(s.end - s.start).toFixed(1).replace(".", ",")} s</div><div class="tx">« ${esc((s.txt || "").slice(0, 110))} »</div><div class="tg">${tags}</div></div>
    <div class="act hidden"><button type="button" data-note="${k}">✎ Note sur ce plan</button></div></div>`;
}
async function lvRefresh() {
  if (!LV.pid) return;
  let d;
  try { d = await api(`/api/project/${LV.pid}/live`); } catch (e) { return; }
  const old = LV.scenes; LV.scenes = d.scenes || [];
  const n = LV.scenes.length, ok = LV.scenes.filter((s) => s.status === "ok").length;
  const by = {}; LV.scenes.forEach((s) => { if (s.status === "ok") { const g = s.src === "openverse" ? "wiki" : s.src === "pexels" || s.src === "pixabay" ? "stock" : s.src; by[g] = (by[g] || 0) + 1; } });
  $("#lvCount").textContent = `Plans ${ok}/${n}`;
  $("#lvBy").textContent = Object.entries(by).map(([k, v]) => `${{ youtube: "YouTube", wiki: "Archives", stock: "Banques", brave: "Web" }[k] || k} ${v}`).join(" · ");
  $("#lvMeta").textContent = d.duration ? `${fmt(d.duration)} · ${n} plans` : "";
  LV.found = ok; LV.total = n;
  // bande et liste : on ne redessine que ce qui a changé
  const strip = $("#lvStrip");
  if (strip.children.length !== n) strip.innerHTML = LV.scenes.map((s, k) => `<span data-k="${k}" class="${lvClass(s)}" title="S${k + 1}"></span>`).join("");
  const list = $("#lvList");
  if (list.children.length !== n) { list.innerHTML = LV.scenes.map(lvItem).join(""); }
  LV.scenes.forEach((s, k) => {
    const o = old[k];
    if (o && o.status === s.status && o.thumb === s.thumb) return;
    const cell = strip.children[k]; if (cell) cell.className = lvClass(s) + (k === LV.sel ? " cur" : "");
    const it = list.children[k]; if (it) { const t = document.createElement("div"); t.innerHTML = lvItem(s, k); it.replaceWith(t.firstElementChild); }
  });
  // on suit le dernier plan trouvé, sauf si tu regardes un plan toi-même
  if (LV.follow) {
    let last = -1; LV.scenes.forEach((s, k) => { if (s.status === "ok") last = k; });
    if (last >= 0 && last !== LV.sel) { lvShow(last); const it = list.children[last]; if (it) it.scrollIntoView({ block: "nearest" }); }
  } else if (LV.sel >= 0) lvShow(LV.sel);
  const J = d.journal || [];
  if (J.length !== LV.logN) {
    LV.logN = J.length;
    $("#lvLog").innerHTML = J.slice(-60).map((x) => { const t = new Date(x.t * 1000).toTimeString().slice(0, 5), m = esc(x.m).replace(/^(S\d{3})/, "<b>$1</b>").replace(/^Ta note/, '<span class="me">Ta note</span>'); return `<div>${t} ${m}</div>`; }).join("");
    $("#lvLog").scrollTop = 1e9;
  }
}
function lvSteps(p) {
  $("#lvSteps").innerHTML = LV_STEPS.map(([t, a, b]) => {
    const st = p >= b ? "done" : p >= a ? "cur" : "";
    const extra = t === "Recherche des visuels" && LV.total ? `<small>${LV.found || 0}/${LV.total}</small>` : "";
    const bar = t === "Recherche des visuels" && st === "cur" && LV.total ? `</li><li class="lvbarli"><div class="lvbar" style="flex:1"><b style="width:${Math.round((LV.found || 0) / LV.total * 100)}%"></b></div>` : "";
    return `<li class="${st}"><span><i></i>${t}</span>${extra}${bar}</li>`;
  }).join("");
}
async function liveScreen(jobId) {
  S.jobs.prep = jobId; S.liveJob = true; save();
  LV.pid = S.project; LV.scenes = []; LV.sel = -1; LV.follow = true; LV.logN = 0;
  screen("live");
  const c = chaine();
  $("#lvTitle").textContent = $("#projTitle").value || "Ma vidéo"; $("#lvChip").textContent = c ? c.name : ""; $("#lvChip").classList.toggle("hidden", !c);
  $("#lvStrip").innerHTML = ""; $("#lvList").innerHTML = `<p class="meta" style="padding:14px 0">Les plans apparaissent ici au fur et à mesure.</p>`; $("#lvLog").innerHTML = "";
  $("#lvOpen").classList.add("hidden"); $("#lvCancel").classList.remove("hidden");
  $("#lvImg").style.backgroundImage = "none"; $("#lvCap").textContent = "Lumina écoute ta voix et prépare les plans…"; $("#lvSrc").textContent = "";
  lvSteps(0);
  $("#lvCancel").onclick = () => { if ($("#lvCancel").dataset.sure) { api(`/api/job/${jobId}/cancel`, { body: {} }).catch(() => {}); return; } $("#lvCancel").dataset.sure = "1"; $("#lvCancel").textContent = "Confirmer l'arrêt"; setTimeout(() => { delete $("#lvCancel").dataset.sure; $("#lvCancel").textContent = "Arrêter"; }, 4000); };
  clearInterval(LV.timer); LV.timer = setInterval(lvRefresh, 3000); lvRefresh();
  const j = await poll(jobId, (j) => { $("#lvPct").textContent = Math.round(j.progress * 100) + " %"; lvSteps(j.progress); if (j.progress < 0.16) $("#lvCap").textContent = j.message; }, (m) => { if (m) toast(m, 4000); });
  clearInterval(LV.timer); await lvRefresh();
  if (j && j.status === "termine") {
    delete S.jobs.prep; delete S.liveJob; save();
    lvSteps(1); $("#lvPct").textContent = "100 %"; $("#lvCancel").classList.add("hidden");
    try { new Audio("data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=").play().catch(() => {}); } catch (e) {}
    try { if (document.hidden && "Notification" in window && Notification.permission === "granted") new Notification("Lumina", { body: "Ton storyboard est prêt ✓" }); } catch (e) {}
    return j.result;
  }
  if (j && j.status !== "termine") { delete S.jobs.prep; delete S.liveJob; save(); toast(j.error || "Arrêté.", 6000); screen("s2"); return null; }
  return await waitScreen("prep", jobId);   // tâche perdue (serveur redémarré) : proposer « Continuer »
}
$("#lvStrip").onclick = (e) => { const x = e.target.closest("[data-k]"); if (!x) return; LV.follow = false; lvShow(+x.dataset.k); };
$("#lvList").onclick = (e) => {
  const nb = e.target.closest("[data-note]");
  if (nb) { $("#lvNote").value = `S${String(+nb.dataset.note + 1).padStart(3, "0")} : remplace par `; $("#lvNote").focus(); return; }
  const it = e.target.closest(".lvit"); if (!it) return;
  LV.follow = false; lvShow(+it.dataset.k);
  $$("#lvList .act").forEach((a) => a.classList.add("hidden")); it.querySelector(".act").classList.remove("hidden");
};
$("#lvPrev").onclick = () => { LV.follow = false; lvShow(Math.max(0, LV.sel - 1)); };
$("#lvNext").onclick = () => { LV.follow = false; lvShow(Math.min(LV.scenes.length - 1, LV.sel + 1)); };
document.addEventListener("keydown", (e) => {
  if ($("#live").classList.contains("hidden") || document.body.dataset.view !== "studio" || /INPUT|TEXTAREA/.test(document.activeElement.tagName)) return;
  if (e.key === "ArrowLeft") $("#lvPrev").click(); if (e.key === "ArrowRight") $("#lvNext").click();
});
$$(".lvchips [data-n]").forEach((b) => (b.onclick = () => { $("#lvNote").value = b.dataset.n; $("#lvSend").click(); }));
$("#lvSend").onclick = async () => {
  const t = $("#lvNote").value.trim(); if (!t || !LV.pid) return;
  try { const r = await api(`/api/project/${LV.pid}/note`, { body: { text: t } }); $("#lvNote").value = ""; toast(r.running ? "Consigne envoyée ✓ Lumina l'applique aux plans suivants." : "Consigne notée ✓", 3500); }
  catch (e) { toast(e.message, 4000); }
};
$("#lvNote").onkeydown = (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("#lvSend").click(); } };

/* ================= étape 1 : la voix ================= */
function setMode(m) {
  S.voiceMode = m; save();
  $$(".ccard").forEach((c) => c.classList.toggle("on", c.dataset.mode === m));
  $("#m-upload").classList.toggle("hidden", m !== "upload");
  $("#m-minimax").classList.toggle("hidden", m !== "minimax");
  $("#m-saved").classList.toggle("hidden", m !== "saved");
  $("#m-write").classList.toggle("hidden", m !== "write");
  if (m === "saved") renderSaved();
  if (m === "write") renderWrite();
  if (m === "minimax" && ((S.svc === "ai33" && INFO && INFO.keys.ai33) || (S.svc === "eleven" && INFO && INFO.keys.eleven)) && !VG.loaded) loadGallery();
}
async function dbAll(store) { try { const d = await db(); return await new Promise((res) => { const q = d.transaction(store).objectStore(store).getAll(); q.onsuccess = () => res(q.result || []); q.onerror = () => res([]); }); } catch (e) { return []; } }
async function savedAudios() {
  const items = [];
  const loc = await dbAll("voices"), have = new Set(loc.map((v) => v.id));
  for (const v of loc) if (v.blob) items.push({ id: "v:" + v.id, blob: v.blob, text: v.text || "", dur: v.dur, at: v.at || 0, title: (v.text || "").trim().slice(0, 70) || "Voix générée", kind: "Voix générée" });
  // voix gardées sur ton compte (venues d'un autre appareil) : téléchargées seulement si tu les écoutes ou les utilises
  if (window.LSync && LSync.on()) for (const m of await LSync.list("voices")) if (!have.has(m.id)) items.push({ id: "v:" + m.id, remote: m.id, size: m.size, text: m.text || "", dur: m.dur, at: m.at || 0, title: (m.text || "").trim().slice(0, 70) || "Voix générée", kind: "Voix générée · sur ton compte" });
  for (const p of await dbAll("projects")) if (p.audio) { const j = p.json || {}; items.push({ id: "p:" + p.id, blob: p.audio, text: j.script || j.source_text || "", dur: j.duration, at: p.at || 0, title: j.title || (INFO && INFO.presets[j.preset] ? INFO.presets[j.preset].label : "Audio d'une vidéo"), kind: "Audio d'une vidéo" }); }
  // une même voix peut être gardée deux fois (voix + vidéo) : on garde la plus récente par taille identique
  const seen = new Set();
  return items.sort((a, b) => b.at - a.at).filter((x) => { const k = x.blob ? x.blob.size : x.size; if (seen.has(k)) return false; seen.add(k); return true; });
}
async function renderSaved() {
  const list = await savedAudios();
  const day = (t) => t ? new Date(t).toLocaleString("fr-FR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "";
  $("#savedList").innerHTML = list.length ? list.map((x, n) => `<div class="sitem" data-n="${n}"><div class="si"><b>${esc(x.title)}</b><small>${esc(x.kind)} · ${x.dur ? fmt(x.dur) + " · " : ""}${((x.blob ? x.blob.size : x.size || 0) / 1048576).toFixed(1).replace(".", ",")} Mo · ${day(x.at)}</small><div class="pl"></div></div>
    <div class="xb"><button class="btn ghost sm" data-a="play">Écouter</button><button class="btn ghost sm" data-a="dl">Télécharger</button><button class="btn dark sm" data-a="use">Utiliser</button></div></div>`).join("")
    : `<div class="noproj">Aucun audio gardé pour l'instant. Dès que tu génères une voix ou prépares une vidéo, il apparaîtra ici.</div>`;
  $$("#savedList .sitem").forEach((el) => {
    const x = list[+el.dataset.n];
    const need = async () => { if (!x.blob && x.remote) { toast("Téléchargement de la voix depuis ton compte…", 6000); x.blob = await LSync.fetchBlob("voices", x.remote); } return x.blob; };
    el.querySelector('[data-a="play"]').onclick = () => { const pl = el.querySelector(".pl"); if (pl.firstChild) return (pl.innerHTML = ""); pl.innerHTML = `<audio controls autoplay></audio>`; pl.firstChild.src = x.blob ? URL.createObjectURL(x.blob) : LSync.url("voices", x.remote); };
    el.querySelector('[data-a="dl"]').onclick = async () => saveBlob(await need(), (x.title.replace(/[^\p{L}\p{N}\- ]+/gu, "").trim().slice(0, 50) || "voix-lumina") + ".mp3");
    el.querySelector('[data-a="use"]').onclick = async () => {
      await need();
      const f = new File([x.blob], (x.title.replace(/[^\p{L}\p{N}\- ]+/gu, "").trim().slice(0, 50) || "voix") + ".mp3", { type: x.blob.type || "audio/mpeg" });
      setMode("upload"); setAudio(f);
      if (x.text) { $("#scriptText").value = x.text; }
      toast("Audio repris ✓", 3000);
    };
  });
}
function saveBlob(blob, name) { const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove(); }
$$(".ccard").forEach((c) => (c.onclick = () => setMode(c.dataset.mode)));
const drop = $("#drop");
["dragover", "dragenter"].forEach((e) => drop.addEventListener(e, (ev) => { ev.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach((e) => drop.addEventListener(e, () => drop.classList.remove("over")));
drop.addEventListener("drop", (ev) => { ev.preventDefault(); takeFiles(ev.dataTransfer.files); });
$("#audioFile").onchange = () => { takeFiles($("#audioFile").files); $("#audioFile").value = ""; };
/* --- audio en plusieurs parties --- */
let audioParts = [];
const isAudio = (f) => /^(audio|video)\//.test(f.type) || /\.(mp3|wav|m4a|aac|ogg|opus|flac|mp4|webm)$/i.test(f.name);
// ordre de départ : les numéros ou l'horodatage dans les noms (ElevenLabs, MiniMax…), sinon l'ordre de téléchargement
function smartSort(files) {
  const byName = [...files].sort((a, b) => a.name.localeCompare(b.name, "fr", { numeric: true, sensitivity: "base" }));
  const stem = (f) => f.name.replace(/\.[^.]+$/, "");
  const digits = files.map((f) => (stem(f).match(/\d+/g) || []).join("-"));
  const informative = new Set(digits).size === files.length && digits.every((d) => d);
  if (informative) return byName;
  return [...files].sort((a, b) => (a.lastModified || 0) - (b.lastModified || 0) || a.name.localeCompare(b.name, "fr", { numeric: true }));
}
// les 20 premières secondes de chaque partie, en petit WAV, pour que l'IA les écoute
async function headWav(file, secs = 20) {
  const ac = new (window.AudioContext || window.webkitAudioContext)();
  let buf;
  try { buf = await ac.decodeAudioData(await file.arrayBuffer()); } finally { try { ac.close(); } catch (e) {} }
  const sr = 16000, len = Math.min(buf.duration, secs);
  const off = new OfflineAudioContext(1, Math.ceil(len * sr), sr);
  const src = off.createBufferSource(); src.buffer = buf; src.connect(off.destination); src.start(0, 0, len);
  const pcm = (await off.startRendering()).getChannelData(0);
  const dv = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const w = (o, t) => { for (let i = 0; i < t.length; i++) dv.setUint8(o + i, t.charCodeAt(i)); };
  w(0, "RIFF"); dv.setUint32(4, 36 + pcm.length * 2, true); w(8, "WAVE"); w(12, "fmt "); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true); dv.setUint32(24, sr, true); dv.setUint32(28, sr * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  w(36, "data"); dv.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) dv.setInt16(44 + i * 2, Math.max(-1, Math.min(1, pcm[i])) * 32767, true);
  return new Blob([dv.buffer], { type: "audio/wav" });
}
async function aiOrder() {
  if (audioParts.length < 2) return;
  if (!(INFO && INFO.keys.groq)) return toast("Ajoute ta clé Groq dans Réglages : c'est elle qui écoute tes audios.", 4500);
  const b = $("#partsAi"); b.disabled = true;
  try {
    const fd = new FormData();
    for (let i = 0; i < audioParts.length; i++) {
      b.textContent = `Préparation ${i + 1}/${audioParts.length}…`;
      fd.append("clip", await headWav(audioParts[i].file), `${i}.wav`);
    }
    fd.append("script", ($("#scriptText").value || S.wrScript || $("#ttsText").value || "").trim());
    b.textContent = "L'IA écoute tes audios…";
    const d = await api("/api/parts-order", { body: fd });
    d.parts.forEach((p) => { if (audioParts[p.n]) audioParts[p.n].snip = p.text; });
    const before = audioParts.slice();
    audioParts = d.order.map((n) => before[n]).filter(Boolean);
    renderParts();
    const moved = d.order.some((n, i) => n !== i);
    const how = { texte: "en comparant avec ton texte", "texte+ia": "avec ton texte et le sens du récit", ia: "d'après le sens du récit (colle le texte pour plus de sûreté)" }[d.method] || "";
    toast(moved ? `Ordre corrigé ${how} ✓ Vérifie les premiers mots sous chaque partie.` : `L'ordre était déjà bon ${how} ✓`, 6000);
  } catch (e) { toast(e.message, 6000); }
  b.disabled = false; b.textContent = "🎧 Remettre dans l'ordre avec l'IA";
}
function takeFiles(list, add) {
  const fs = Array.from(list || []).filter(isAudio);
  if (!fs.length) return;
  if (!add && fs.length === 1) { audioParts = []; $("#partsBox").classList.add("hidden"); return setAudio(fs[0]); }
  const all = (add ? audioParts.map((p) => p.file) : []).concat(fs);
  const sorted = add ? all : smartSort(all);
  audioParts = sorted.map((f) => ({ file: f, dur: 0 }));
  audioFile = audioParts[0].file;
  drop.classList.add("has");
  $("#uploadPlayer").classList.add("hidden");
  renderParts();
  audioParts.forEach((p) => { const a = new Audio(); a.preload = "metadata"; a.src = URL.createObjectURL(p.file); a.onloadedmetadata = () => { p.dur = a.duration; renderParts(); }; });
}
function renderParts() {
  const box = $("#partsBox");
  if (audioParts.length < 2) { box.classList.add("hidden"); if (audioParts.length === 1) setAudio(audioParts[0].file); return; }
  box.classList.remove("hidden");
  const tot = audioParts.reduce((a, p) => a + (p.dur || 0), 0), mb = audioParts.reduce((a, p) => a + p.file.size, 0) / 1048576;
  audioDur = tot;
  $("#audioName").textContent = `${audioParts.length} parties`;
  $("#audioMeta").textContent = `${tot ? fmt(tot) + " au total · " : ""}${mb.toFixed(1).replace(".", ",")} Mo · clique pour tout remplacer`;
  $("#partsHead").textContent = `${audioParts.length} parties · ${tot ? fmt(tot) : "…"}`;
  $("#partsList").innerHTML = audioParts.map((p, n) => `<div class="prt" data-n="${n}"><span class="no">${n + 1}</span><span class="nm" title="${esc(p.file.name)}">${esc(p.file.name)}${p.snip ? `<small class="snip">« ${esc(p.snip.slice(0, 90))}${p.snip.length > 90 ? "…" : ""} »</small>` : ""}</span><span class="du">${p.dur ? fmt(p.dur) : ""}</span>
    <button data-a="play" title="Écouter">▶</button><button data-a="up" title="Monter" ${n === 0 ? "disabled" : ""}>↑</button><button data-a="down" title="Descendre" ${n === audioParts.length - 1 ? "disabled" : ""}>↓</button><button data-a="del" title="Retirer">✕</button></div>`).join("");
  $$("#partsList .prt").forEach((el) => {
    const n = +el.dataset.n;
    el.querySelector('[data-a="play"]').onclick = () => { const pl = $("#uploadPlayer"); pl.src = URL.createObjectURL(audioParts[n].file); pl.classList.remove("hidden"); pl.play().catch(() => {}); };
    el.querySelector('[data-a="up"]').onclick = () => { [audioParts[n - 1], audioParts[n]] = [audioParts[n], audioParts[n - 1]]; renderParts(); };
    el.querySelector('[data-a="down"]').onclick = () => { [audioParts[n + 1], audioParts[n]] = [audioParts[n], audioParts[n + 1]]; renderParts(); };
    el.querySelector('[data-a="del"]').onclick = () => { audioParts.splice(n, 1); renderParts(); };
  });
  audioFile = audioParts[0] ? audioParts[0].file : null;
}
$("#partsAdd").onclick = (e) => { e.preventDefault(); $("#partsMore").click(); };
$("#partsMore").onchange = () => { takeFiles($("#partsMore").files, true); $("#partsMore").value = ""; };
function setAudio(f) {
  audioFile = f; drop.classList.add("has"); audioParts = []; $("#partsBox").classList.add("hidden");
  $("#audioName").textContent = f.name; $("#audioMeta").textContent = (f.size / 1048576).toFixed(1) + " Mo · clique pour changer";
  const p = $("#uploadPlayer"); p.src = URL.createObjectURL(f); p.classList.remove("hidden");
  p.onloadedmetadata = () => { audioDur = p.duration; $("#audioMeta").textContent = `${fmt(p.duration)} · ${(f.size / 1048576).toFixed(1)} Mo · clique pour changer`; };
}
$("#ttsText").oninput = () => { const t = $("#ttsText").value, w = t.split(/\s+/).filter(Boolean).length; let x = t ? `${num(t.length)} caractères · environ ${Math.max(1, Math.round(w / 130))} min de voix` : "";
  if (t && S.svc === "eleven" && EL.left != null) x += t.length > EL.left ? ` · ⚠ il te reste ${num(EL.left)} caractères ElevenLabs, pas assez pour tout le texte` : ` · il te restera ${num(EL.left - t.length)} caractères ElevenLabs`;
  $("#ttsCount").textContent = x; };
$("#speed").oninput = () => ($("#speedVal").textContent = (+$("#speed").value).toFixed(2).replace(".", ","));
$("#loadVoices").onclick = loadVoices;
$("#nvBtn").onclick = async () => {
  const f = $("#nvFile").files[0], name = $("#nvName").value.trim() || "Ma voix";
  if (!f) return toast("Choisis un extrait audio de la voix.");
  if (f.size > 10 * 1048576) return toast("L'extrait doit faire moins de 10 Mo (30 s à 2 min suffisent).");
  const b = $("#nvBtn"); b.disabled = true; b.textContent = "Création de la voix…";
  try {
    const fd = new FormData(); fd.append("name", name); fd.append("sample", f);
    const r = await api("/api/voice-clone", { body: fd });
    S.vNiche = S.vNiche || {}; S.vNiche[r.voice_id] = $("#nvNiche").value; S.vLast = S.vLast || {}; S.vLast[niche()] = r.voice_id; S.voiceId = r.voice_id; save();
    $("#provSel").value = "clone"; await loadVoices();
    const sel = $("#voiceSel"); if (![...sel.options].some((o) => o.value === r.voice_id)) sel.insertAdjacentHTML("beforeend", `<option value="${esc(r.voice_id)}">${esc(name)}</option>`);
    sel.value = r.voice_id; $("#voiceId").value = "";
    $("#newVoice").open = false; toast(`Voix « ${name} » créée ✓ Elle est sélectionnée.`, 5000);
  } catch (e) { toast(e.message, 6000); }
  b.disabled = false; b.textContent = "Créer la voix";
};
const EL = { left: null, loaded: false };
async function elInfo() {
  if (!INFO || !INFO.keys.eleven) { $("#elSub").textContent = "Ajoute ta clé ElevenLabs dans Clés et IA pour utiliser tes voix ElevenLabs."; return; }
  try {
    const d = await api("/api/eleven/info");
    EL.left = Math.max(0, d.sub.limit - d.sub.used); EL.loaded = true;
    $("#elSub").textContent = `ElevenLabs : ${num(EL.left)} caractères restants sur ${num(d.sub.limit)} ce mois. Chaque caractère lu en consomme un (selon le modèle).`;
    const sel = $("#elModel"), cur = S.elModel || "eleven_multilingual_v2";
    if (d.models && d.models.length) sel.innerHTML = d.models.map((m) => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join("");
    if ([...sel.options].some((o) => o.value === cur)) sel.value = cur;
    $("#ttsText").oninput();
  } catch (e) { $("#elSub").textContent = e.message; }
}
$("#elModel").onchange = () => { S.elModel = $("#elModel").value; save(); };
$("#elStab").oninput = () => { S.elStab = +$("#elStab").value; $("#elStabVal").textContent = (+$("#elStab").value).toFixed(2).replace(".", ","); save(); };
function setSvc(v) {
  S.svc = v; save();
  $$("#svcSeg button").forEach((b) => b.classList.toggle("on", b.dataset.svc === v));
  $$(".mm-only").forEach((e) => e.classList.toggle("hidden", v !== "minimax"));
  $$(".el-only").forEach((e) => e.classList.toggle("hidden", v !== "eleven"));
  $("#provSel").classList.toggle("hidden", v !== "ai33");
  const sp = $("#speed"); sp.min = v === "ai33" ? "0.5" : v === "eleven" ? "0.7" : "0.7"; sp.max = v === "ai33" ? "1.5" : "1.2";
  if (+sp.value > +sp.max) sp.value = sp.max;
  $("#voiceSel").innerHTML = `<option value="">Charger mes voix…</option>`;
  VG = { rec: [], others: [] }; MINE = [];
  if (v === "eleven") { if (S.elStab) { $("#elStab").value = S.elStab; $("#elStabVal").textContent = (+S.elStab).toFixed(2).replace(".", ","); } elInfo(); }
  $("#newVoice").classList.toggle("hidden", v === "eleven");
}
$$("#svcSeg button").forEach((b) => (b.onclick = () => { setSvc(b.dataset.svc); loadVoices(); }));
function renderProviders() {
  if (!INFO || !INFO.ai33_providers) return;
  $("#provSel").innerHTML = INFO.ai33_providers.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join("");
  $("#provSel").value = S.prov || "elevenlabs";
}
$("#provSel").onchange = () => { S.prov = $("#provSel").value; save(); loadVoices(); };
async function loadVoices() {
  try {
    const ai = S.svc === "ai33" || S.svc === "eleven";
    if (ai) return loadGallery();
    const d = await api("/api/voices");
    fillVoiceSel(d.voices);
    toast(d.voices.length ? `${d.voices.length} voix chargées` : "Aucune voix clonée sur ce compte MiniMax");
  } catch (e) { toast(e.message, 4500); }
}
function fillVoiceSel(list) {
  $("#voiceSel").innerHTML = `<option value="">Choisis une voix (${list.length})</option>` + list.map((v) => `<option value="${esc(v.id)}">${esc(v.name)}${v.language ? " · " + esc(v.language) : ""}</option>`).join("");
  if (S.voiceId) $("#voiceSel").value = S.voiceId;
}
/* ---- galerie : voix conseillées pour le type de vidéo, avec écoute ---- */
let VG = { rec: [], others: [] };
const vPlayer = new Audio();
let vPlaying = null;
function vPreset() { return S.preset && INFO && INFO.presets[S.preset] && (INFO.presets[S.preset].niche || "christianisme") === niche() ? S.preset : Object.keys(INFO.presets).find((k) => (INFO.presets[k].niche || "christianisme") === niche()); }
function fillVPreset() {
  if (!INFO) return;
  $("#vPreset").innerHTML = Object.entries(INFO.presets).filter(([, p]) => (p.niche || "christianisme") === niche()).map(([k, p]) => `<option value="${k}">${esc(p.label)}</option>`).join("");
  $("#vPreset").value = vPreset();
}
$("#vPreset").onchange = () => { S.preset = $("#vPreset").value; S.opts.grade = INFO.presets[S.preset].grade; save(); renderMoods(); renderGrades(); loadGallery(); };
async function loadGallery() {
  fillVPreset();
  $("#nvNiche").value = niche();
  $("#vGal").classList.remove("hidden");
  $("#vRec").innerHTML = `<p class="meta">Je cherche les voix qui vont le mieux avec ce type de vidéo…</p>`; $("#vAll").innerHTML = "";
  const mineP = loadMine();
  try {
    const d = await api(`/api/voices/recommend?service=${S.svc === "eleven" ? "eleven" : "ai33"}&provider=${encodeURIComponent($("#provSel").value || "elevenlabs")}&preset=${encodeURIComponent(vPreset())}`);
    VG = { rec: d.recommended || [], others: d.others || [], loaded: true };
    $("#vProfile").textContent = "Voix idéale : " + d.profile;
    await mineP;
    fillVoiceSel([...MINE, ...VG.rec, ...VG.others]);
    autoPickMine();
    drawGallery();
  } catch (e) { $("#vRec").innerHTML = `<div class="warn">${esc(e.message)}</div>`; }
}
/* ---- mes voix (créées/clonées), rangées par niche ---- */
let MINE = [];
const VN_L = { general: "Tout sujet", christianisme: "Christianisme", islam: "Islam", football: "Football", devperso: "Développement personnel", astro: "Astrologie & numérologie", cinema: "Films & séries", toutes: "Toutes les niches" };
function guessNiche(v) {
  const t = (v.name + " " + (v.description || "")).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  if (/(foot|journal|comment|analys|sport|match|ballon|mercato)/.test(t)) return "football";
  if (/(imam|cheikh|sheikh|oustaz|ustaz|islam|coran|quran|dua|muezz)/.test(t)) return "islam";
  if (/(astro|numerolog|horoscop|zodiac|zodiaque|signe astro|chiffre de vie)/.test(t)) return "astro";
  if (/(film|série|serie|cinéma|cinema|movie|netflix|marvel|anime|saison|épisode|episode|fin expliqu|théorie)/.test(t)) return "cinema";
  if (/(motiv|mentor|coach|sage|sagesse|reussite|succes|discipline|leader|tracy|devperso|developpement)/.test(t)) return "devperso";
  if (/(pretre|pasteur|soeur|religieu|abbe|eveque|pere |priere|eglise|chapelet|psaume|evangel|apotre|prophete|maman de priere)/.test(t)) return "christianisme";
  return "";
}
const vNicheOf = (v) => (S.vNiche || {})[v.id] || guessNiche(v);
async function loadMine() {
  try {
    if (S.svc === "eleven") { const d = await api("/api/voices?service=eleven"); MINE = (d.voices || []).filter((v) => v.mine); return; }
    const d = await api("/api/voices?service=ai33&provider=clone"); MINE = (d.voices || []).map((v) => Object.assign(v, { mine: true })); }
  catch (e) { MINE = []; }
}
function autoPickMine() {
  // en arrivant dans une niche : on reprend la dernière voix utilisée ici, sinon ta première voix de la niche
  const n = niche(), L = MINE.filter((v) => [n, "toutes"].includes(vNicheOf(v)));
  { const c = chaine(), want = c && c.base === n && c.voice && MINE.find((v) => v.id === c.voice);
    if (want) { if (S.voiceId !== want.id) { S.voiceId = want.id; $("#voiceSel").value = want.id; save(); } return; } }
  const cur = [...MINE, ...VG.rec, ...VG.others].find((v) => v.id === S.voiceId);
  const curOk = cur && (!cur.mine || [n, "toutes"].includes(vNicheOf(cur))) && (S.vLast || {})[n] === S.voiceId;
  if (curOk) return;
  const last = (S.vLast || {})[n], pick = L.find((v) => v.id === last) || L[0];
  if (pick) { S.voiceId = pick.id; $("#voiceSel").value = pick.id; save(); }
}
function drawMine() {
  const n = niche(), q = ($("#vSearch").value || "").toLowerCase().trim();
  const f = (l) => (q ? l.filter((v) => (v.name + " " + (v.description || "")).toLowerCase().includes(q)) : l);
  const here = f(MINE.filter((v) => [n, "toutes"].includes(vNicheOf(v)))), other = f(MINE.filter((v) => ![n, "toutes"].includes(vNicheOf(v))));
  $("#vMineBox").classList.toggle("hidden", !MINE.length);
  $("#vMineNiche").textContent = VN_L[n] || n;
  const last = (S.vLast || {})[n];
  here.sort((a, b) => (b.id === last) - (a.id === last));
  $("#vMine").innerHTML = here.length ? here.map((v) => vCard(v, true)).join("") : `<p class="meta">Aucune de tes voix n'est rangée en ${VN_L[n] || n}. Ouvre « Mes autres voix » ci-dessous et choisis ${VN_L[n] || n} sous la voix voulue.</p>`;
  $("#vSortBox").classList.toggle("hidden", !other.length);
  $("#vSortSum").textContent = `Mes autres voix (${other.length})`;
  $("#vSort").innerHTML = other.map((v) => vCard(v, true)).join("");
  $$("#vMineBox .vn").forEach((sel) => {
    sel.onclick = (e) => e.stopPropagation();
    sel.onchange = (e) => { e.stopPropagation(); S.vNiche = S.vNiche || {}; S.vNiche[sel.dataset.vn] = sel.value; save(); toast(`Voix rangée dans ${VN_L[sel.value]} ✓`); drawGallery(); };
  });
}
function vCard(v, mine) {
  const tags = mine ? [] : [v.g === "femme" ? "Femme" : v.g === "homme" ? "Homme" : "", v.language, v.accent, v.age].filter(Boolean).slice(0, 3);
  return `<div class="vcard ${v.id === ($("#voiceSel").value || S.voiceId) ? "on" : ""}" data-v="${esc(v.id)}">
    <button class="play" data-play="${esc(v.id)}" title="Écouter"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg></button>
    <div class="vi"><b>${esc(v.name)}</b>${tags.length ? `<div class="vt">${tags.map((t) => `<span>${esc(t)}</span>`).join("")}</div>` : ""}${v.why ? `<div class="vw">${esc(v.why)}</div>` : ""}${mine && (S.vLast || {})[niche()] === v.id ? `<span class="vlast">Ta dernière voix ici</span>` : ""}${mine ? `<select class="vn" data-vn="${esc(v.id)}" title="Niche de cette voix">${[["", "À ranger…"], ...Object.entries(VN_L)].map(([k, l]) => `<option value="${k}" ${vNicheOf(v) === k ? "selected" : ""}>${l}</option>`).join("")}</select>` : ""}</div></div>`;
}
function drawGallery() {
  const q = ($("#vSearch").value || "").toLowerCase().trim();
  const f = (l) => (q ? l.filter((v) => (v.name + " " + (v.description || "") + " " + (v.language || "")).toLowerCase().includes(q)) : l);
  drawMine();
  const rec = f(VG.rec), oth = f(VG.others);
  $("#vRec").innerHTML = rec.length ? rec.map(vCard).join("") : `<p class="meta">${q ? "Aucune voix conseillée ne correspond." : "Aucune voix dans cette catégorie."}</p>`;
  $("#vAllSum").textContent = `Voir toutes les voix (${oth.length})`;
  $("#vAll").innerHTML = oth.slice(0, 200).map(vCard).join("");
  $$("#vGal .vcard").forEach((c) => (c.onclick = (e) => { if (e.target.closest(".play") || e.target.closest(".vn")) return; pickVoice(c.dataset.v); }));
  $$("#vGal [data-play]").forEach((b) => (b.onclick = (e) => { e.stopPropagation(); playVoice(b.dataset.play, b); }));
}
$("#vSearch").oninput = drawGallery;
function pickVoice(id) {
  S.voiceId = id; $("#voiceSel").value = id; S.vLast = S.vLast || {}; S.vLast[niche()] = id; save();
  $$("#vGal .vcard").forEach((c) => c.classList.toggle("on", c.dataset.v === id));
  const v = [...MINE, ...VG.rec, ...VG.others].find((x) => x.id === id); toast(`Voix choisie : ${v ? v.name : id} ✓`);
}
const SAMPLE_CACHE = {};
async function playVoice(id, btn) {
  if (vPlaying === id && !vPlayer.paused) { vPlayer.pause(); vPlaying = null; return; }
  const v = [...MINE, ...VG.rec, ...VG.others].find((x) => x.id === id) || {};
  let url = v.preview || SAMPLE_CACHE[S.svc + id + vPreset()];
  if (!url) {
    btn.classList.add("busy"); toast("Pas d'extrait fourni : je fais lire une phrase d'essai à cette voix (quelques secondes, très peu de crédits)…", 4000);
    try {
      const d = await api("/api/voice-sample", { body: { voice_id: id, preset: vPreset(), service: S.svc === "eleven" ? "eleven" : "", model: S.svc === "eleven" ? $("#elModel").value : "" } });
      if (d.url) url = d.url;
      else { const r = await track(d.job, $("#voiceJob"), { slot: "sample" }); if (!r || !r.url) throw new Error("L'essai de cette voix a échoué."); url = r.url; }
      url = url + (url.includes("?") ? "&" : "?") + "pw=" + pw();
      SAMPLE_CACHE[S.svc + id + vPreset()] = url;
    } catch (e) { btn.classList.remove("busy"); return toast(e.message || "Essai impossible", 4500); }
    btn.classList.remove("busy");
  }
  vPlayer.src = url; vPlaying = id;
  vPlayer.play().catch(() => toast("Lecture impossible dans ce navigateur"));
}
$("#voiceSel").onchange = () => { S.voiceId = $("#voiceSel").value; S.vLast = S.vLast || {}; S.vLast[niche()] = S.voiceId; save(); $$("#vGal .vcard").forEach((c) => c.classList.toggle("on", c.dataset.v === S.voiceId)); };
$("#genVoice").onclick = async () => {
  const text = $("#ttsText").value.trim(), vid = $("#voiceId").value.trim() || $("#voiceSel").value;
  if (!text) return toast("Colle d'abord le texte à lire.");
  if (!vid) return toast("Choisis une voix (bouton ↻ pour charger tes voix).");
  $("#genVoice").disabled = true; $("#voiceOk").classList.add("hidden");
  try {
    const d = await api("/api/voice", { body: { service: S.svc === "ai33" || S.svc === "eleven" ? S.svc : "minimax", text, voice_id: vid, speed: $("#speed").value, model: S.svc === "eleven" ? $("#elModel").value : $("#model").value, emotion: $("#emotion").value, stability: $("#elStab").value } });
    await track(d.job, $("#voiceJob"), { slot: "voice", onDone: (r) => voiceReady(r.voice_project, r.duration) });
  } catch (e) { toast(e.message, 4500); }
  $("#genVoice").disabled = false;
};
// vitesse réelle de ta voix (mots par minute), mesurée à chaque voix générée : sert à viser la bonne durée
function learnRate(dur) {
  const words = ($("#ttsText").value.trim().match(/\S+/g) || []).length, sp = +$("#speed").value || 1;
  if (!dur || dur < 30 || words < 60) return;
  const base = words / (dur / 60) / sp;           // à vitesse 1
  if (base < 80 || base > 260) return;
  S.wpmBase = S.wpmBase ? Math.round(0.6 * base + 0.4 * S.wpmBase) : Math.round(base); save();
}
function myWpm() { return S.wpmBase ? Math.round(S.wpmBase * (+$("#speed").value || 0.95)) : 0; }
async function voiceReady(pid, dur, silent) {
  if (dur && !silent) learnRate(dur);
  S.voiceProject = pid; if (dur) S.voiceDur = dur; save();
  let rec = await dbGet("voices", pid);
  if (!rec) {
    try { const r = await fetch(`/api/voice/${pid}.mp3?pw=${pw()}`); if (r.ok) { rec = { id: pid, blob: await r.blob(), text: $("#ttsText").value, dur: S.voiceDur, at: Date.now() }; await dbPut("voices", rec);
      // copie de sécurité sur l'ordinateur : une voix coûte des crédits, on ne la perd jamais
    } } catch (e) {}
  }
  const url = rec ? URL.createObjectURL(rec.blob) : `/api/voice/${pid}.mp3?pw=${pw()}`;
  $("#voicePlayer").src = url;
  $("#voiceDl").href = url; $("#voiceDl").download = "voix-lumina.mp3";
  const words = ($("#ttsText").value || (rec && rec.text) || "").trim().split(/\s+/).slice(0, 6).join(" ");
  const fname = ((words || "voix lumina").replace(/[^\p{L}\p{N}\- ]+/gu, "").trim().slice(0, 50) || "voix lumina") + ".mp3";
  $("#voiceInfo").textContent = (S.voiceDur ? `Durée ${fmt(S.voiceDur)}. ` : "") + "Écoute-la, télécharge-la sur ton ordinateur, puis continue vers le montage.";
  $("#voiceDlBtn").onclick = async () => {
    const blob = rec ? rec.blob : await (await fetch(url)).blob();
    if (window.showSaveFilePicker) {
      try {
        const h = await window.showSaveFilePicker({ suggestedName: fname, types: [{ description: "Audio MP3", accept: { "audio/mpeg": [".mp3"] } }] });
        const w = await h.createWritable(); await w.write(blob); await w.close();
        return toast("Voix enregistrée dans ton dossier ✓", 5000);
      } catch (e) { if (e.name === "AbortError") return; }
    }
    saveBlob(blob, fname); toast("Téléchargement de ta voix lancé ✓", 4000);
  };
  $("#voiceOk").classList.remove("hidden");
  if (!silent) toast("Voix prête ✓ Tu peux la télécharger avant de continuer.", 5000);
}
$("#to2").onclick = () => {
  if (S.voiceMode === "upload" && !audioFile) return toast("Importe d'abord ton audio.");
  if (S.voiceMode === "minimax" && !S.voiceProject) return toast("Génère d'abord ta voix.");
  if (S.voiceMode === "write") return toast("Écris le script, puis clique sur « Générer la voix avec ce script ».");
  S.reuse = null; save();
  drawVoiceChip(); screen("s2");
};
function drawVoiceChip() {
  const bars = Array.from({ length: 26 }, (_, i) => Math.round(25 + Math.abs(Math.sin(i * 0.7) * 60 + Math.sin(i * 1.9) * 15)));
  const name = S.reuse ? "Même audio que ta vidéo" : S.voiceMode === "upload" ? (audioParts.length > 1 ? `${audioParts.length} parties assemblées` : audioFile ? audioFile.name : "Ton audio") : (S.svc === "eleven" ? "Ta voix ElevenLabs" : S.svc === "ai33" ? "Ta voix ai33" : "Ta voix MiniMax");
  const d = S.reuse ? (SB && SB.duration) : S.voiceMode === "upload" ? audioDur : S.voiceDur;
  $("#voiceChip").innerHTML = `<span class="pp"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg></span><span class="mini">${bars.map((b) => `<span style="height:${b}%"></span>`).join("")}</span><span><b>${esc(name)}</b>${d ? " · " + fmt(d) : ""}</span>`;
}

/* ================= étape 2 : l'ambiance ================= */
const ART = {
  rappel: { bg: "#E2A15C", sun: "#FFEBC2", g: "#A0643A", x: "30%", y: "16%" }, douaa: { bg: "#2C3566", sun: "#F2C879", g: "#151A38", x: "62%", y: "14%" },
  recits: { bg: "#C99358", sun: "#F7E2BF", g: "#80542F", x: "66%", y: "18%" }, mosquees: { bg: "#2E6E73", sun: "#F6D9A0", g: "#173B3E", x: "22%", y: "14%" },
  sommeil_islam: { bg: "#18253F", sun: "#E2E8F7", g: "#0C1426", x: "70%", y: "12%" },
  enseignements: { bg: "#8A6A45", sun: "#F3D9A8", g: "#4A3622", x: "70%", y: "16%" }, motivation: { bg: "#5A2E22", sun: "#F7B267", g: "#2A140E", x: "26%", y: "18%" },
  reussite: { bg: "#2D3142", sun: "#F2C879", g: "#14161F", x: "62%", y: "14%" },
  matin: { bg: "#F0A65A", sun: "#FFE7B0", g: "#8E4F2E", x: "58%", y: "18%" }, soir: { bg: "#3D3A78", sun: "#F4B06B", g: "#1E1B3F", x: "20%", y: "24%" },
  adoration: { bg: "#D7B66E", sun: "#FFF6DC", g: "#8C6A2B", x: "40%", y: "10%" }, delivrance: { bg: "#3A2321", sun: "#E8613C", g: "#170E0D", x: "64%", y: "20%" },
  decryptage: { bg: "#1F6B45", sun: "#F4F1D0", g: "#0E3A24", x: "62%", y: "14%" }, actu_foot: { bg: "#283A8F", sun: "#FFD36B", g: "#141E52", x: "24%", y: "16%" },
  portrait_foot: { bg: "#B8863B", sun: "#FFF0C9", g: "#5E3F16", x: "46%", y: "12%" }, histoire_foot: { bg: "#3B3B46", sun: "#E9E2CF", g: "#1C1C24", x: "70%", y: "18%" },
  sommeil: { bg: "#1B2A47", sun: "#D8E0F5", g: "#0E1628", x: "70%", y: "12%" }, histoire: { bg: "#C48F57", sun: "#F7E2BF", g: "#7A5230", x: "24%", y: "14%" },
};
function renderMoods() {
  if (!INFO) return;
  s2Texts(); setImgSrc(imgSrc());
  $("#moods").innerHTML = Object.entries(INFO.presets).filter(([, p]) => (p.niche || "christianisme") === niche()).map(([k, p]) => { const a = ART[k] || ART.matin;
    return `<button class="mood ${k === S.preset ? "on" : ""}" data-p="${k}"><span class="art" style="background:${a.bg}"><span class="s" style="background:${a.sun};left:${a.x};top:${a.y}"></span><span class="g" style="background:${a.g}"></span><span class="ck"><svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></span></span><b>${esc(p.label)}</b><span class="d">${esc(p.desc)}</span></button>`; }).join("");
  $$(".mood").forEach((b) => (b.onclick = () => { S.preset = b.dataset.p; S.opts.grade = INFO.presets[S.preset].grade; save(); renderMoods(); renderGrades(); }));
}
$("#rythme").oninput = () => ($("#rythmeVal").textContent = String($("#rythme").value).replace(".", ",") + " s");
/* ---- « Mes ressources » ---- */
function imgSrc() { return S.imgSrc || (niche() === "football" ? "mine" : "stock"); }
// sources de la recherche plan par plan (d'après la chaîne, sinon toutes les sources gratuites)
function webSrcs() {
  const c = chaine(), s = c && c.base === niche() ? c.src : { youtube: true, archives: true, stock: true };
  const out = [];
  if (s.youtube) out.push("youtube");
  if (s.archives) out.push("wiki", "openverse");
  if (s.stock) out.push("stock");
  if (s.web) out.push("brave");
  return out.length ? out : ["youtube", "wiki", "openverse", "stock"];
}
function setImgSrc(v) {
  S.imgSrc = v; save();
  $$("#imgSrcSeg button").forEach((b) => b.classList.toggle("on", b.dataset.src === v));
  $("#mineBox").classList.toggle("hidden", v !== "mine");
  $("#webBox").classList.toggle("hidden", v !== "web");
  if (v === "web") { const L = { youtube: "YouTube", wiki: "Wikimedia Commons", openverse: "Openverse", stock: "Pixabay/Pexels", brave: "tout le web (Brave)" };
    $("#webSrcList").textContent = webSrcs().map((x) => L[x]).join(" · "); }
  const r = $("#rythme"), def = v === "mine" ? (niche() === "football" ? 3.5 : 4.5) : v === "web" ? 4.5 : 9;
  if (!S.rythmeTouched) { r.value = def; $("#rythme").oninput(); }
  $("#prepareBtn").firstChild.textContent = v === "mine" ? "Analyser et préparer " : v === "web" ? "Chercher les images et préparer " : "Préparer le storyboard ";
}
$$("#imgSrcSeg button").forEach((b) => (b.onclick = () => setImgSrc(b.dataset.src)));
$("#rythme").addEventListener("change", () => (S.rythmeTouched = true));
function s2Texts() {
  const foot = niche() === "football";
  $("#s2q").innerHTML = foot ? "Quel type de <span class=\"hl\">vidéo</span>&#8239;?" : niche() === "islam" || niche() === "devperso" || niche() === "general" || niche() === "astro" || niche() === "cinema" ? "Quelle ambiance pour <span class=\"hl\">ta vidéo</span>&#8239;?" : "Quelle ambiance pour <span class=\"hl\">ta prière</span>&#8239;?";
  shotShow(); syncSubPick(); renderStylePick();
  $("#s2sub").textContent = foot ? "Donne tes photos, vidéos et liens : Lumina choisit les meilleurs moments et les place sur ta voix." : "Lumina trouve les vidéos qui vont avec chaque passage et règle les couleurs toute seule.";
}
const resDrop = $("#resDrop");
["dragover", "dragenter"].forEach((e) => resDrop.addEventListener(e, (ev) => { ev.preventDefault(); resDrop.classList.add("over"); }));
["dragleave", "drop"].forEach((e) => resDrop.addEventListener(e, () => resDrop.classList.remove("over")));
resDrop.addEventListener("drop", (ev) => { ev.preventDefault(); LuminaRes.addFiles(ev.dataTransfer.files); });
$("#resFiles").onchange = () => { LuminaRes.addFiles($("#resFiles").files); $("#resFiles").value = ""; };
$("#resLinkAdd").onclick = () => {
  let u = $("#resLink").value.trim().split(/\s+/).find((x) => /youtu|\.com|\.be|https?:/i.test(x)) || $("#resLink").value.trim();
  if (!u) return toast("Colle d'abord le lien de la vidéo.");
  if (!/^https?:\/\//i.test(u)) u = "https://" + u.replace(/^\/+/, "");  // lien copié sans « https:// »
  if (!/^https:\/\/[^\s/]+\.[^\s/]+/i.test(u)) return toast("Ce lien n'est pas lisible : copie-le depuis la barre d'adresse ou le bouton Partager.");
  if (LuminaRes.L.items.some((x) => x.url === u)) { $("#resLink").value = ""; return toast("Ce lien est déjà dans tes ressources ✓"); }
  if (!/(youtube\.com|youtu\.be|x\.com|twitter\.com|tiktok\.com|instagram\.com|facebook\.com|dailymotion\.com)/i.test(u)) toast("Lien ajouté : je vais essayer de le lire.", 2500);
  LuminaRes.addLink(u); $("#resLink").value = ""; toast(/youtu/i.test(u) ? "Vidéo YouTube ajoutée ✓ Elle sera lue quand tu lances la préparation." : "Lien ajouté ✓", 3000);
};
$("#resLink").onkeydown = (e) => { if (e.key === "Enter") $("#resLinkAdd").click(); };
function fmtNote(x) {
  if (!x.w || !x.h || x.kind === "youtube") return "";
  const r = x.w / x.h, notes = [];
  if (r < 1.25) notes.push(r < 0.8 ? "verticale : montrée entière sur fond flouté" : "carrée : montrée entière sur fond flouté");
  else if (r > 2.4) notes.push("très large : montrée entière");
  if (Math.max(x.w, x.h) < 900) notes.push("petite résolution, risque de flou");
  return notes.length ? `<br><span style="color:var(--accent)">${notes.join(" · ")}</span>` : "";
}
/* ---- foot : idées de séquences à aller chercher soi-même ---- */
async function shotScript() {
  let t = ($("#scriptText").value || "").trim() || ($("#ttsText").value || "").trim() || (S.wrScript || "").trim();
  if (!t && S.voiceProject) { try { const v = await dbGet("voices", S.voiceProject); if (v && v.text) t = v.text.trim(); } catch (e) {} }
  return t;
}
function shotKey(t) { return t.length + ":" + t.slice(0, 120); }
function tStr(s) { return Math.floor(s / 60) + ":" + String(Math.floor(s % 60)).padStart(2, "0"); }
function shotShow() {
  const c = chaine(), on = c && c.base === niche() ? !!c.src.youtube : niche() === "football";
  $("#shotBox").classList.toggle("hidden", !on);
  if (on) shotRender();
}
function shotText() {
  return (S.shots && S.shots.items || []).map((x) => `${tStr(x.t)} · ${x.type ? "[" + x.type + "] " : ""}${x.quoi}\n   « ${x.passage} »\n   Recherche : ${x.recherche}${x.plan_b ? "\n   Plan B : " + x.plan_b : ""}`).join("\n\n");
}
function shotRender() {
  const L = (S.shots && S.shots.items) || [], done = (S.shots && S.shots.done) || {};
  $("#shotCopy").classList.toggle("hidden", !L.length);
  $("#shotGo").textContent = L.length ? "Réanalyser" : "Analyser mon script";
  $("#shotList").innerHTML = L.length ? `<p class="meta" style="margin:0">${L.length} idées · coche celles que tu as trouvées. Les minutes sont estimées d'après la longueur du texte.</p>` + L.map((x, i) => {
    const q = encodeURIComponent(x.recherche || x.quoi);
    return `<div class="shx ${done[i] ? "done" : ""}"><div class="xt">${tStr(x.t)}<label><input type="checkbox" data-sd="${i}" ${done[i] ? "checked" : ""}>trouvé</label></div>
      <div><div class="xp">« ${esc(x.passage)} »</div><div class="xq">${x.type ? `<span class="xty">${esc(x.type)}</span>` : ""}${esc(x.quoi)}</div>
      <div class="xk"><code>${esc(x.recherche)}</code><button class="link" data-sc="${i}">Copier</button>
      <a href="https://www.youtube.com/results?search_query=${q}" target="_blank" rel="noopener">YouTube ↗</a>
      <a href="https://x.com/search?q=${q}&f=video" target="_blank" rel="noopener">X ↗</a></div>
      ${x.plan_b ? `<div class="xb">Plan B : ${esc(x.plan_b)}</div>` : ""}${ytCard(i)}</div></div>`;
  }).join("") : "";
  $$("#shotList [data-ya]").forEach((b) => (b.onclick = () => ytToggle(+b.dataset.ya)));
  $$("#shotList [data-yn]").forEach((b) => (b.onclick = () => ytNext(+b.dataset.yn)));
  $$("#shotList [data-sd]").forEach((c) => (c.onchange = () => { S.shots.done = S.shots.done || {}; S.shots.done[c.dataset.sd] = c.checked; save(); c.closest(".shx").classList.toggle("done", c.checked); }));
  $$("#shotList [data-sc]").forEach((b) => (b.onclick = () => { navigator.clipboard.writeText(L[+b.dataset.sc].recherche || ""); toast("Recherche copiée ✓", 1500); }));
}
/* ---- recherche automatique sur YouTube : une vidéo par idée, ajoutée aux ressources ---- */
const YT_MAX = 12;
function ytPick(i) { const f = S.shots && S.shots.found && S.shots.found[i]; if (!f || !f.length) return null; return f[((S.shots.pick || {})[i] || 0) % f.length]; }
function ytIn(url) { return LuminaRes.L.items.some((x) => x.url === url); }
function ytCard(i) {
  if (!S.shots || !S.shots.found) return "";
  const v = ytPick(i);
  if (!v) return `<div class="yfc none">Rien trouvé sur YouTube pour cette idée.</div>`;
  const n = (S.shots.found[i] || []).length, on = ytIn(v.url);
  return `<div class="yfc ${on ? "on" : ""}"><img src="${esc(v.thumb)}" alt="" loading="lazy"><div class="yft"><b>${esc(v.title)}</b><small>${esc(v.channel)}${v.dur ? " · " + tStr(v.dur) : ""}</small></div>
    <div class="yfb"><button class="btn sm ${on ? "ghost" : "dark"}" data-ya="${i}" type="button">${on ? "✓ Ajoutée · Retirer" : "+ Ajouter"}</button>${n > 1 ? `<button class="link" data-yn="${i}" type="button">Autre vidéo</button>` : ""}<a href="${esc(v.url)}" target="_blank" rel="noopener">Voir ↗</a></div></div>`;
}
function ytRemove(url) { const it = LuminaRes.L.items.find((x) => x.url === url); if (it) LuminaRes.remove(it.rid); }
function ytToggle(i) { const v = ytPick(i); if (!v) return; if (ytIn(v.url)) ytRemove(v.url); else LuminaRes.addLink(v.url); shotRender(); }
function ytNext(i) {
  const old = ytPick(i); const wasIn = old && ytIn(old.url);
  S.shots.pick = S.shots.pick || {}; S.shots.pick[i] = ((S.shots.pick[i] || 0) + 1);
  const v = ytPick(i);
  if (wasIn) { const used = (S.shots.items || []).some((_, j) => j !== i && ytPick(j) && ytPick(j).url === old.url); if (!used) ytRemove(old.url); if (v && !ytIn(v.url)) LuminaRes.addLink(v.url); }
  save(); shotRender();
}
async function shotAnalyse(t) {
  const c = chaine();
  const d = await api("/api/shotlist", { body: { script: t, wpm: myWpm(), niche: niche(), sujet: c ? c.sujet : "", consignes: c ? c.consignes : "" } });
  const r = await track(d.job, $("#shotJob"), { slot: "shots" });
  if (!(r && r.items)) throw new Error("L'IA n'a pas pu lire le script.");
  S.shots = { key: shotKey(t), items: r.items, done: {} }; save(); shotRender();
}
$("#shotYt").onclick = async () => {
  const t = await shotScript();
  if ((t.match(/\S+/g) || []).length < 40) return toast("Je n'ai pas trouvé ton script : colle-le en haut de la page, dans « Le texte » de ta voix off.", 5000);
  if (!(INFO && (INFO.keys.gemini || INFO.keys.groq || INFO.keys.claude))) return toast("Ajoute ta clé Claude, Gemini ou Groq dans Réglages.", 4500);
  $("#shotYt").disabled = $("#shotGo").disabled = true;
  try {
    if (!(S.shots && S.shots.items && S.shots.items.length && S.shots.key === shotKey(t))) await shotAnalyse(t);
    const items = S.shots.items.map((x, i) => ({ i, recherche: x.recherche, plan_b: x.plan_b }));
    const d = await api("/api/yt-find", { body: { items } });
    const r = await track(d.job, $("#shotJob"), { slot: "ytfind" });
    if (!(r && r.found)) throw new Error("La recherche YouTube n'a rien donné.");
    S.shots.found = r.found; S.shots.pick = {};
    // on ajoute la meilleure vidéo de chaque idée, sans doublon, jusqu'à YT_MAX vidéos
    let added = 0; const seen = new Set(LuminaRes.L.items.map((x) => x.url));
    S.shots.items.forEach((_, i) => { const v = ytPick(i); if (!v || seen.has(v.url) || added >= YT_MAX) return; seen.add(v.url); LuminaRes.addLink(v.url); added++; });
    save(); shotRender();
    toast(added ? `${added} vidéos YouTube ajoutées à tes ressources ✓ Vérifie-les puis prépare le storyboard.` : "Les vidéos trouvées étaient déjà dans tes ressources.", 6000);
  } catch (e) { toast(e.message, 6000); }
  $("#shotYt").disabled = $("#shotGo").disabled = false;
};
$("#shotCopy").onclick = () => { navigator.clipboard.writeText(shotText()); toast("Liste copiée ✓", 1800); };
$("#shotGo").onclick = async () => {
  const t = await shotScript();
  if ((t.match(/\S+/g) || []).length < 40) return toast("Je n'ai pas trouvé ton script : colle-le en haut de la page, dans « Le texte » de ta voix off.", 5000);
  if (!(INFO && (INFO.keys.gemini || INFO.keys.groq || INFO.keys.claude))) return toast("Ajoute ta clé Claude, Gemini ou Groq dans Réglages.", 4500);
  $("#shotGo").disabled = true;
  try {
    const c = chaine();
    const d = await api("/api/shotlist", { body: { script: t, wpm: myWpm(), niche: niche(), sujet: c ? c.sujet : "", consignes: c ? c.consignes : "" } });
    const r = await track(d.job, $("#shotJob"), { slot: "shots" });
    if (r && r.items) { S.shots = { key: shotKey(t), items: r.items, done: {} }; save(); shotRender(); toast(r.items.length + " idées de séquences ✓"); }
  } catch (e) { toast(e.message, 6000); }
  $("#shotGo").disabled = false;
};
LuminaRes.onChange((items) => {
  $("#resList").innerHTML = items.map((x) => `<div class="ritem ${x.status === "err" ? "err" : ""}" data-r="${x.rid}"><div class="rt" style="${x.thumb ? `background-image:url('${x.thumb}')` : ""}">${x.thumb ? "" : x.kind === "youtube" ? "Lien" : "…"}</div>
    <span class="tag">${x.kind === "image" ? "Photo" : x.kind === "youtube" ? (x.meta ? "YouTube" : "Lien") : "Vidéo"}</span><button class="rx" title="Retirer">✕</button>
    <div class="rn"><b title="${esc(x.name)}">${esc(x.meta ? x.meta.title : x.title || x.name)}</b><small>${x.status === "err" ? esc(x.err || "illisible") : x.kind === "image" ? `${x.w}×${x.h}` : x.dur ? LuminaRes.fmtT(x.dur) + (x.note ? " · arrêts sur image" : "") : x.kind === "youtube" ? (x.author ? esc(x.author) + " · " : "") + "vidéo lue au moment de préparer" : "lecture…"}${fmtNote(x)}</small>${x.status === "err" ? "" : `<input class="rlab" placeholder="${x.kind === "image" ? "Qui / quoi ? ex. Vinicius" : "Qui / quoi ? ex. Mbappé, Bellingham"}" value="${esc(x.label || "")}" maxlength="120">`}</div></div>`).join("");
  saveResDraft();
  $$("#resList .rlab").forEach((inp) => (inp.oninput = () => { LuminaRes.setLabel(inp.closest(".ritem").dataset.r, inp.value); saveResDraft(); }));
  $$("#resList .rx").forEach((b) => (b.onclick = () => LuminaRes.remove(b.closest(".ritem").dataset.r)));
  const v = items.filter((x) => x.kind !== "image").length, ph = items.length - v;
  $("#resInfo").textContent = items.length ? `${ph} photo(s) · ${v} vidéo(s) ou lien(s). Lumina regardera tout et choisira les meilleurs moments. Écris qui est sur chaque image (ex. « Vinicius ») : elle passera quand la voix en parle.` : "";
  if (S.shots && S.shots.found && !$("#shotBox").classList.contains("hidden")) shotRender();
});
// tes ressources sont gardées dans le navigateur : rien à réimporter après un échec ou un rechargement
let resSaveT = null, resRestoring = false;
function saveResDraft() {
  if (resRestoring) return;
  clearTimeout(resSaveT);
  resSaveT = setTimeout(async () => { const ok = await dbPut("res", { id: "draft", at: Date.now(), ...LuminaRes.snapshot() }); if (!ok && LuminaRes.L.items.length) toast("Mémoire du navigateur pleine : tes ressources ne sont pas toutes gardées.", 4000); }, 800);
}
async function restoreResDraft() {
  const d = await dbGet("res", "draft");
  if (d && d.items && d.items.length && !LuminaRes.L.items.length) { resRestoring = true; const n = LuminaRes.restore(d); resRestoring = false; if (n) toast(`${n} ressource(s) retrouvée(s) ✓`, 2500); }
}
async function resForProject(pid) { // ressources gardées pour ce projet précis
  const d = await dbGet("res", "p_" + pid);
  if (!d) return 0;
  resRestoring = true; const n = LuminaRes.restore(d); resRestoring = false; saveResDraft(); return n;
}
restoreResDraft();
$("#back1").onclick = () => screen(S.reuse ? "s3" : "s1");
/* ---- format : vidéo longue 16:9 ou Short 9:16 ---- */
function newDur() { return S.reuse ? (SB && SB.duration) : S.voiceMode === "upload" ? audioDur : S.voiceDur; }
function fmtInit() {
  const f = S.reuse ? projFmt(S.reuse) : (S.newFmt || "16:9");
  $$("#fmtSeg button").forEach((b) => { b.classList.toggle("on", b.dataset.f === f); b.onclick = () => { if (S.reuse) setProjFmt(S.reuse, b.dataset.f); else { S.newFmt = b.dataset.f; save(); } fmtInit(); }; });
  const d = newDur();
  $("#fmtNote").textContent = f === "9:16" ? (d && d > 180 ? `Attention : ta voix dure ${fmt(d)}. YouTube n'accepte en Short que les vidéos de 3 minutes maximum.` : "1080 × 1920, image recadrée au centre, sous-titres au milieu. 3 minutes maximum pour un Short.") : "1920 × 1080, le format des vidéos YouTube classiques.";
  $("#fmtNote").style.color = f === "9:16" && d > 180 ? "var(--err)" : "";
}
$("#prepareBtn").onclick = async () => {
  if (!S.reuse) {
    if (S.voiceMode === "upload" && !audioFile) { toast("Importe d'abord ta voix off, tout en haut de la page."); window.scrollTo({ top: 0, behavior: "smooth" }); return; }
    if (S.voiceMode === "minimax" && !S.voiceProject) { toast("Génère d'abord ta voix, tout en haut de la page."); window.scrollTo({ top: 0, behavior: "smooth" }); return; }
    if (S.voiceMode === "write") { toast("Écris le script, puis clique sur « Générer la voix avec ce script »."); window.scrollTo({ top: 0, behavior: "smooth" }); return; }
    if (S.voiceMode === "saved") { toast("Choisis un audio gardé, tout en haut de la page."); window.scrollTo({ top: 0, behavior: "smooth" }); return; }
  }
  const wantFmt = S.reuse ? projFmt(S.reuse) : (S.newFmt || "16:9");
  const fd = new FormData();
  if (S.reuse) fd.append("from_project", S.reuse);
  else if (S.voiceMode === "minimax") { if (!S.voiceProject) return screen("s1"); fd.append("voice_project", S.voiceProject); }
  else {
    if (!audioFile) { toast("Importe à nouveau ton audio."); return screen("s1"); }
    fd.append("script", $("#scriptText").value); fd.append("transcribe", $("#transcribe").checked ? "1" : "0");
  }
  const mine = imgSrc() === "mine";
  if (mine && !LuminaRes.L.items.filter((x) => x.status !== "err").length) return toast("Ajoute tes photos, vidéos ou liens dans « Mes ressources ».");
  if (mine && !canLocal()) return toast("Le mode « Mes ressources » demande Google Chrome à jour sur ordinateur.", 6000);
  const web = imgSrc() === "web";
  if (mine) fd.append("mode", "ressources");
  if (web) { fd.append("mode", "web"); fd.append("srcs", webSrcs().join(",")); }
  if (!mine && !web && !$("#srcPexels").checked && !$("#srcPixabay").checked) return toast("Coche au moins une banque de vidéos.");
  { const c = chaine(); if (c && c.base === niche()) { fd.append("chaine", c.name); fd.append("sujet", c.sujet || ""); fd.append("consignes", c.consignes || "");
    fd.append("blur", c.opts.blur ? "1" : "0"); fd.append("goals", c.opts.goals ? "1" : "0"); fd.append("kin", c.opts.kin ? "1" : "0"); } }
  { const st = S.curStyle && styleById(S.curStyle); if (st) fd.append("style", JSON.stringify(st.fiche)); }
  fd.append("preset", S.preset); fd.append("rythme", $("#rythme").value); fd.append("title", $("#projTitle").value || (SB && S.reuse ? SB.title : ""));
  fd.append("sources", [$("#srcPexels").checked && "pexels", $("#srcPixabay").checked && "pixabay"].filter(Boolean).join(","));
  $("#prepareBtn").disabled = true;
  screen("wait", "prep"); $("#waitTitle").textContent = "Envoi de l'audio…"; $("#waitMsg").textContent = "Selon ta connexion, ça peut prendre un moment."; $("#waitSteps").innerHTML = "";
  try {
    const blob = await audioBlobFor();
    if (!S.reuse && S.voiceMode === "upload" && audioParts.length > 1) {
      $("#waitPct").textContent = "0 %";
      await wakeServer((s) => { $("#waitMsg").textContent = `Le serveur se réveille… (${s} s)`; });
      const list = [], N = audioParts.length;
      for (let n = 0; n < N; n++) {
        const u = await uploadAudio(audioParts[n].file, audioParts[n].file.name, (p, m) => {
          const g = (n + p) / N; $("#waitBar").style.width = (g * 100).toFixed(1) + "%"; $("#waitPct").textContent = Math.round(g * 100) + " %";
          $("#waitMsg").textContent = `Partie ${n + 1}/${N} — ${m}`;
        });
        list.push(u);
      }
      fd.append("parts", JSON.stringify(list));
      fd.append("auto_order", $("#autoOrder").checked ? "1" : "0");
      fd.append("gap", $("#partsGap").value);
    } else if (!S.reuse && S.voiceMode === "upload") { $("#waitPct").textContent = "0 %"; await attachAudio(fd, audioFile, audioFile.name); }
    else await wakeServer((s) => { $("#waitMsg").textContent = `Le serveur se réveille… (${s} s)`; });
    let d;
    try { d = await api("/api/project", { body: fd }); }
    catch (e) {
      if (!/introuvable|n'existe plus/i.test(e.message) || !blob) throw e;
      // le serveur a oublié la voix ou le projet : on renvoie la copie gardée dans le navigateur
      const fd2 = new FormData();
      for (const [k, v] of fd.entries()) if (k !== "voice_project" && k !== "from_project") fd2.append(k, v);
      await attachAudio(fd2, blob, "voix.mp3");
      if (!fd2.get("script")) { const v = await dbGet("voices", S.voiceProject); if (v && v.text) fd2.append("script", v.text); }
      d = await api("/api/project", { body: fd2 });
    }
    S.project = d.project; S.reuse = null; setProjFmt(d.project, wantFmt); save();
    if (d.need === "frames") await dbPut("res", { id: "p_" + d.project, at: Date.now(), ...LuminaRes.snapshot() });
    if (d.need === "frames") d.job = await prepareResources(d.project);
    const r = web ? await liveScreen(d.job) : await waitScreen("prep", d.job);
    if (r) {
      let keep = blob;
      if (audioParts.length > 1 || !keep) { try { const a = await fetch(`/api/project/${d.project}/audio?pw=${pw()}`); if (a.ok) keep = await a.blob(); } catch (e) {} }
      await backupProject(d.project, keep); await openStudio(d.project);
      if (SB && SB.parts_note) toast(SB.parts_note, 7000);
    }
  } catch (e) { toast(e.message, 5000); screen("s2"); }
  $("#prepareBtn").disabled = false;
};

async function prepareResources(pid) {
  const show = (p, m, title) => { if (title) $("#waitTitle").textContent = title; $("#waitMsg").textContent = m; $("#waitBar").style.width = (p * 100).toFixed(1) + "%"; $("#waitPct").textContent = Math.round(p * 100) + " %"; };
  const items = LuminaRes.L.items;
  // 1. les liens
  const links = items.filter((x) => x.kind === "youtube" && !x.meta && x.status !== "err");
  if (links.length) await ensureYt();
  for (let k = 0; k < links.length; k++) {
    const it = links[k];
    show(k / Math.max(1, links.length), `Lien ${k + 1}/${links.length} : lecture…`, "Lecture de tes liens…");
    try {
      const r = await api(`/api/project/${pid}/link`, { body: { url: it.url } });
      const j = await poll(r.job, (j) => show((k + j.progress) / links.length, `Lien ${k + 1}/${links.length} : ${j.message || "…"}`));
      if (!j || j.status !== "termine") throw new Error(j ? j.error || "lecture impossible" : "lecture perdue");
      const meta = j.result;
      if (meta.kind === "file") {
        show((k + 0.9) / links.length, `Lien ${k + 1}/${links.length} : récupération de la vidéo…`);
        const blob = await (await fetch(`/api/project/${pid}/link/${meta.lid}/file?pw=${pw()}`, { headers: headers(false) })).blob();
        const f = new File([blob], (meta.title || "video").replace(/[^\p{L}\p{N} _-]+/gu, "").slice(0, 60) + ".mp4", { type: "video/mp4" });
        LuminaRes.remove(it.rid);
        await LuminaRes.addFiles([f]);
      } else { it.meta = meta; it.lid = meta.lid; it.dur = meta.duration; it.name = meta.title; }
    } catch (e) { it.status = "err"; it.err = e.message; }
  }
  const bad = links.filter((x) => x.status === "err");
  if (bad.length) {
    const why = bad.map((x, i) => `${i + 1}. ${x.url}\n   → ${x.err}`).join("\n");
    const needYt = bad.some((x) => /robot|Connexion YouTube/.test(x.err || ""));
    if (needYt && await uiAsk("YouTube demande de prouver que tu n'es pas un robot", "Connecte ton compte YouTube une seule fois (2 minutes) dans Réglages, puis relance la préparation.", "Ouvrir Réglages", "Voir les autres choix")) {
      bad.forEach((x) => { x.status = "wait"; }); go("reglages"); setTimeout(() => $("#ytCard").scrollIntoView({ behavior: "smooth" }), 100);
      throw new Error("Connecte ton compte YouTube dans Réglages, puis relance la préparation.");
    }
    const ok = await uiAsk(`${bad.length} lien${bad.length > 1 ? "s n'ont" : " n'a"} pas pu être lu${bad.length > 1 ? "s" : ""}`, why + "\n\nTu peux continuer sans, ou revenir pour réessayer ou importer la vidéo en fichier.", `Continuer sans ${bad.length > 1 ? "ces vidéos" : "cette vidéo"}`, "Revenir");
    if (!ok) { bad.forEach((x) => { x.status = "wait"; }); throw new Error("Montage arrêté : un ou plusieurs liens n'ont pas pu être lus."); }
  }
  // 2. les vignettes
  show(0, "Préparation des images…", "Lumina regarde tes ressources");
  const frames = await LuminaRes.extract((p, m) => show(p * 0.7, m), null, pid);
  if (!frames.length) throw new Error("Aucune image utilisable dans tes ressources.");
  const chosen = LuminaRes.select(frames, 216); // 24 planches : l'IA les regarde toutes sans dépasser la limite gratuite de Groq
  await LuminaRes.upload(pid, chosen, headers(false), (p, m) => show(0.7 + p * 0.3, m));
  const st = await api(`/api/project/${pid}/start`, { body: {} });
  return st.job;
}

/* ================= étape 3 : le studio ================= */
const pv = $("#pv"), au = $("#voiceAudio");
async function openStudio(pid) {
  setTimeout(() => { try { if (SB) LuminaLocal.loadPhotos([].concat(...(SB.overlays || []).map((x) => x.photos || []))); } catch (e) {} }, 1500);
  setTimeout(() => { try { if (SB) LuminaLocal.loadMaps(SB.overlays || [], headers(false)).then(() => drawOv()); } catch (e) {} }, 1200);
  try { SB = await api("/api/project/" + pid); }
  catch (e) {
    if (/introuvable/i.test(e.message) && await restoreProject(pid)) {
      try { SB = await api("/api/project/" + pid); toast("Projet restauré depuis ta sauvegarde ✓", 3500); }
      catch (e2) { SB = null; }
    }
    if (!SB || SB.id !== pid) {
      if (/introuvable/i.test(e.message)) {
        S.project = null; save();
        const n = await resForProject(pid);
        toast("Le serveur a oublié ce projet. Ton audio est gardé (« Mes audios gardés »)" + (n ? `, et tes ${n} photos, vidéos et liens sont déjà remis à l'étape 2 : tu n'as rien à réimporter.` : "."), 8000);
        setMode("saved");
      }
      else toast(e.message, 5000);
      screen("s1"); return;
    }
  }
  projChaine(SB);
  screen("s3"); remember(SB);
  ensureBackup(pid);
  $("#player").classList.toggle("vert", projFmt(pid) === "9:16");
  sdTabsInit(); mtlSize(); try { bindOpts(); syncMusicUI(); $("#sigInput").value = sigNow(); } catch (e) {}
  $("#stTitle").textContent = SB.title || (INFO && INFO.presets[SB.preset] ? INFO.presets[SB.preset].label : "Ma vidéo");
  const srcs = {}; SB.scenes.forEach((s) => s.clip && (srcs[s.clip.src] = (srcs[s.clip.src] || 0) + 1));
  $("#stMeta").textContent = `${INFO && INFO.presets[SB.preset] ? INFO.presets[SB.preset].label : ""} · ${fmt(SB.duration)} · ${SB.scenes.length} plans`;
  warmWatch(SB.id);
  $("#tlInfo").textContent = Object.entries(srcs).map(([k, v]) => `${v} ${k}`).join(" · ");
  $("#warnings").innerHTML = (SB.warnings || []).map((w) => `<div class="warn">${esc(w)}</div>`).join("");
  if (SB.mode === "web" && (SB.credits || []).length) {
    const by = {}; SB.scenes.forEach((x) => { if (x.clip) by[x.clip.src] = (by[x.clip.src] || 0) + 1; });
    const sum = Object.entries(by).map(([k, n]) => `${WEBL[k] || (k === "pixabay" ? "Pixabay" : k === "pexels" ? "Pexels" : k)} ${n}`).join(" · ");
    $("#warnings").insertAdjacentHTML("beforeend", `<div class="warn info">Images trouvées plan par plan : ${esc(sum)}. <button class="link" id="credCopy" type="button">Copier les crédits pour la description</button> <span class="meta">Avant de publier, vérifie que tu as le droit d'utiliser chaque extrait.</span></div>`);
    $("#credCopy").onclick = () => navigator.clipboard.writeText("Sources des images :\n" + SB.credits.map((c) => "• " + c).join("\n")).then(() => toast("Crédits copiés ✓ Colle-les dans la description YouTube.", 3500));
  }
  if (SB.mode === "ressources" && LuminaRes.missing(SB.resources).length) await resForProject(pid); // fichiers retrouvés tout seuls
  drawMissing();
  if (!S.opts.grade && INFO) S.opts.grade = INFO.presets[SB.preset].grade;
  renderGrades(); drawChaps(); drawStrip(); drawOvList(); syncSubs();
  au.src = `/api/project/${pid}/audio?pw=${pw()}`;
  cur = -1; selectScene(0, false); updateTime();
  try { PEAKS = (await api(`/api/project/${pid}/peaks`)).peaks || []; } catch (e) { PEAKS = []; }
  drawWave(); drawMtl();
}
function drawMissing() {
  if (!SB || SB.mode !== "ressources") return;
  const miss = LuminaRes.missing(SB.resources);
  const old = $("#missBox"); if (old) old.remove();
  if (!miss.length) return;
  $("#warnings").insertAdjacentHTML("beforeend", `<div class="warn" id="missBox">Pour le montage, Lumina a besoin de tes fichiers (${miss.length}) : ${esc(miss.slice(0, 4).map((r) => r.name).join(", "))}${miss.length > 4 ? "…" : ""}. <label class="btn ghost sm" style="margin-left:8px">Rattacher mes fichiers<input type="file" multiple hidden id="missIn"></label></div>`);
  $("#missIn").onchange = () => { const n = LuminaRes.attach(SB.resources, $("#missIn").files); toast(n ? `${n} fichier(s) rattaché(s) ✓` : "Ces fichiers ne correspondent pas (même nom et même taille).", 4000); drawMissing(); if (SB.scenes[cur]) showPreview(SB.scenes[cur].clip); };
}
function drawChaps() {
  $("#chaps").innerHTML = SB.blocks.map((b, i) => `<button data-b="${i}" style="flex:${Math.max(0.6, b.end - b.start)}" title="${esc(b.title)}">${esc(b.title || "Partie " + (i + 1))}</button>`).join("");
  $$("#chaps button").forEach((b) => (b.onclick = () => seek(SB.blocks[+b.dataset.b].start)));
}
function shotHTML(s, on) {
  if (!s.clip) return `<button class="shot empty" data-i="${s.i}">vide</button>`;
  const fxl = s.fx === "arret" ? " ⏸" : s.tr === "flash" ? " ⚡" : "";
  return `<button class="shx ${on ? "on" : ""}" data-i="${s.i}" title="${fmt(s.start)} · ${esc(s.clip.d || s.query || "")}"><img loading="lazy" src="${esc(s.clip.thumb)}" alt=""><span>${fmt(s.start)}${fxl}</span></button>`;
}
function drawStrip() {
  $("#strip").innerHTML = SB.scenes.map((s) => shotHTML(s, false)).join("");
  $("#strip").onclick = (e) => { const b = e.target.closest(".shx"); if (!b) return; const i = SB.scenes.findIndex((s) => s.i === +b.dataset.i); selectScene(i, true); };
}
function drawWave() {
  const n = window.innerWidth < 700 ? 70 : 140;
  const src = PEAKS.length ? PEAKS : Array.from({ length: n }, (_, i) => 0.3 + Math.abs(Math.sin(i * 0.4)) * 0.5);
  const vals = Array.from({ length: n }, (_, i) => { const a = Math.floor(i * src.length / n), b = Math.max(a + 1, Math.floor((i + 1) * src.length / n)); return Math.max(...src.slice(a, b)); });
  $("#wave").innerHTML = vals.map((v) => `<span style="height:${Math.max(6, v * 100).toFixed(0)}%"></span>`).join("");
  lastPast = -1; updateTime();
}
function sceneAt(t) { let lo = 0, hi = SB.scenes.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (SB.scenes[m].start <= t) lo = m; else hi = m - 1; } return lo; }
function selectScene(i, doSeek) {
  if (!SB || !SB.scenes[i]) return;
  const s = SB.scenes[i];
  if (doSeek) { au.currentTime = s.start + 0.01; }
  if (i !== cur) {
    const old = $(`#strip .shot.on`); if (old) old.classList.remove("on");
    const el = $(`#strip .shot[data-i="${s.i}"]`);
    if (el) { el.classList.add("on"); const st = $("#strip"); st.scrollTo({ left: el.offsetLeft - st.clientWidth / 2 + el.clientWidth / 2, behavior: "smooth" }); }
    cur = i;
    $$("#chaps button").forEach((b) => b.classList.toggle("on", +b.dataset.b === s.block));
    const ch = SB.blocks[s.block]; $("#pcap").textContent = ch ? ch.title : "";
    showPreview(s.clip);
    drawSide();
  }
  if (doSeek) updateTime();
}
const RES_URL = new Map();
function resURL(rid) { if (!RES_URL.has(rid)) { const f = LuminaRes.fileOf(rid); if (f) RES_URL.set(rid, URL.createObjectURL(f)); } return RES_URL.get(rid); }
function showPreview(c) {
  const img = $("#pvimg");
  if (!c) return;
  if (c.src !== "mine" && c.preview) { img.classList.remove("on"); $("#pvfade").classList.add("on"); pv.src = c.preview; pv.play().catch(() => {}); pv.oncanplay = () => $("#pvfade").classList.remove("on"); return; }
  if (c.src !== "mine") {
    // plans trouvés sur le web (YouTube, archives, banques d'images) : avant, l'aperçu restait noir.
    // On montre tout de suite l'image du plan, puis, pour YouTube, le vrai passage découpé par le serveur.
    pv.removeAttribute("src"); pv.load(); pv.oncanplay = null; pv.onloadedmetadata = null;
    img.src = c.thumb || c.url || ""; img.classList.add("on");
    const want = c.key; img.dataset.want = want;
    if (c.kind === "youtube" && SB) {
      const hd = new Image();
      hd.onload = () => { if (img.dataset.want === want) img.src = hd.src; };
      hd.src = `/api/project/${SB.id}/ythd/${encodeURIComponent(c.key)}.jpg?pw=${pw()}`;
      const s = SB.scenes[cur];
      if (s) {
        pv.src = `/api/project/${SB.id}/clip/${s.i}?res=${(S.opts && S.opts.res) || "1080"}&pw=${pw()}`;
        pv.oncanplay = () => { if (img.dataset.want !== want) return; img.classList.remove("on"); if (!au.paused) pv.play().catch(() => {}); };
      }
    } else if (c.kind === "image" && c.url) {
      const big = new Image(); big.onload = () => { if (img.dataset.want === want) img.src = big.src; }; big.src = c.url;
    }
    return;
  }
  const u = c.kind !== "youtube" ? resURL(c.rid) : null;
  if (u && c.kind === "video") {
    img.classList.remove("on"); pv.src = u; pv.oncanplay = null;
    pv.onloadedmetadata = () => { pv.currentTime = c.t || 0; pv.play().catch(() => {}); };
  } else {
    pv.removeAttribute("src"); pv.load(); img.src = c.kind === "image" && u ? u : c.thumb; img.classList.add("on");
    if (c.kind === "youtube" && SB) { // la vignette YouTube est minuscule : on charge la vraie image nette du moment
      const want = c.key, hd = new Image();
      hd.onload = () => { if (img.dataset.want === want) img.src = hd.src; };
      img.dataset.want = want; hd.src = `/api/project/${SB.id}/ythd/${encodeURIComponent(c.key)}.jpg?pw=${pw()}`;
    }
  }
}
const WEBL = { youtube: "YouTube", wiki: "Wikimedia Commons", openverse: "Openverse", brave: "Web (Brave)" };
function drawSide() {
  const s = SB.scenes[cur]; if (!s) return;
  $("#scTitle").textContent = `Plan à ${fmt(s.start)} · ${(s.end - s.start).toFixed(1).replace(".", ",")} s`;
  const l = $("#scLink");
  if (s.clip && s.clip.src === "mine") { l.textContent = [s.clip.d, s.clip.name ? "· " + s.clip.name + (s.clip.kind !== "image" ? " à " + fmt(s.clip.t) : "") : ""].filter(Boolean).join(" "); l.removeAttribute("href"); }
  else if (s.clip && WEBL[s.clip.src]) { l.textContent = `${WEBL[s.clip.src]}${s.clip.kind === "youtube" ? " à " + fmt(s.clip.t) : ""} · ${s.clip.d || s.clip.name || ""}${s.clip.license && s.clip.src !== "youtube" ? " · " + s.clip.license : ""}`; l.href = s.clip.page || "#"; }
  else { l.textContent = s.clip ? `${s.clip.src} · ${s.query || ""}` : ""; l.href = s.clip ? s.clip.page : "#"; }
  $("#altQuery").value = "";
  const mineMode = SB.mode === "ressources";
  $("#altQuery").placeholder = mineMode ? "Chercher dans tes images : but, supporters, Dembélé…" : "Chercher : candle, cross, sunrise…";
  $("#altHint").textContent = mineMode ? "Cherche en français, parmi tes photos et vidéos." : SB.mode === "web" ? "En anglais : archives, photos et banques gratuites (ex. Thomas Sankara 1984)." : "En anglais, la recherche trouve plus de vidéos.";
  const alts = s.alts || [];
  const lab = (c) => (c.src === "mine" || WEBL[c.src] ? (c.kind === "image" ? "photo" : c.kind === "youtube" ? fmt(c.t) : Math.round(c.dur) + " s") : Math.round(c.dur) + " s");
  $("#alts").innerHTML = alts.length ? alts.slice(0, 9).map((c) => `<button class="shot" data-k="${esc(c.key)}" title="${esc(c.d || c.src)}"><img loading="lazy" src="${esc(c.thumb)}" alt=""><span>${lab(c)}</span></button>`).join("") : `<p class="meta">Pas d'autre proposition : fais une recherche.</p>`;
  $$("#alts .shot").forEach((b) => {
    b.onclick = () => swapScene(b.dataset.k);
    b.onmouseenter = () => { const c = alts.find((x) => x.key === b.dataset.k); if (c && au.paused) showPreview(c); };
    b.onmouseleave = () => { if (au.paused && s.clip) showPreview(s.clip); };
  });
}
async function swapScene(key) {
  const s = SB.scenes[cur];
  try { const ns = await api(`/api/project/${SB.id}/scene/${s.i}`, { body: { key } }); applyScene(ns); toast("Plan remplacé ✓"); backupSoon(SB.id); }
  catch (e) { toast(e.message, 4000); }
}
function applyScene(ns) {
  const idx = SB.scenes.findIndex((x) => x.i === ns.i); SB.scenes[idx] = ns;
  const el = $(`#strip .shot[data-i="${ns.i}"]`); if (el) el.outerHTML = shotHTML(ns, idx === cur);
  if (idx === cur) { const c = cur; cur = -1; selectScene(c, false); }
}
$("#altSearch").onclick = async () => {
  const q = $("#altQuery").value.trim(); if (!q) return;
  $("#altSearch").disabled = true;
  try { const ns = await api(`/api/project/${SB.id}/scene/${SB.scenes[cur].i}`, { body: { query: q } }); SB.scenes[cur] = ns; drawSide(); $("#altQuery").value = q; backupSoon(SB.id); if (!(ns.alts || []).length) toast("Rien trouvé, essaie un autre mot (en anglais)."); }
  catch (e) { toast(e.message, 4500); }
  $("#altSearch").disabled = false;
};
$("#altQuery").onkeydown = (e) => { if (e.key === "Enter") $("#altSearch").click(); };

/* lecteur */
let lastPast = -1, raf = 0;
function updateTime() {
  if (!SB) return;
  const t = au.currentTime || 0, d = SB.duration || 1;
  $("#seekFill").style.width = (t / d * 100) + "%";
  $("#tc").textContent = `${fmt(t)} / ${fmt(d)}`;
  const spans = $("#wave").children, past = Math.floor(t / d * spans.length);
  if (past !== lastPast) { for (let k = 0; k < spans.length; k++) spans[k].classList.toggle("past", k < past); lastPast = past; }
  const i = sceneAt(t); if (i !== cur) selectScene(i, false);
  drawOv(); mtlHead();
}
function loop() { updateTime(); if (!au.paused) raf = requestAnimationFrame(loop); }
$("#playBtn").onclick = () => { if (au.paused) { au.play().catch((e) => toast("Lecture impossible : " + e.message)); } else au.pause(); };
au.onplay = () => { $("#playIc").innerHTML = `<path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/>`; pv.play().catch(() => {}); loop(); };
au.onpause = () => { $("#playIc").innerHTML = `<path d="M8 5v14l11-7z"/>`; cancelAnimationFrame(raf); };
au.onended = au.onpause;
function pausePlayer() { try { au.pause(); } catch (e) {} }
// changer d'étape ou de page coupe tous les sons en cours (voix, extraits, musiques)
function stopAllAudio() {
  try { au.pause(); } catch (e) {}
  try { vPlayer.pause(); } catch (e) {}
  document.querySelectorAll("audio, video").forEach((a) => { try { if (!a.paused) a.pause(); } catch (e) {} });
}
function seek(t) { au.currentTime = Math.max(0, Math.min(SB.duration - 0.05, t)); updateTime(); }
function clickSeek(el, e) { const r = el.getBoundingClientRect(); seek((e.clientX - r.left) / r.width * SB.duration); }
$("#seek").onclick = (e) => clickSeek($("#seek"), e);
$("#wave").onclick = (e) => clickSeek($("#wave"), e);
document.addEventListener("keydown", (e) => {
  const tag = document.activeElement.tagName;
  if (!SB || !$("#s3").offsetParent || document.body.dataset.view !== "studio" || !$("#askM").classList.contains("hidden") || /INPUT|TEXTAREA|SELECT/.test(tag) || (tag === "BUTTON" && e.code === "Space")) return;
  if (e.code === "Space") { e.preventDefault(); $("#playBtn").click(); }
  if (e.key === "ArrowRight") selectScene(Math.min(SB.scenes.length - 1, cur + 1), true);
  if (e.key === "ArrowLeft") selectScene(Math.max(0, cur - 1), true);
});

/* réglages du montage */
function renderGrades() {
  if (!INFO) return;
  const g = S.opts.grade || "chaud";
  $("#grades").innerHTML = Object.entries(INFO.grades).map(([k, v]) => `<button data-g="${k}" class="${k === g ? "on" : ""}">${esc(v.split(" (")[0])}</button>`).join("");
  $$("#grades button").forEach((b) => (b.onclick = () => { S.opts.grade = b.dataset.g; save(); renderGrades(); }));
}
function bindOpts() {
  const o = S.opts;
  ["pan", "vignette", "particles", "leaks", "grain", "bands"].forEach((k) => { $("#" + k).checked = optOn(k); $("#" + k).onchange = () => { o[k] = $("#" + k).checked; save(); }; });
  $("#fxlvl").value = o.fxlvl || "leger"; $("#fxlvl").onchange = () => { o.fxlvl = $("#fxlvl").value; save(); };
  $("#fade").value = o.fade; $("#fadeVal").textContent = String(o.fade).replace(".", ",") + " s";
  $("#fade").oninput = () => { o.fade = +$("#fade").value; $("#fadeVal").textContent = String(o.fade).replace(".", ",") + " s"; save(); };
  $("#mvol").value = o.mvol; $("#mvolVal").textContent = mvolLabel(o.mvol);
  $("#mvol").oninput = () => { o.mvol = +$("#mvol").value; if (Math.abs(o.mvol - 18) <= 1) o.mvol = 18; $("#mvolVal").textContent = mvolLabel(o.mvol); save(); syncMusicUI(); };
  $$("#resSeg button").forEach((b) => { b.classList.toggle("on", b.dataset.res === o.res); b.onclick = () => { o.res = b.dataset.res; save(); bindOpts(); }; });
  $("#musicSel").onchange = () => setMusic($("#musicSel").value);
  syncMusicUI();
  const local = canLocal(), w = whereNow();
  $$("#whereSeg button, #whereTop button").forEach((b) => { b.classList.toggle("on", b.dataset.where === w); b.disabled = b.dataset.where === "local" && !local; b.onclick = () => { setWhere(b.dataset.where); bindOpts(); }; });
  const onLocal = w === "local";
  $("#whereNote").innerHTML = !local ? "Le montage sur ton ordinateur demande Google Chrome à jour sur un ordinateur."
    : onLocal ? "Ton ordinateur fait le montage (garde l'onglet ouvert), avec tous les textes à l'écran et sous-titres. Il télécharge environ <b>" + (o.res === "720" ? "0,7 à 1" : "1,5 à 2,5") + " Go par heure</b> de vidéo."
    : "Le serveur fait tout le montage : images, fondus, couleurs, voix, musique, <b>sous-titres, versets et phrases fortes au centre</b>, et ta signature. Il reprend là où il s'est arrêté en cas de coupure.";
}
/* où faire le montage : retenu par niche ; la prière (christianisme) part sur le serveur par défaut */
function whereNiche() { return (SB && SB.niche) || niche(); }
function whereNow() {
  if (!canLocal()) return "server";
  if (SB && projFmt(SB.id) === "9:16") return "local";
  const n = whereNiche(), w = (S.whereBy || {})[n];
  if (w) return w;
  return n === "christianisme" ? "server" : "local";
}
/* signature dorée en haut à droite : retenue par chaîne */
function sigNow() {
  const c = chaine(), k = c ? c.id : whereNiche(), m = S.sigBy || {};
  if (k in m) return (m[k] || "").trim();
  return whereNiche() === "christianisme" ? "Dieu Sauve" : "";   // nom de la chaîne prière par défaut
}
$("#sigInput").oninput = () => { const c = chaine(); S.sigBy = S.sigBy || {}; S.sigBy[c ? c.id : whereNiche()] = $("#sigInput").value.slice(0, 40); save(); };
function setWhere(w) { S.whereBy = S.whereBy || {}; S.whereBy[whereNiche()] = w; S.opts.where = w; save(); }
$("#changeMood").onclick = () => { S.reuse = SB.id; save(); drawVoiceChip(); $("#projTitle").value = SB.title || ""; renderMoods(); screen("s2"); };
$("#newVideo").onclick = newVideo;

/* ================= textes à l'écran ================= */
function ovLabel() { return (SB && SB.niche) === "islam" ? "Le Saint Coran" : "La Parole de Dieu"; }
function introTitle() {
  if (S.introTitles && S.introTitles[SB.id]) return S.introTitles[SB.id];
  const pk = (S.packs || {})[SB.id];
  return (pk && pk.titres && pk.titres[0]) || SB.title || "";
}
function bookends() {
  if (!SB || !optOn("bookends")) return [];
  const foot = SB.niche === "football", isl = SB.niche === "islam", theme = foot ? SB.preset : "";
  const P = INFO && INFO.presets[SB.preset], out = [];
  const title = introTitle();
  if (title) out.push({ kind: "intro", t: 0.4, dur: 4.6, text: title, sub: P ? P.label : "", theme, on: true });
  const end = Math.max(8, SB.duration - 7.5);
  out.push({ kind: "outro", t: end, dur: Math.min(7, SB.duration - end), theme, on: true,
    text: foot || SB.niche === "devperso" || SB.niche === "cinema" ? "" : isl ? "Amine" : SB.niche === "astro" ? "" : "Amen", sub: foot ? "Abonne-toi pour ne rien rater" : SB.niche === "cinema" ? "Et toi, tu en penses quoi ? Dis-le en commentaire" : isl ? "Abonne-toi pour ton rappel de chaque jour" : SB.niche === "astro" ? "Abonne-toi pour découvrir ce que les astres te réservent" : SB.niche === "devperso" ? "Abonne-toi pour ta dose de motivation chaque jour" : "Abonne-toi pour ta prière de chaque jour" });
  return out;
}
// bouton « S'abonner » en coin : à 40 s puis toutes les 3 min 30, là où l'écran est libre
function aboOverlays(base) {
  if (!SB || !optOn("abo")) return [];
  const out = [];
  for (let t = 40; t < SB.duration - 20; t += 210) {
    if (base.some((o) => t < o.t + o.dur + 0.5 && o.t < t + 4.5)) continue;
    out.push({ kind: "abo", t, dur: 3.6, on: true, id: "abo" + t, theme: "" });
  }
  return out;
}
function activeOverlays() {
  const L = activeOverlays0();
  return L.concat(aboOverlays(L)).sort((a, b) => a.t - b.t);
}
function activeOverlays0() {
  if (!SB) return [];
  // prière/islam avec sous-titres : les « phrases fortes » répètent ce que disent déjà les sous-titres, on ne les affiche pas
  const noQuotes = SB.niche !== "football" && subsOn();
  return bookends().concat((SB.overlays || []).filter((o) => o.on && (o.kind === "ref" ? S.opts.ovRefs : S.opts.ovQuotes && !(noQuotes && o.kind === "quote"))).map((o) => Object.assign({ label: ovLabel(), seed: SB.id }, o, SB.niche === "football" ? { theme: SB.preset } : { theme: "" })));
}
function drawOvList() {
  if (!SB) return;
  const L = SB.overlays || [];
  const foot = SB.niche === "football";
  $("#ovFind").classList.toggle("hidden", !!SB.has_quotes);
  $("#ovFind").textContent = foot ? "Créer les textes foot avec l'IA" : "Trouver les phrases fortes avec l'IA";
  $("#ovQuotesLbl").textContent = foot ? "Textes et animations foot : joueurs, score, stats, duels, tactique…" : (subsOn() ? "Phrases fortes (masquées : les sous-titres affichent déjà la voix)" : "Phrases fortes de la prière");
  const KL = { joueur: "Joueur", score: "Score", minute: "Minute", stat: "Stat", mot: "Mot-choc", montant: "Montant", info: "Info", date: "Date", chapitre: "Chapitre", duel: "Animation duel", classement: "Animation classement", frise: "Animation frise", tactique: "Animation tactique", fiche: "Fiche du match", profil: "Animation fiche joueur", transfert: "Animation transfert", projecteur: "Joueur mis en avant", cle: "Phrase-clé", pile: "Stats", contexte: "Écran d’explication", g_carte: "Carte animée", g_date: "Date", g_chiffre: "Chiffre", g_icones: "Icônes", g_egal: "Équivalence", g_courbe: "Courbe" };
  const lab = (o) => o.kind === "pile" ? `<b>Stats</b> · ${esc(((o.data || {}).rows || []).map((r) => r[1]).join(" · "))}` : o.kind === "ref" ? `<b>${esc(o.title)}</b>${o.sub ? " · " + esc(o.sub) : ""}` : KL[o.kind] ? `<b>${KL[o.kind]}</b> · ${esc(o.kind === "score" ? o.title.split("|").join(" ").replace(/ (\d+) (\d+) /, " $1-$2 ") : o.title)}${o.sub && o.kind !== "score" ? " " + esc(o.sub) : ""}` : "« " + esc(o.title) + " »";
  $("#ovList").innerHTML = L.length ? L.map((o, n) => `<label class="ovi ${o.on ? "" : "off"}" data-n="${n}"><input type="checkbox" ${o.on ? "checked" : ""}><span class="tm">${fmt(o.t)}</span><span class="tx">${lab(o)}</span></label>`).join("")
    : `<p class="meta">Aucune référence détectée dans la voix pour l'instant.</p>`;
  $$("#ovList .ovi").forEach((el) => {
    const o = L[+el.dataset.n];
    el.querySelector(".tm").onclick = (e) => { e.preventDefault(); au.currentTime = o.t; updateTime(); };
    el.querySelector("input").onchange = async (e) => {
      try { const r = await api(`/api/project/${SB.id}/overlay`, { body: { id: o.id, on: e.target.checked } }); SB.overlays = r.overlays; drawOvList(); drawOv(); drawMtl(); backupSoon(SB.id); } catch (er) { toast(er.message); }
    };
  });
}
$("#ovFind").onclick = async () => {
  if (!SB) return; const b = $("#ovFind"); b.disabled = true; b.textContent = "L'IA lit la prière…";
  try { const r = await api(`/api/project/${SB.id}/quotes`, { body: {} }); SB.overlays = r.overlays; SB.has_quotes = true; drawOvList(); backupSoon(SB.id); toast("Phrases fortes ajoutées ✓"); }
  catch (e) { toast(e.message, 5000); }
  b.disabled = false; drawOvList();
};
["ovRefs", "ovQuotes"].forEach((k) => { $("#" + k).checked = S.opts[k] !== false; $("#" + k).onchange = () => { S.opts[k] = $("#" + k).checked; save(); drawOv(); }; });
/* ---- sous-titres karaoké ---- */
let WORDS = { pid: null, words: [], pages: null, loading: null };
// prières : sous-titres activés d'office (on peut les retirer) ; foot : à activer soi-même
// effets « signature » des prières (poussière dorée, rayons de lumière) : actifs d'office hors foot, réglables
function optOn(k) {
  const v = S.opts[k];
  if (v !== undefined && v !== null) return !!v;
  if (k === "particles") return false;   // plus de poussière / « neige » qui tombe : on voit la vidéo telle quelle
  if (k === "leaks" || k === "grain" || k === "bands") return false;   // pas de filtre cinéma par défaut
  if (k === "bookends") return true;
  if (k === "wave" || k === "abo") return (SB ? SB.niche : niche()) === "devperso";
  return k === "pan" || k === "vignette";
}
const subsOn = () => (S.opts.subs === undefined ? !(SB && SB.niche === "football") : !!S.opts.subs);
const SUB_STYLES = [["auto", "Auto (selon la chaîne)"], ["s_impact", "Impact"], ["s_karaoke", "Karaoké"], ["s_box", "Box"], ["s_documentaire", "Documentaire"],
  ["s_minimal", "Minimal"], ["s_neon", "Néon"], ["s_machine", "Machine à écrire"], ["s_grosmot", "Gros mot central"], ["s_duo", "Deux couleurs"],
  ["s_cinema", "Cinéma"], ["s_motamot", "Mot par mot"], ["s_bandeau", "Bandeau"]];
const SUB_HI = ["", "#F5C518", "#FFFFFF", "#3DF5FF", "#C8FF2E", "#FF4F7B", "#F2C879", "#E0522B"];
function subDefaultKey() {
  const c = chaine();
  if (c && c.sub && !["auto", "aucun"].includes(c.sub)) return c.sub.startsWith("s_") ? c.sub : "s_" + c.sub;
  return SB && SB.niche === "football" ? SB.preset : SB && SB.niche === "devperso" ? "sagesse" : SB && SB.niche === "astro" ? "astro" : SB && SB.niche === "cinema" ? "cine" : SB && SB.niche === "general" ? "def" : "priere";
}
function subTheme() {
  const o = S.opts, key = !o.subKey || o.subKey === "auto" ? subDefaultKey() : o.subKey;
  return { key, size: o.subSize || "m", pos: o.subPos || "", hi: o.subHi || "", vert: projFmt() === "9:16" };
}
/* format de la vidéo : 16:9 (long) ou 9:16 (Short), gardé par projet dans le navigateur */
function projFmt(pid) { const id = pid || (SB && SB.id); return (id && (S.fmtOf || {})[id]) || "16:9"; }
function setProjFmt(pid, f) { S.fmtOf = S.fmtOf || {}; S.fmtOf[pid] = f; save(); }
function subName() { const k = S.opts.subKey || "auto"; return (SUB_STYLES.find((x) => x[0] === k) || SUB_STYLES[0])[1]; }
/* ---- galerie des styles de sous-titres, avec aperçu animé ---- */
let SUBG = null;
const DEMO_W = "Il traversa le désert avec une fortune en or".split(" ").map((w, i) => ({ w, s: 0.35 * i, e: 0.35 * i + 0.33 }));
function openSubGallery(cur, onPick) {
  SUBG = { cfg: Object.assign({ key: "auto", size: "m", pos: "", hi: "" }, cur), onPick, raf: 0 };
  const g = SUBG;
  $("#subGrid").innerHTML = SUB_STYLES.map(([k, n]) => `<button class="smcard ${k === g.cfg.key ? "on" : ""}" data-k="${k}" type="button"><canvas width="384" height="216"></canvas><b>${esc(n)}</b></button>`).join("");
  $$("#subGrid .smcard").forEach((b) => (b.onclick = () => { g.cfg.key = b.dataset.k; $$("#subGrid .smcard").forEach((x) => x.classList.toggle("on", x === b)); }));
  const seg = (id, f) => $$("#" + id + " button").forEach((b) => { b.classList.toggle("on", b.dataset.v === (g.cfg[f] || "")); b.onclick = () => { g.cfg[f] = b.dataset.v; seg(id, f); }; });
  seg("subSize", "size"); seg("subPos", "pos");
  const hi = () => { $("#subHi").innerHTML = SUB_HI.map((c) => `<button type="button" data-c="${c}" class="${c === (g.cfg.hi || "") ? "on" : ""}" style="background:${c || "linear-gradient(135deg,#888,#444)"}" title="${c ? c : "Selon le style"}"></button>`).join("");
    $$("#subHi button").forEach((b) => (b.onclick = () => { g.cfg.hi = b.dataset.c; hi(); })); };
  hi();
  $("#subModal").classList.remove("hidden");
  const pages = LuminaLocal.subPages(DEMO_W), t0 = performance.now(), cards = $$("#subGrid .smcard");
  const bgs = ["#4a3a28", "#23384a", "#3a2a3a", "#1f3b2a"];
  const tick = () => {
    const t = ((performance.now() - t0) / 1000) % 3.6;
    cards.forEach((b, i) => {
      const c = b.querySelector("canvas"), x = c.getContext("2d"), W = c.width, Hh = c.height;
      const gr = x.createLinearGradient(0, 0, W, Hh); gr.addColorStop(0, bgs[i % 4]); gr.addColorStop(1, "#0d0f14"); x.fillStyle = gr; x.fillRect(0, 0, W, Hh);
      const k = b.dataset.k === "auto" ? subDefaultKey() : b.dataset.k;
      try { LuminaLocal.drawSubs(x, pages, t, W, Hh, { key: k, size: g.cfg.size, pos: g.cfg.pos, hi: g.cfg.hi }, false); } catch (e) {}
    });
    g.raf = requestAnimationFrame(tick);
  };
  tick();
}
function closeSubGallery() { if (SUBG) cancelAnimationFrame(SUBG.raf); $("#subModal").classList.add("hidden"); }
$("#subClose").onclick = closeSubGallery;
$("#subModal").onclick = (e) => { if (e.target.id === "subModal") closeSubGallery(); };
$("#subOk").onclick = () => { const g = SUBG; closeSubGallery(); if (g && g.onPick) g.onPick(g.cfg); };
function pickVideoSubs() {
  openSubGallery({ key: S.opts.subKey || "auto", size: S.opts.subSize, pos: S.opts.subPos, hi: S.opts.subHi }, (cfg) => {
    S.opts.subKey = cfg.key; S.opts.subSize = cfg.size; S.opts.subPos = cfg.pos; S.opts.subHi = cfg.hi; S.opts.subs = true; save();
    syncSubPick(); try { syncSubs(); drawOv(); } catch (e) {}
    toast("Style des sous-titres : " + subName() + " ✓");
  });
}
function syncSubPick() {
  const on = S.opts.subs === undefined ? niche() !== "football" : !!S.opts.subs;
  $("#s2Subs").checked = on; $("#s2SubName").textContent = subName();
  try { $("#subInfo").textContent = subName().toLowerCase(); } catch (e) {}
}
$("#s2Subs").onchange = () => { S.opts.subs = $("#s2Subs").checked; save(); syncSubPick(); };
$("#s2SubStyle").onclick = pickVideoSubs;
$("#subStyleBtn").onclick = pickVideoSubs;
async function loadWords(force) {
  if (!SB) return null;
  if (WORDS.pid === SB.id && WORDS.words.length && !force) return WORDS;
  if (WORDS.loading) return WORDS.loading;
  const pid = SB.id;
  WORDS.loading = (async () => {
    try {
      if (!SB.has_words || force) {
        $("#subInfo").textContent = "calage des mots…";
        const r = await api(`/api/project/${pid}/words`, { body: {} });
        const j = await poll(r.job, (j) => ($("#subInfo").textContent = `calage des mots… ${Math.round(j.progress * 100)} %`));
        if (!j || j.status !== "termine") throw new Error(j ? j.error || "calage impossible" : "calage perdu");
        SB.has_words = true; backupSoon(pid);
      }
      const d = await api(`/api/project/${pid}/words`);
      WORDS = { pid, words: d.words || [], pages: null, loading: null, exact: d.exact };
      WORDS.pages = window.LuminaLocal ? LuminaLocal.subPages(WORDS.words) : null;
      setTimeout(() => { try { drawMtl(); } catch (e) {} }, 0);
      $("#subInfo").textContent = d.exact ? "calés sur la voix ✓" : "calage approximatif (clé Groq absente)";
      drawOv();
      return WORDS;
    } catch (e) { WORDS.loading = null; $("#subInfo").textContent = "impossible : " + e.message; return null; }
  })();
  return WORDS.loading;
}
$("#subOn").onchange = () => { S.opts.subs = $("#subOn").checked; save(); if (S.opts.subs) loadWords(); drawOv(); drawOvList(); drawMtl(); };
// foot : jamais de musique (droits d'auteur) — seulement la voix et de petits effets discrets
function noMusic() { const c = chaine(); if (c && (!(typeof SB !== "undefined" && SB) || SB.niche === c.base)) return !c.music; return typeof SB !== "undefined" && SB ? SB.niche === "football" : niche() === "football"; }
const sfxOn = () => (S.opts.sfx === undefined ? (SB && SB.niche === "football") : !!S.opts.sfx);
$("#sfxOn").onchange = (e) => { S.opts.sfx = e.target.checked; save(); drawMtl(); toast(e.target.checked ? "Effets sonores ajoutés au montage ✓" : "Effets sonores retirés"); };
// sons calés sur l'image : transitions, cartes, mots-chocs, animations
function sfxEvents(sb, ovs) {
  const ev = [], sc = sb.scenes || [];
  for (let n = 0; n < sc.length - 1; n++) {
    const tr = sc[n].tr || "fade", t = sc[n + 1].start;
    if (tr === "slide") ev.push({ t, k: "whoosh" });
    else if (tr === "punch" || tr === "flash") ev.push({ t, k: "impact" });
  }
  sc.forEach((s, n) => { if (n && s.fx === "arret" && (sc[n - 1].tr || "fade") !== "flash") ev.push({ t: s.start, k: "impact" }); });
  for (const o of ovs) {
    if (o.kind === "intro") { ev.push({ t: o.t, k: SB.niche === "football" ? "riser" : "swell" }); continue; }
    if (o.kind === "outro") { ev.push({ t: o.t + 2.9, k: "pop" }); continue; }
    if (o.kind === "mot") ev.push({ t: o.t, k: "impact" });
    else if (["duel", "classement", "frise", "tactique", "chapitre"].includes(o.kind)) ev.push({ t: o.t, k: "riser" });
    else if (o.kind === "ref") ev.push({ t: o.t, k: "swell" });
    else if (["fiche", "projecteur"].includes(o.kind)) ev.push({ t: o.t, k: "riser" });
    else if (["score", "minute", "joueur"].includes(o.kind)) ev.push({ t: o.t + 0.05, k: "pop" });
    // habillage documentaire : chaque animation a son bruitage
    else if (o.kind === "g_carte") { ev.push({ t: o.t, k: "whoosh" }); ev.push({ t: o.t + 0.5, k: "swell" }); }
    else if (o.kind === "g_date") ev.push({ t: o.t + 0.05, k: "pop" });
    else if (o.kind === "g_chiffre") { ev.push({ t: o.t, k: "riser" }); ev.push({ t: o.t + 2.1, k: "impact" }); }
    else if (o.kind === "g_icones" || o.kind === "g_courbe") { ev.push({ t: o.t, k: "whoosh" }); ev.push({ t: o.t + 0.4, k: "riser" }); }
    else if (o.kind === "g_egal") { ev.push({ t: o.t + 0.3, k: "pop" }); ev.push({ t: o.t + 1.2, k: "pop" }); }
  }
  return ev;
}
$("#waveOn").onchange = (e) => { S.opts.wave = e.target.checked; save(); drawOv(); };
$("#aboOn").onchange = (e) => { S.opts.abo = e.target.checked; save(); drawOv(); };
$("#bookends").onchange = (e) => { S.opts.bookends = e.target.checked; save(); $("#introTitle").classList.toggle("hidden", !e.target.checked); drawOv(); };
$("#introTitle").oninput = (e) => { S.introTitles = S.introTitles || {}; if (SB) S.introTitles[SB.id] = e.target.value; save(); drawOv(); };
function syncSubs() { $("#waveOn").checked = optOn("wave"); $("#aboOn").checked = optOn("abo"); $("#musicBlock").classList.toggle("hidden", noMusic()); $("#noMusicBlock").classList.toggle("hidden", !noMusic()); $("#bookends").checked = optOn("bookends"); $("#introTitle").classList.toggle("hidden", !optOn("bookends")); $("#introTitle").value = SB ? introTitle() : ""; $("#sfxOn").checked = sfxOn(); $("#subOn").checked = subsOn(); $("#subInfo").textContent = subName().toLowerCase(); if (subsOn()) loadWords(); }
let ovFontsReady = false;
function drawOv() {
  const c = $("#ovc"); if (!c || !SB || !window.LuminaLocal) return;
  const r = c.getBoundingClientRect(), dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = Math.round(r.width * dpr), H = Math.round(r.height * dpr);
  if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
  const ctx = c.getContext("2d"); ctx.clearRect(0, 0, W, H);
  if (!ovFontsReady) { ovFontsReady = true; LuminaLocal.loadFonts().then(drawOv); }
  const t = au.currentTime || 0;
  const o = activeOverlays().find((x) => t >= x.t && t <= x.t + x.dur);
  if (o) LuminaLocal.drawOverlay(ctx, o, t, W, H);
  if (subsOn() && WORDS.pid === SB.id && WORDS.pages && !(o && o.theme && LuminaLocal.HIDE_SUBS.has(o.kind))) LuminaLocal.drawSubs(ctx, WORDS.pages, t, W, H, subTheme(), !!(o && LuminaLocal.TOP_SUBS.has(o.kind)));
  if (optOn("wave")) {
    if (ENV.pid !== SB.id) { ENV.pid = SB.id; ENV.env = null; api(`/api/project/${SB.id}/envelope`).then((d) => { ENV.env = d.env; }).catch(() => {}); }
    if (ENV.env) LuminaLocal.drawWave(ctx, ENV.env, t, W, H);
  }
}
const ENV = { pid: null, env: null };

/* ================= étape 4 : le montage ================= */
const canLocal = () => !!(window.LuminaLocal && LuminaLocal.supported());
$("#exportBtn").onclick = async () => {
  if (!SB) return;
  pausePlayer();
  if (SB.mode === "ressources") {
    if (!canLocal()) return toast("Le montage de tes ressources se fait dans Google Chrome sur ordinateur.", 6000);
    if (LuminaRes.missing(SB.resources).length) { drawMissing(); return toast("Rattache d'abord tes fichiers (bandeau en haut).", 5000); }
    return localExport();
  }
  const miss = (SB.scenes || []).filter((x) => !x.clip).length;
  if (miss && !(await uiAsk(miss === SB.scenes.length ? "Aucun plan n'a d'image" : `${miss} plan${miss > 1 ? "s n'ont" : " n'a"} pas d'image`,
      miss === SB.scenes.length ? "La recherche des visuels n'a rien trouvé, la vidéo serait toute noire. Relance la préparation, ou ajoute des images plan par plan avec « Chercher »." : "Ces plans auront un fond sombre. Tu peux les remplir avant avec « Chercher » sur chaque plan.",
      miss === SB.scenes.length ? "Exporter quand même" : "Exporter quand même", "Revenir"))) return;
  if (projFmt() === "9:16") { if (!canLocal()) return toast("Les Shorts se montent dans Google Chrome sur ordinateur.", 6000); return localExport(); }
  if (whereNow() === "local") return localExport();
  // comme dans un logiciel de montage : on choisit tout de suite où enregistrer la vidéo finie (Chrome / Edge sur ordinateur)
  let saveTo = null;
  if (window.showSaveFilePicker) {
    const nm = ((SB.title || "").replace(/[^\p{L}\p{N}\- ]+/gu, "").trim() || "Lumina " + SB.id.slice(0, 6)) + ".mp4";
    try { saveTo = await window.showSaveFilePicker({ suggestedName: nm, types: [{ description: "Vidéo MP4", accept: { "video/mp4": [".mp4"] } }] }); }
    catch (e) { if (e.name === "AbortError") return toast("Choisis le dossier où enregistrer la vidéo pour lancer l'export."); saveTo = null; }
  }
  const o = S.opts, fd = new FormData();
  // habillage incrusté par le serveur : sous-titres (ton style), cartes centrées (versets, phrases fortes), signature
  const th = subTheme();
  fd.append("subs", subsOn() ? "1" : "0"); fd.append("refs", o.ovRefs !== false ? "1" : "0"); fd.append("quotes", o.ovQuotes !== false ? "1" : "0");
  fd.append("sub_key", th.key || "priere"); fd.append("sub_size", th.size || "m"); fd.append("sub_pos", th.pos || ""); fd.append("sub_hi", th.hi || "");
  fd.append("signature", sigNow());
  // animations (joueurs, score, duels, fiches, transferts, cartes, chiffres…) : dessinées par le serveur comme dans l'aperçu
  try {
    const foot = SB.niche === "football", KIN = new Set(["cle", "pile", "contexte"]);
    const L = activeOverlays().filter((x) => foot || (x.kind && x.kind.startsWith("g_")) || KIN.has(x.kind))
      .map((x) => { const y = Object.assign({}, x); delete y.photos; return y; });
    if (L.length) fd.append("ovs", JSON.stringify(L));
  } catch (e) {}
  fd.append("res", o.res); fd.append("grade", o.grade || "chaud"); fd.append("pan", o.pan ? "1" : "0"); fd.append("vignette", o.vignette ? "1" : "0");
  fd.append("particles", optOn("particles") ? "1" : "0"); fd.append("grain", optOn("grain") ? "1" : "0"); fd.append("leaks", optOn("leaks") ? "1" : "0"); fd.append("bands", o.bands ? "1" : "0"); fd.append("fxlvl", o.fxlvl || "leger"); fd.append("fade", o.fade); fd.append("music_vol", (o.mvol / 100).toFixed(2));
  $("#exportBtn").disabled = true;
  // l'écran de progression s'affiche tout de suite : préparation de la musique, envoi, puis montage plan par plan
  screen("wait", "render");
  const box = $(".waitbox"); box.classList.remove("err");
  const pre = [["Préparation de la musique", 0], ["Envoi au serveur", 0.34], ["Montage sur le serveur", 0.67]];
  $("#waitTitle").textContent = "Montage sur le serveur";
  $("#waitNote").innerHTML = "Garde Lumina ouvert : la progression du serveur s'affiche ici, plan par plan.";
  $("#waitSteps").innerHTML = pre.map(([t]) => `<li>${esc(t)}</li>`).join("");
  $("#waitLog").classList.add("hidden"); $("#waitCancel").classList.add("hidden");
  const step = (i, msg, pct) => {
    $("#waitMsg").textContent = msg; $("#waitBar").style.width = (pct == null ? 0 : pct * 100).toFixed(1) + "%"; $("#waitPct").textContent = pct == null ? "" : Math.round(pct * 100) + " %";
    $$("#waitSteps li").forEach((li, k) => (li.className = k < i ? "done" : k === i ? "cur" : ""));
  };
  try {
    const mid = musicNow();
    if (mid && window.LSync && LSync.on() && await LSync.hasOnServer("music", mid)) {
      // ta musique est déjà sur ton compte : rien à envoyer, le serveur prend le morceau utile lui-même
      fd.append("music_id", mid); fd.append("music_start", await LSync.musicStart(mid, SB));
    } else if (mid) {
      step(0, "Préparation de la musique (on garde juste le morceau utile)…", null);
      const t = await musicGet(mid);
      if (t) fd.append("music", await musicPart(t, SB, (m) => step(0, m, null)));
    }
    step(1, "Envoi au serveur…", 0);
    const d = await xhrForm(`/api/project/${SB.id}/render`, fd, (p, mb) => step(1, `Envoi au serveur : ${Math.round(p * 100)} % (${mb})`, p));
    const r = await waitScreen("render", d.job);
    if (r) {
      if (saveTo) {
        screen("wait", "render"); $("#waitTitle").textContent = "Enregistrement de ta vidéo";
        $("#waitNote").textContent = "La vidéo est prête : Lumina l'enregistre dans le dossier que tu as choisi.";
        try { await saveToFile(saveTo, (p, mb) => step(2, `Enregistrement dans ton dossier : ${Math.round(p * 100)} % (${mb})`, p)); await showDone(false, "Vidéo enregistrée dans ton dossier ✓"); toast("Vidéo enregistrée dans ton dossier ✓", 6000); }
        catch (e) { toast("Enregistrement dans le dossier impossible (" + e.message + ") : téléchargement normal.", 7000); await showDone(); autoDownload(); }
      } else { await showDone(); autoDownload(); }
    }
  } catch (e) {
    box.classList.add("err");
    $("#waitTitle").textContent = "Le montage n'a pas pu démarrer";
    $("#waitMsg").textContent = e.message;
    $("#waitNote").textContent = "Tu peux relancer l'export.";
    if (!$("#waitBack")) { const b = document.createElement("button"); b.id = "waitBack"; b.className = "btn ghost sm"; b.textContent = "Retour au montage"; b.onclick = () => { b.remove(); screen("s3"); }; box.appendChild(b); }
  }
  $("#exportBtn").disabled = false;
};
/* envoi d'un formulaire avec la progression (pourcentage et Mo envoyés) */
function xhrForm(path, fd, onProgress) {
  window.LUMINA_UPLOADING = true;
  return new Promise((res, rej) => {
    const x = new XMLHttpRequest();
    x.open("POST", path);
    const h = headers(false); for (const k in h) if (h[k]) x.setRequestHeader(k, h[k]);
    x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total, `${(e.loaded / 1e6).toFixed(1).replace(".", ",")} / ${(e.total / 1e6).toFixed(1).replace(".", ",")} Mo`); };
    x.onload = () => { let d = {}; try { d = JSON.parse(x.responseText); } catch (e) {} if (x.status >= 200 && x.status < 300 && !d.error) res(d); else rej(new Error(d.error || "Le serveur a refusé le montage (HTTP " + x.status + ").")); };
    x.onerror = () => rej(new Error("Connexion au serveur coupée pendant l'envoi. Vérifie ta connexion puis relance."));
    x.timeout = 30 * 60000; x.ontimeout = () => rej(new Error("L'envoi a pris trop de temps. Relance l'export."));
    x.send(fd);
  }).finally(() => { window.LUMINA_UPLOADING = false; });
}
/* --- montage sur l'ordinateur --- */
let LOCAL_RUN = null;
async function localExport() {
  const o = S.opts, sb = SB;
  const name = ((sb.title || "").replace(/[^\p{L}\p{N}\- ]+/gu, "").trim() || "Lumina " + sb.id.slice(0, 6)) + ".mp4";
  let handle = null;
  if (window.showSaveFilePicker) {
    try { handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: "Vidéo MP4", accept: { "video/mp4": [".mp4"] } }] }); }
    catch (e) { if (e.name === "AbortError") return toast("Choisis où enregistrer la vidéo pour lancer le montage."); handle = null; }
  }
  if (!handle && sb.duration > 900) return toast("Pour une vidéo de plus de 15 min, utilise Google Chrome sur ordinateur (il enregistre directement sur ton disque).", 7000);
  $("#exportBtn").disabled = true;
  const run = LOCAL_RUN = { cancel: false };
  let lock = null;
  try { lock = await navigator.wakeLock.request("screen"); } catch (e) {}
  const stay = (e) => { e.preventDefault(); e.returnValue = ""; };
  window.addEventListener("beforeunload", stay);
  screen("wait", "render");
  const box = $(".waitbox"); box.classList.remove("err");
  const steps = [["Préparation du son", 0], ["Montage des plans sur ton ordinateur", 0.002], ["Finalisation du fichier", 0.995]];
  $("#waitTitle").textContent = "Montage sur ton ordinateur";
  $("#waitMsg").textContent = "Démarrage…"; $("#waitBar").style.width = "0"; $("#waitPct").textContent = "0 %";
  $("#waitNote").innerHTML = "Garde cet onglet <b>ouvert et affiché</b> jusqu'à la fin (tu peux réduire les autres fenêtres). Si tu changes d'onglet, le montage ralentit beaucoup.";
  $("#waitSteps").innerHTML = steps.map(([t]) => `<li>${esc(t)}</li>`).join("");
  $("#waitCancel").classList.remove("hidden");
  $("#waitCancel").onclick = () => { run.cancel = true; $("#waitMsg").textContent = "Arrêt en cours…"; };
  const prog = (p, msg) => {
    $("#waitMsg").textContent = msg; $("#waitBar").style.width = (p * 100).toFixed(1) + "%"; $("#waitPct").textContent = Math.floor(p * 100) + " %";
    const lis = $$("#waitSteps li");
    steps.forEach(([, th], i) => { const next = (steps[i + 1] || [0, 2])[1]; lis[i].className = p >= next ? "done" : p >= th ? "cur" : ""; });
  };
  try {
    const fd = new FormData();
    fd.append("music_vol", (o.mvol / 100).toFixed(2));
    { const mid = musicNow();
      if (mid && window.LSync && LSync.on() && await LSync.hasOnServer("music", mid)) { fd.append("music_id", mid); fd.append("music_start", await LSync.musicStart(mid, sb)); }
      else if (mid) { const t = await musicGet(mid); if (t) { prog(0, "Préparation de la musique…"); fd.append("music", await musicPart(t, sb)); } } }
    if (sfxOn()) { fd.append("sfx", JSON.stringify(sfxEvents(sb, activeOverlays()))); fd.append("sfx_vol", "0.7"); }
    const mix = await api(`/api/project/${sb.id}/mix`, { body: fd });
    const audioReady = async () => {
      const j = await poll(mix.job, (j) => prog(0, "Préparation du son… " + Math.round(j.progress * 100) + " %"));
      if (!j || j.status !== "termine") throw new Error(j ? (j.error || "Mixage annulé") : "Le mixage du son a été perdu. Relance.");
      const buf = await LuminaLocal.fetchBuf(`/api/project/${sb.id}/mixed.m4a`, headers(false), 3, (m) => prog(0, m));
      return LuminaLocal.loadAudio(buf);
    };
    let words = null;
    if (subsOn()) { prog(0, "Préparation des sous-titres…"); const w = await loadWords(); words = w ? w.words : null; }
    let env = null;
    if (optOn("wave")) { try { env = (await api(`/api/project/${sb.id}/envelope`)).env; } catch (e) {} }
    try { await LuminaLocal.loadPhotos([].concat(...(SB.overlays || []).map((x) => x.photos || []))); } catch (e) {}
    try { prog(0, "Préparation des cartes…"); await LuminaLocal.loadMaps(activeOverlays(), headers(false)); } catch (e) {}
    const r = await LuminaLocal.render({ sb, env, res: o.res, fmt: projFmt(sb.id), words, subTheme: subTheme(), opt: { grade: o.grade || "chaud", pan: o.pan, vignette: o.vignette, grain: optOn("grain"), fxlvl: o.fxlvl || "leger", fade: SB.mode === "ressources" ? Math.min(o.fade, 0.6) : o.fade, particles: optOn("particles"), leaks: optOn("leaks") }, overlays: activeOverlays(),
      sourceFor: sb.mode === "ressources" ? (sc, need, res) => LuminaRes.sourceFor(sc, need, res, sb.id, headers(false)) : null,
      hdrs: headers(false), fileHandle: handle, audioReady, isCancelled: () => run.cancel, onProgress: prog });
    if (r.blob) { const a = document.createElement("a"); a.href = URL.createObjectURL(r.blob); a.download = name; document.body.appendChild(a); a.click(); a.remove(); }
    await showDone(true, `Montée en ${fmt(r.secs)} sur ton ordinateur · enregistrée sous « ${handle ? handle.name : name} »`);
  } catch (e) {
    box.classList.add("err");
    const cancelled = run.cancel || /annul/.test(e.message);
    $("#waitTitle").textContent = cancelled ? "Montage arrêté" : "Oups, le montage s'est arrêté";
    $("#waitMsg").textContent = cancelled ? "Tu peux relancer quand tu veux." : e.message;
    $("#waitNote").innerHTML = cancelled ? "" : "Tu peux relancer, ou choisir « Sur le serveur » dans Qualité.";
    $("#waitCancel").classList.add("hidden");
    console.error(e);
    if (!$("#waitBack")) { const b = document.createElement("button"); b.id = "waitBack"; b.className = "btn ghost sm"; b.textContent = "Retour au storyboard"; b.onclick = () => { b.remove(); screen("s3"); }; box.appendChild(b); }
  } finally {
    window.removeEventListener("beforeunload", stay);
    try { lock && lock.release(); } catch (e) {}
    $("#exportBtn").disabled = false; LOCAL_RUN = null;
  }
}

async function showDone(local, note) {
  screen("s4"); if (SB) { if (!local) SB.has_final = true; remember(SB); }
  $(".donehero").classList.remove("hidden"); $("#doneTip").classList.remove("hidden");
  openPack(true);
  $("#dlBtn").href = `/api/project/${SB.id}/download?pw=${pw()}`;
  $("#dlBtn").classList.toggle("hidden", !!local);
  if (!$("#doneTip").dataset.srv) $("#doneTip").dataset.srv = $("#doneTip").innerHTML;
  $("#doneTip").innerHTML = local ? "<b>C'est fait :</b> la vidéo est déjà enregistrée sur ton ordinateur, à l'endroit que tu as choisi. Rien à télécharger.<br><br>Avant de publier : mets la vidéo en <b>non répertoriée</b> quelques minutes. Si YouTube signale une réclamation sur la musique, change-la avant de rendre la vidéo publique." : $("#doneTip").dataset.srv;
  $("#doneInfo").textContent = `${fmt(SB.duration)} · ${SB.scenes.length} plans · ${S.opts.res}p` + (note ? " — " + note : "");
  try { const t = await api(`/api/project/${SB.id}/texts`); $("#chapters").value = t.chapters; $("#credits").value = t.credits; } catch (e) {}
}
$("#backStudio").onclick = () => screen("s3");
// télécharge la vidéo finie du serveur directement dans le fichier choisi, morceau par morceau (même une très grosse vidéo)
async function saveToFile(handle, onp) {
  const r = await fetch(`/api/project/${SB.id}/download?pw=${pw()}`);
  if (!r.ok || !r.body) throw new Error("HTTP " + r.status);
  const total = +r.headers.get("content-length") || 0, w = await handle.createWritable(), rd = r.body.getReader();
  let got = 0;
  try {
    for (;;) {
      const { done, value } = await rd.read(); if (done) break;
      await w.write(value); got += value.length;
      if (total) onp(got / total, `${(got / 1e6).toFixed(0)} / ${(total / 1e6).toFixed(0)} Mo`);
    }
    await w.close();
  } catch (e) { try { await w.abort(); } catch (e2) {} throw e; }
}
function autoDownload() {
  const a = document.createElement("a"); a.href = `/api/project/${SB.id}/download?pw=${pw()}`; a.download = ""; document.body.appendChild(a); a.click(); a.remove();
  toast("Téléchargement de ta vidéo lancé ✓ Garde-la bien : le serveur gratuit peut l'effacer.", 6000);
}

/* ================= historique : L'Espion et Adapter ouvrent toujours une page vierge ================= */
// chaque analyse ou adaptation terminée est rangée dans un historique daté ; on la rouvre d'un clic
function dayFmt(t) { return new Date(t).toLocaleString("fr-FR", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }); }
function histKeep(key, item, max) {
  let L = [item].concat((S[key] || []).filter((x) => x.id !== item.id));
  for (let n = max; n > 0; n--) { S[key] = L.slice(0, n); try { save(); localStorage.setItem("lumina_probe", "1"); localStorage.removeItem("lumina_probe"); break; } catch (e) {} }
}
function histMigrate() {
  if (S.lastReport) { S.spyHist = S.spyHist || []; if (!S.spyHist.length) S.spyHist.push({ id: "r" + Date.now(), at: Date.now(), r: S.lastReport }); delete S.lastReport; }
  if (S.lastAdapt) { S.adHist = S.adHist || []; if (!S.adHist.length) S.adHist.push({ id: "a" + Date.now(), at: Date.now(), r: S.lastAdapt }); delete S.lastAdapt; }
  save(); spyHome(); adHome();
}
function histList(L, title, label, sub, kind) {
  if (!L.length) return "";
  return `<div class="hist"><h2>${title}</h2>${L.map((x) => `<div class="hrow"><button class="hopen" data-h${kind}="${x.id}" type="button"><b>${esc(label(x))}</b><small>${esc(sub(x))}</small></button><button class="hdel" data-hd${kind}="${x.id}" type="button" title="Retirer de l'historique" aria-label="Retirer de l'historique">✕</button></div>`).join("")}</div>`;
}
function spyHome() {
  $("#report").innerHTML = ""; $("#spyBar").classList.add("hidden"); $("#chanUrl").value = "";
  if (!(S.jobs || {}).chan) $("#chanJob").innerHTML = "";
  $("#spyHist").innerHTML = histList(S.spyHist || [], "Mes analyses", (x) => (x.r.channel || {}).name || "Chaîne", (x) => dayFmt(x.at) + ((x.r.stats || {}).count ? `, ${x.r.stats.count} vidéos lues` : ""), "s");
  $$("[data-hs]").forEach((b) => (b.onclick = () => spyOpen(b.dataset.hs)));
  $$("[data-hds]").forEach((b) => (b.onclick = () => { S.spyHist = (S.spyHist || []).filter((x) => x.id !== b.dataset.hds); save(); spyHome(); }));
}
function spyOpen(id) {
  const x = (S.spyHist || []).find((h) => h.id === id); if (!x) return;
  $("#spyHist").innerHTML = ""; drawReport(x.r); $("#spyBar").classList.remove("hidden"); $("#spyWhen").textContent = "Analyse du " + dayFmt(x.at);
  window.scrollTo({ top: 0 });
}
function spyAdd(r) { const id = "r" + Date.now(); histKeep("spyHist", { id, at: Date.now(), r }, 8); $("#chanJob").innerHTML = ""; spyOpen(id); }
$("#spyNew").onclick = () => { spyHome(); $("#chanUrl").focus(); };
function adHome() {
  $("#adResult").classList.add("hidden"); $("#adBar").classList.add("hidden");
  if (!(S.jobs || {}).adapt) { $("#adJob").innerHTML = ""; $("#adSource").value = ""; $("#adConsigne").value = ""; adFile = null; adFileShow(); adSrcDur = 0; adHint(); }
  $("#adHist").innerHTML = histList(S.adHist || [], "Mes adaptations", (x) => ((x.r.meta || {}).title) || (x.r.script || "").slice(0, 70) + "…", (x) => dayFmt(x.at) + (x.r.est_minutes ? `, environ ${String(x.r.est_minutes).replace(".", ",")} min de voix` : ""), "a");
  $$("[data-ha]").forEach((b) => (b.onclick = () => adOpen(b.dataset.ha)));
  $$("[data-hda]").forEach((b) => (b.onclick = () => { S.adHist = (S.adHist || []).filter((x) => x.id !== b.dataset.hda); save(); adHome(); }));
}
function adOpen(id) {
  const x = (S.adHist || []).find((h) => h.id === id); if (!x) return;
  $("#adHist").innerHTML = ""; drawAdapt(x.r); $("#adBar").classList.remove("hidden"); $("#adWhen").textContent = "Adaptation du " + dayFmt(x.at);
  $("#adResult").scrollIntoView({ behavior: "smooth", block: "start" });
}
function adAdd(r) { const id = "a" + Date.now(); histKeep("adHist", { id, at: Date.now(), r }, 10); $("#adJob").innerHTML = ""; adOpen(id); }
$("#adNew").onclick = () => { adHome(); window.scrollTo({ top: 0 }); };

/* ================= L'Espion ================= */
$("#chanBtn").onclick = async () => {
  const url = $("#chanUrl").value.trim(); if (!url) return toast("Colle le lien de la chaîne.");
  $("#chanBtn").disabled = true; $("#report").innerHTML = ""; $("#spyHist").innerHTML = ""; $("#spyBar").classList.add("hidden");
  try { const d = await api("/api/channel", { body: { url, niche: niche() } }); await track(d.job, $("#chanJob"), { slot: "chan", onDone: (r) => spyAdd(r) }); }
  catch (e) { $("#chanJob").innerHTML = `<div class="job err">${esc(e.message)}</div>`; }
  $("#chanBtn").disabled = false;
};
$("#chanUrl").onkeydown = (e) => { if (e.key === "Enter") $("#chanBtn").click(); };
const L = (a, f) => (a || []).map(f).join("");
function drawReport(r) {
  const c = r.channel, st = r.stats, a = r.ai || {}, mx = Math.max(1, ...(st.by_duration || []).map((x) => x.median));
  let h = `<div class="card"><div class="chan">${c.avatar ? `<img src="${esc(c.avatar)}" alt="">` : ""}<div><h2>${esc(c.name)}</h2><a class="meta" href="${esc(c.url)}" target="_blank" rel="noopener">${esc(c.url)}</a></div></div>
  <div class="kpis"><div class="kpi"><b>${c.subs ? kfmt(c.subs) : "—"}</b><span>abonnés</span></div><div class="kpi"><b>${kfmt(st.total_views)}</b><span>vues (${st.count} vidéos lues)</span></div><div class="kpi"><b>${kfmt(st.median_views)}</b><span>vues médianes</span></div><div class="kpi"><b>${fmt(st.median_duration)}</b><span>durée médiane</span></div></div>
  ${st.frequence ? `<p class="meta mt16">Rythme : <b>${esc(st.frequence)}</b>${st.last_upload ? " · dernière vidéo le " + st.last_upload : ""}</p>` : ""}
  <h2 class="mt24">Vues selon la durée</h2>${L(st.by_duration, (b) => `<div class="brow"><span>${esc(b.label)}</span><div class="b"><i style="width:${b.median / mx * 100}%"></i></div><small>${kfmt(b.median)} · ${b.count} vid.</small></div>`)}</div>`;
  if (r.ai_missing) h += `<div class="warn">Ajoute ta clé Groq dans Réglages pour l'analyse complète par l'IA.</div>`;
  if (r.ai_error) h += `<div class="warn">${esc(r.ai_error)}</div>`;
  if (r.ai) h += `<div class="card"><h2>La recette de la chaîne</h2><p><b>${esc(a.concept)}</b></p><p>${esc(a.resume)}</p><p class="meta"><b>Public :</b> ${esc(a.public)}</p><p class="meta"><b>Ton :</b> ${esc(a.langue_et_ton)}</p><p class="meta"><b>Durée idéale :</b> ${esc(a.duree_ideale)} · <b>Fréquence :</b> ${esc(a.frequence)}</p></div>
    <div class="card"><h2>Les thèmes qui font des vues</h2><div class="list">${L(a.themes_gagnants, (t) => `<div class="item"><b>${esc(t.theme)}</b><div>${esc(t.pourquoi)}</div><div class="ex">${esc((t.exemples || []).join(" · "))}</div></div>`)}</div></div>
    <div class="card"><h2>Les formules de titres</h2><div class="list">${L(a.formules_titres, (t) => `<div class="item"><b>${esc(t.formule)}</b><div class="ex">Original : ${esc(t.exemple)}</div><div>${esc(t.version_fr)} ${copyBtn(t.version_fr)}</div></div>`)}</div></div>
    <div class="grid2"><div class="card"><h2>Leurs points forts</h2><ul>${L(a.points_forts, (x) => `<li>${esc(x)}</li>`)}</ul><h2 class="mt16">Ce qu'on peut faire mieux</h2><ul>${L(a.faiblesses, (x) => `<li>${esc(x)}</li>`)}</ul></div>
    <div class="card"><h2>Accroches à reprendre</h2><ul>${L(a.accroches, (x) => `<li>${esc(x)}</li>`)}</ul><h2 class="mt16">Opportunités francophones</h2><ul>${L(a.opportunites_fr, (x) => `<li>${esc(x)}</li>`)}</ul></div></div>
    <div class="card"><h2>15 idées de vidéos pour toi</h2><div class="list">${L(a.idees_videos, (v) => `<div class="item"><b>${esc(v.titre_fr)}</b> ${copyBtn(v.titre_fr)}<div>${esc(v.angle)}</div><div class="ex">${esc(v.duree || "")}${v.inspire_de ? " · inspiré de « " + esc(v.inspire_de) + " »" : ""}</div></div>`)}</div></div>
    <div class="card"><h2>Ton plan de lancement</h2><ol>${L(a.plan_lancement, (x) => `<li>${esc(x)}</li>`)}</ol></div>`;
  if (r.thumbs) { const t = r.thumbs; h += `<div class="card"><h2>Leurs miniatures</h2><div class="thumbs">${L(r.top.slice(0, 4), (v) => `<img src="${esc(v.thumb)}" alt="">`)}</div>
    <p class="mt16"><b>Style :</b> ${esc(t.style)}</p><p><b>Personnages :</b> ${esc(t.personnages)}</p><p><b>Texte :</b> ${esc(t.texte)}</p><p><b>Émotion :</b> ${esc(t.emotion)}</p>
    <h2 class="mt16">Prompts pour tes miniatures</h2>${L(t.prompts, (p) => `<div class="prompt">${copyBtn(p)}${esc(p)}</div>`)}</div>`; }
  h += `<div class="card"><div class="sbh"><h2>Leurs vidéos les plus vues</h2><span class="meta">« Adapter » réécrit la vidéo en français</span></div><div class="vids">${L(r.top.slice(0, 40), (v) => `<div class="vid"><img loading="lazy" src="${esc(v.thumb)}" alt=""><div><div class="tt">${esc(v.title)}</div><div class="mm">${num(v.views)} vues · ${fmt(v.duration)}</div></div><button class="btn dark sm" data-adapt="${esc(v.id)}" data-dur="${+v.duration || 0}">Adapter</button></div>`)}</div></div>`;
  $("#report").innerHTML = h;
  $$("[data-adapt]").forEach((b) => (b.onclick = () => { $("#adSource").value = "https://www.youtube.com/watch?v=" + b.dataset.adapt; adSrcDur = +b.dataset.dur || 0; adHint(); ADAPT_KEEP = true; go("adapter"); $("#adResult").classList.add("hidden"); $("#adBar").classList.add("hidden"); }));
}

/* ================= Adapter ================= */
let adSrcDur = 0; // durée de la vidéo d'origine (secondes), si connue
let adFile = null;
function adFileShow() {
  $("#adFileInfo").textContent = adFile ? `${adFile.name} · ${(adFile.size / 1048576).toFixed(0)} Mo — l'IA va l'écouter` : "Si YouTube bloque le lien : importe la vidéo (ou juste son audio), l'IA l'écoute.";
  $("#adFileClear").classList.toggle("hidden", !adFile);
}
$("#adFile").onchange = (e) => {
  adFile = e.target.files[0] || null; e.target.value = ""; adFileShow();
  if (adFile) { adSrcDur = 0; const el = document.createElement(adFile.type.startsWith("audio") ? "audio" : "video"); el.preload = "metadata";
    el.onloadedmetadata = () => { adSrcDur = isFinite(el.duration) ? el.duration : 0; URL.revokeObjectURL(el.src); adHint(); }; el.src = URL.createObjectURL(adFile); }
};
$("#adFileClear").onclick = () => { adFile = null; adFileShow(); adSrcDur = 0; adHint(); };
function adMinutes() { const v = $("#adDur").value; if (v !== "autre") return +v; const m = +$("#adMin").value; return m > 0 ? Math.min(120, Math.round(m)) : 0; }
function adHint() {
  const m = adMinutes(), o = adSrcDur ? Math.round(adSrcDur / 60) : 0;
  $("#adDurHint").textContent = m ? (o ? `Original : ${o} min → ta version : ${m} min` + (m < o ? " (résumée)" : m > o ? " (développée)" : "") : `Ta version fera environ ${m} min de voix`)
    : (o ? `Original : ${o} min → ta version : environ ${o} min` : "Même longueur que l'original");
  if (m) $("#adDurHint").textContent += S.wpmBase ? ` · calculé sur la vitesse réelle de ta voix (${myWpm()} mots/min)` : " · calculé sur une voix IA moyenne (150 mots/min)";
}
$("#adDur").onchange = () => { $("#adDurOther").classList.toggle("hidden", $("#adDur").value !== "autre"); if ($("#adDur").value === "autre") $("#adMin").focus(); adHint(); };
$("#adMin").oninput = adHint;
$("#adSource").addEventListener("input", () => { adSrcDur = 0; adHint(); });
adHint();
$("#adBtn").onclick = async () => {
  const source = $("#adSource").value.trim(); if (!source && !adFile) return toast("Colle un lien de vidéo ou un texte, ou importe le fichier de la vidéo.");
  $("#adBtn").disabled = true; $("#adResult").classList.add("hidden"); $("#adHist").innerHTML = ""; $("#adBar").classList.add("hidden");
  if ($("#adDur").value === "autre" && !adMinutes()) return toast("Indique le nombre de minutes voulu.");
  try {
    let up = {};
    if (adFile) {
      const show = (p, m) => { $("#adJob").innerHTML = `<div class="job"><div class="meta">${esc(m)}</div><div class="bar"><i style="width:${(p * 100).toFixed(1)}%"></i></div></div>`; };
      await wakeServer((sec) => show(0, `Le serveur se réveille… (${sec} s)`));
      up = await uploadAudio(adFile, adFile.name, (p, m) => show(p, m.replace("de l'audio", "du fichier")));
    }
    await ensureYt();
    const d = await api("/api/adapt", { body: { ...up, source: adFile ? "" : source, minutes: adMinutes(), wpm: myWpm(), niche: niche(), liberte: $("#adLib").value, tutoiement: $("#adTu").value, consigne: $("#adConsigne").value } });
    await track(d.job, $("#adJob"), { slot: "adapt", onDone: (r) => adAdd(r) }); }
  catch (e) { $("#adJob").innerHTML = `<div class="job err">${esc(e.message)}</div>`; }
  $("#adBtn").disabled = false;
};
function drawAdapt(r) {
  const mn = (x) => String(x).replace(".", ",");
  $("#adScript").value = r.script;
  $("#adInfo").textContent = `${num(r.words)} mots · environ ${mn(r.est_minutes)} min de voix` + (r.target_minutes && Math.abs(r.target_minutes - r.est_minutes) > 0.05 ? ` (visé : ${mn(r.target_minutes)} min)` : "") + (r.src_minutes ? ` · original : ${mn(r.src_minutes)} min` : "");
  const m = r.meta || {}; $("#adMeta").textContent = [m.title, m.channel, m.views ? num(m.views) + " vues" : "", m.source].filter(Boolean).join(" · ");
  $("#adOrig").value = r.original || "";
  const s = r.seo || {};
  $("#adSeo").innerHTML = s.error ? `<div class="warn">${esc(s.error)}</div>` : `<h2>Titres</h2><div class="list">${L(s.titres, (t) => `<div class="item">${esc(t)} ${copyBtn(t)}</div>`)}</div>
    <div class="sbh mt24"><h2>Description</h2>${copyBtn(s.description)}</div><textarea rows="7" readonly>${esc(s.description || "")}</textarea>
    <div class="sbh mt24"><h2>Tags</h2>${copyBtn((s.tags || []).join(", "))}</div><div class="tags">${L(s.tags, (t) => `<span class="tag">${esc(t)}</span>`)}</div>
    ${s.miniature ? `<h2 class="mt24">Idée de miniature</h2><p>${esc(s.miniature)}</p>` : ""}`;
  $("#adResult").classList.remove("hidden");
}
$("#adToVoice").onclick = () => { $("#ttsText").value = $("#adScript").value; $("#ttsText").oninput(); setMode("minimax"); studioReady = true; go("studio"); screen("s1"); toast("Texte prêt : choisis ta voix puis « Générer la voix »"); };
$("#adToUpload").onclick = () => { $("#scriptText").value = $("#adScript").value; setMode("upload"); studioReady = true; go("studio"); screen("s1"); toast("Texte collé : importe ton enregistrement"); };

/* ================= Musique (stockée dans le navigateur) ================= */
function db() { return new Promise((res, rej) => { const r = indexedDB.open("lumina", 3); r.onupgradeneeded = () => { for (const st of ["music", "projects", "voices", "res"]) if (!r.result.objectStoreNames.contains(st)) r.result.createObjectStore(st, { keyPath: "id" }); }; r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
async function dbPut(store, obj) { try { const d = await db(); await new Promise((res, rej) => { const tx = d.transaction(store, "readwrite"); tx.objectStore(store).put(obj); tx.oncomplete = res; tx.onerror = () => rej(tx.error); }); return true; } catch (e) { console.warn("sauvegarde impossible", e); return false; } }
async function dbGet(store, id) { try { const d = await db(); return await new Promise((res) => { const q = d.transaction(store).objectStore(store).get(id); q.onsuccess = () => res(q.result || null); q.onerror = () => res(null); }); } catch (e) { return null; } }

/* ---- sauvegarde des projets dans le navigateur (le serveur gratuit s'efface quand il s'endort) ---- */
async function backupProject(pid, audioBlob) {
  try {
    const json = await api(`/api/project/${pid}/export`);
    const old = await dbGet("projects", pid);
    const audio = audioBlob || (old && old.audio);
    if (!audio) return;
    await dbPut("projects", { id: pid, json, audio, at: Date.now() });
  } catch (e) { console.warn("backup", e); }
}
// chaque vidéo ouverte a sa copie dans le navigateur (même si la préparation s'est finie pendant que la page était fermée)
async function ensureBackup(pid) {
  if (window.LSync && LSync.on() && LSync.persistent()) return; // ton compte garde déjà une copie de la vidéo sur le serveur
  try {
    const old = await dbGet("projects", pid);
    if (old && old.audio) return backupSoon(pid);
    const a = await fetch(`/api/project/${pid}/audio?pw=${pw()}`);
    if (a.ok) await backupProject(pid, await a.blob());
  } catch (e) { console.warn("backup", e); }
}
let backupTimer = 0;
function backupSoon(pid) { clearTimeout(backupTimer); backupTimer = setTimeout(() => backupProject(pid), 1500); }
async function restoreProject(pid) {
  const rec = await dbGet("projects", pid);
  if (!rec || !rec.audio || !rec.json) return false;
  const fd = new FormData();
  fd.append("project", JSON.stringify(rec.json));
  fd.append("audio", new File([rec.audio], "voix" + (rec.json.audio_ext || ".mp3"), { type: rec.audio.type || "audio/mpeg" }));
  try { await api("/api/project/restore", { body: fd }); return true; } catch (e) { console.warn("restore", e); return false; }
}
async function audioBlobFor() {
  if (S.reuse) { const r = await dbGet("projects", S.reuse); return r ? r.audio : null; }
  if (S.voiceMode === "upload") return audioFile;
  const v = await dbGet("voices", S.voiceProject); return v ? v.blob : null;
}
async function musicAll() {
  let loc = [];
  try { const d = await db(); loc = await new Promise((res) => { const q = d.transaction("music").objectStore("music").getAll(); q.onsuccess = () => res(q.result || []); q.onerror = () => res([]); }); } catch (e) {}
  if (window.LSync && LSync.on()) { const have = new Set(loc.map((t) => t.id)); for (const m of await LSync.list("music")) if (!have.has(m.id)) loc.push({ id: m.id, name: m.name, source: m.source || "", note: m.note || "", added: m.added || m.at || 0, remote: true, size: m.size }); }
  return loc;
}
async function musicGet(id) { try { const d = await db(); return await new Promise((res) => { const q = d.transaction("music").objectStore("music").get(id); q.onsuccess = () => res(q.result); q.onerror = () => res(null); }); } catch (e) { return null; } }
async function musicPut(t) { const d = await db(); return new Promise((res, rej) => { const tx = d.transaction("music", "readwrite"); tx.objectStore("music").put(t); tx.oncomplete = res; tx.onerror = () => rej(tx.error); }); }
async function musicDel(id) { const d = await db(); return new Promise((res) => { const tx = d.transaction("music", "readwrite"); tx.objectStore("music").delete(id); tx.oncomplete = res; }); }
// choisir des fichiers suffit : ils sont ajoutés tout de suite (pratique sur téléphone)
$("#musicFile").onchange = async () => {
  const files = [...$("#musicFile").files]; if (!files.length) return;
  $("#musicPick").textContent = `Ajout de ${files.length} musique(s)…`;
  let ok = 0;
  for (const f of files) {
    try { const id = Date.now() + "_" + Math.random().toString(36).slice(2, 7); await musicPut({ id, name: f.name, source: $("#musicSrc").value, note: $("#musicNote").value, blob: f, added: Date.now() }); S.musicTag = S.musicTag || {}; S.musicTag[id] = { n: $("#musicNiche").value, m: $("#musicMood").value }; save(); ok++; }
    catch (e) { console.warn(e); toast(`« ${f.name} » n'a pas pu être gardée sur cet appareil (${e && e.name === "QuotaExceededError" ? "plus assez de place" : "stockage refusé"}).`, 7000); }
  }
  $("#musicFile").value = ""; $("#musicNote").value = ""; $("#musicPick").textContent = "Ajouter des musiques";
  if (ok) toast(ok > 1 ? `${ok} musiques ajoutées ✓` : "Musique ajoutée ✓");
  renderMusic();
  if (ok && window.LSync && LSync.on()) LSync.pushBlobs();
};
$("#musicAdd").onclick = () => $("#musicFile").click();
async function renderMusic() {
  const all = (await musicAll()).sort((a, b) => b.added - a.added);
  const NOPT = $("#musicNiche").innerHTML, MOPT = $("#musicMood").innerHTML;
  $("#musicList").innerHTML = all.length ? all.map((t) => `<div class="track"><div><b>${esc(t.name)}</b><small>${esc(t.source)}${t.note ? " · " + esc(t.note) : ""}</small>
    <span class="mtags"><select data-tn="${t.id}" aria-label="Niche">${NOPT}</select><select data-tm="${t.id}" aria-label="Ambiance">${MOPT}</select></span></div><audio controls preload="none" data-id="${t.id}"></audio><button class="btn ghost sm" data-del="${t.id}">Supprimer</button></div>`).join("") : `<p class="meta">Aucune musique pour l'instant.</p>`;
  $$("[data-tn]").forEach((e) => { e.value = musicTag(e.dataset.tn).n; e.onchange = () => { setTag(e.dataset.tn, "n", e.value); }; });
  $$("[data-tm]").forEach((e) => { e.value = musicTag(e.dataset.tm).m; e.onchange = () => { setTag(e.dataset.tm, "m", e.value); }; });
  $$("#musicList audio").forEach((a) => { const t = all.find((x) => x.id === a.dataset.id); a.src = t.blob ? URL.createObjectURL(t.blob) : LSync.url("music", t.id); });
  $$("[data-del]").forEach((b) => (b.onclick = async () => { await musicDel(b.dataset.del); if (window.LSync && LSync.on()) await LSync.remove("music", b.dataset.del); renderMusic(); }));
  MUSICS = all.map((t) => ({ id: t.id, name: t.name }));
  syncMusicUI();
}
/* ---- musique de fond : choisie par niche ; par défaut ta 1re musique (sauf foot / chaîne sans musique) ---- */
let MUSICS = [];
function musicTag(id) { return Object.assign({ n: "", m: "" }, (S.musicTag || {})[id] || {}); }
function setTag(id, k, v) { S.musicTag = S.musicTag || {}; S.musicTag[id] = Object.assign(musicTag(id), { [k]: v }); save(); syncMusicUI(); try { drawMtl(); } catch (e) {} }
/* l'ambiance qui va avec le type de vidéo */
const MOOD_OF = { christianisme: "calme", islam: "calme", football: "epique", astro: "mystere", devperso: "emotion", cinema: "mystere", general: "" };
function musicAuto() {
  const n = whereNiche(), mine = MUSICS.filter((t) => musicTag(t.id).n === n), any = MUSICS.filter((t) => !musicTag(t.id).n);
  let pool = mine.length ? mine : any;
  if (!mine.length) { const old = (S.musicBy || {})[n]; if (old && MUSICS.some((t) => t.id === old)) return old; }   // ancien choix pour cette niche
  if (!pool.length) return "";
  const mood = (SB && SB.preset && /decryptage|actu|tension/.test(SB.preset)) ? "tension" : MOOD_OF[n];
  const good = mood ? pool.filter((t) => musicTag(t.id).m === mood) : [];
  if (good.length) pool = good;
  // une musique différente d'une vidéo à l'autre, mais toujours la même pour une même vidéo
  const key = (SB && SB.id) || "x"; let h = 0; for (const c of key) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return pool[h % pool.length].id;
}
function musicNow() {
  if (noMusic() || !MUSICS.length) return "";
  const p = SB && (S.musicByProj || {})[SB.id];
  if (p === "none") return "";
  if (p && MUSICS.some((t) => t.id === p)) return p;
  if ((S.musicBy || {})[whereNiche()] === "none") return "";
  return musicAuto();
}
function setMusic(id) {
  if (SB) { S.musicByProj = S.musicByProj || {}; S.musicByProj[SB.id] = id || "none"; }
  else { S.musicBy = S.musicBy || {}; S.musicBy[whereNiche()] = id || "none"; }
  S.opts.music = id || ""; save();
  syncMusicUI(); try { drawMtl(); } catch (e) {}
  const t = MUSICS.find((x) => x.id === id); toast(t ? `Musique : ${t.name} ✓` : "Pas de musique pour cette vidéo");
}
function syncMusicUI() {
  const n = whereNiche(), sorted = MUSICS.slice().sort((a, b) => (musicTag(b.id).n === n) - (musicTag(a.id).n === n));
  const cur = musicNow(), opts = `<option value="">Aucune musique</option>` + sorted.map((t) => `<option value="${esc(t.id)}">${musicTag(t.id).n === n ? "★ " : ""}${esc(t.name)}</option>`).join("");
  for (const id of ["#musicSel", "#musicTop"]) { const e = $(id); if (e) { e.innerHTML = opts; e.value = cur; } }
  const bar = $("#mbar"); if (!bar) return;
  const off = noMusic();
  bar.classList.toggle("off", off);
  $("#musicTop").disabled = off; $("#mvolTop").disabled = off || !cur; $("#mPlay").disabled = off || !cur;
  $("#mvolTop").value = S.opts.mvol; $("#mvolTopVal").textContent = mvolLabel(S.opts.mvol);
  $("#mbarNote").textContent = off ? "Pas de musique pour cette chaîne (réglable dans Mes chaînes)" : !MUSICS.length ? "Ajoute d'abord une musique dans la page Musiques" : cur ? "Choisie pour cette niche (★ = musiques de cette niche). Écoute-la et change-la si tu veux. Le niveau se règle tout seul : ta voix ressort." : "";
  $("#mAdd").classList.toggle("hidden", !!MUSICS.length || off);
}
$("#musicTop").onchange = () => setMusic($("#musicTop").value);
function mvolLabel(v) { v = +v; return Math.abs(v - 18) <= 1 ? "Auto" : v < 18 ? "Plus discrète" : "Plus présente"; }
$("#mvolTop").oninput = () => { S.opts.mvol = +$("#mvolTop").value; if (Math.abs(S.opts.mvol - 18) <= 1) { S.opts.mvol = 18; $("#mvolTop").value = 18; } $("#mvolTopVal").textContent = mvolLabel(S.opts.mvol); $("#mvol").value = S.opts.mvol; $("#mvolVal").textContent = mvolLabel(S.opts.mvol); save(); if (!mPlayer.paused) mPlayer.volume = Math.min(1, S.opts.mvol / 60); };
$("#mvolTop").onchange = () => { try { drawMtl(); } catch (e) {} };
const mPlayer = new Audio();
$("#mPlay").onclick = async () => {
  if (!mPlayer.paused) { mPlayer.pause(); $("#mPlay").textContent = "▶ Écouter"; return; }
  const id = musicNow(); if (!id) return;
  const t = await musicGet(id);
  if (mPlayer.dataset.id !== id) { if (mPlayer.src && mPlayer.src.startsWith("blob:")) URL.revokeObjectURL(mPlayer.src); mPlayer.src = t ? URL.createObjectURL(t.blob) : LSync.url("music", id); mPlayer.dataset.id = id; }
  mPlayer.volume = Math.min(1, S.opts.mvol / 60);
  try { await mPlayer.play(); $("#mPlay").textContent = "❚❚ Pause"; } catch (e) { toast("Lecture impossible"); }
};
mPlayer.onended = () => ($("#mPlay").textContent = "▶ Écouter");
/* une longue musique (ex. 3 h) : on n'envoie que le morceau utile (durée de la vidéo + marge),
   pris à un endroit différent selon la vidéo pour ne pas toujours commencer pareil */
const MUSIC_CUT = {};
async function musicPart(t, sb, say) {
  const ck = t.id + "|" + ((sb && sb.id) || "") + "|" + Math.round((sb && sb.duration) || 0);
  if (MUSIC_CUT[ck]) return MUSIC_CUT[ck];
  const f = await musicPart0(t, sb, say);
  if (f.size < t.blob.size) MUSIC_CUT[ck] = f;
  return f;
}
async function musicPart0(t, sb, say) {
  const name = t.name || "musique.mp3", type = t.blob.type || "audio/mpeg";
  const whole = () => new File([t.blob], name, { type });
  const need = ((sb && sb.duration) || 600) + 15;
  if (t.blob.size < 15e6) return whole();
  let seed = 0; for (const c of String((sb && sb.id) || "x")) seed = (seed * 31 + c.charCodeAt(0)) >>> 0;
  try {
    if (/mp4|m4a|aac|x-m4a/i.test(type) || /\.(m4a|mp4|aac)$/i.test(name)) {
      say && say(`Lecture de ta musique (${Math.round(t.blob.size / 1e6)} Mo)…`);
      const a = await LuminaLocal.loadAudio(await t.blob.arrayBuffer());
      say && say("Découpage du morceau utile…");
      const S0 = a.samples; if (!S0.length) return whole();
      const dur = (S0[S0.length - 1].cts + S0[S0.length - 1].duration) / a.ts;
      if (dur <= need + 5) return whole();
      const start = (seed % 1000) / 1000 * (dur - need), t0 = Math.round(start * a.ts), t1 = Math.round((start + need) * a.ts);
      const sel = S0.filter((x) => x.cts >= t0 && x.cts < t1);
      const target = new Mp4Muxer.ArrayBufferTarget();
      const mx = new Mp4Muxer.Muxer({ target, fastStart: "in-memory", firstTimestampBehavior: "offset", audio: { codec: "aac", numberOfChannels: a.ch, sampleRate: a.sr } });
      const meta = { decoderConfig: { codec: a.codec, numberOfChannels: a.ch, sampleRate: a.sr, description: a.description } };
      sel.forEach((x, i) => mx.addAudioChunkRaw(x.data, "key", Math.round(((x.cts - t0) * 1e6) / a.ts), Math.round((x.duration * 1e6) / a.ts), i === 0 ? meta : undefined));
      mx.finalize();
      return new File([target.buffer], name.replace(/\.[^.]+$/, "") + "-extrait.m4a", { type: "audio/mp4" });
    }
    if (/mpeg|mp3/i.test(type) || /\.mp3$/i.test(name)) {
      const dur = await new Promise((res) => { const au = new Audio(); au.preload = "metadata"; au.onloadedmetadata = () => { res(au.duration); URL.revokeObjectURL(au.src); }; au.onerror = () => res(0); au.src = URL.createObjectURL(t.blob); });
      if (!dur || !isFinite(dur) || dur <= need + 5) return whole();
      const bps = t.blob.size / dur, start = (seed % 1000) / 1000 * (dur - need);
      return new File([t.blob.slice(Math.floor(start * bps), Math.ceil((start + need) * bps))], name, { type: "audio/mpeg" });
    }
  } catch (e) { console.warn("musique", e); }
  return whole();
}

/* ================= démarrage ================= */
(async function boot() {
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) {}
  fillKeys(); setMode(S.voiceMode === "saved" ? "upload" : (S.voiceMode || "upload")); setSvc(["eleven", "ai33", "minimax"].includes(S.svc) ? S.svc : "ai33"); bindOpts();
  await loadInfo(); renderMusic();
  if (S.voiceProject) voiceReady(S.voiceProject, null, true);
  histMigrate();
  const J = S.jobs || {};
  if (J.voice) track(J.voice, $("#voiceJob"), { slot: "voice", onDone: (r) => voiceReady(r.voice_project, r.duration) });
  if (J.chan) track(J.chan, $("#chanJob"), { slot: "chan", onDone: (r) => spyAdd(r) });
  if (J.write) track(J.write, $("#wrJob"), { slot: "write", onDone: (r) => { if (r && r.script) { S.wrScript = r.script; save(); $("#wrScript").value = r.script; $("#wrOut").classList.remove("hidden"); $("#wrJob").innerHTML = ""; } } });
  if (J.shots) track(J.shots, $("#shotJob"), { slot: "shots", onDone: async (r) => { if (r && r.items) { const t = await shotScript(); S.shots = { key: shotKey(t), items: r.items, done: {} }; save(); shotRender(); } } });
  if (J.adapt) track(J.adapt, $("#adJob"), { slot: "adapt", onDone: (r) => adAdd(r) });
  for (const k of ["prep", "render"]) {
    if (!J[k]) continue;
    if (!S.project) { delete J[k]; continue; }
    try { const j = await api(`/api/job/${J[k]}`, { raw: true }); BG = { kind: k, id: J[k], job: j }; }
    catch (e) { if (/introuvable/i.test(e.message)) { delete J[k]; if (k === "prep") delete S.liveJob; } }
  }
  save(); renderHome(); renderSpaces();
  if (BG) bgWatch();
})();

/* ================= Miniature, titres et description ================= */
const TS_KEY = "lumina_thumb_styles";
let TS = (() => { try { return JSON.parse(localStorage.getItem(TS_KEY) || "[]"); } catch (e) { return []; } })();
const tsSave = () => { try { localStorage.setItem(TS_KEY, JSON.stringify(TS)); } catch (e) { toast("Mémoire du navigateur pleine : supprime un ancien style."); } };
let PK = { img: null, flip: false, data: null };
const NICHE_L = { general: "Tout sujet", christianisme: "Christianisme", islam: "Islam", football: "Football", devperso: "Dév. personnel", astro: "Astrologie", cinema: "Films & séries" };
const tsNiche = () => (SB && SB.niche) || niche();
const tsOf = (n) => TS.filter((t) => !t.niche || t.niche === n);
function tsCur() {
  if (!SB) return null;
  const pick = (S.thumbPick || {})[SB.id];
  if (pick === "auto") return null;
  const id = pick || (S.thumbDef || {})[tsNiche()];
  return TS.find((t) => t.id === id) || null;
}
function renderTS() {
  const box = $("#tsPick"); if (!box || !SB) return;
  const cur = tsCur(), L = tsOf(tsNiche());
  box.innerHTML = `<button data-ts="auto" class="${cur ? "" : "on"}"><span class="auto">✦</span>Automatique</button>` +
    L.map((t) => `<button data-ts="${t.id}" class="${cur && cur.id === t.id ? "on" : ""}"><img src="${t.samples[0] || ""}" alt="">${esc(t.style.nom)}</button>`).join("");
  box.querySelectorAll("[data-ts]").forEach((b) => (b.onclick = () => {
    S.thumbPick = S.thumbPick || {}; S.thumbPick[SB.id] = b.dataset.ts; save(); renderTS(); drawThumbs();
    if (PK.data && INFO && INFO.keys.groq) { toast("Je refais le prompt de l'image avec ce style…"); runPack(); }
  }));
  const t = cur;
  $("#tsInfo").innerHTML = t ? `<div class="tsd"><b>${esc(t.style.nom)}</b><br>${esc(t.style.resume || "")}${t.style.conseils ? "<br><em>" + esc(t.style.conseils) + "</em>" : ""}</div>` : "";
}
function shrink(file, max, q) {
  return new Promise((res, rej) => { const im = new Image(); im.onload = () => { const k = Math.min(1, max / Math.max(im.width, im.height)); const c = document.createElement("canvas"); c.width = Math.round(im.width * k); c.height = Math.round(im.height * k); c.getContext("2d").drawImage(im, 0, 0, c.width, c.height); URL.revokeObjectURL(im.src); res(c.toDataURL("image/jpeg", q)); }; im.onerror = rej; im.src = URL.createObjectURL(file); });
}
// crée un style à partir de 2 à 5 miniatures modèles (utilisé dans l'onglet Miniatures et après le montage)
async function newStyle(fileList, nicheId, msgEl) {
  const files = [...fileList].filter((f) => f.type.startsWith("image/")).slice(0, 5);
  if (!files.length) return null;
  if (!(INFO && INFO.keys.groq)) { toast("Ajoute ta clé Groq dans Réglages : c'est elle qui analyse le style.", 4500); return null; }
  msgEl.innerHTML = `<p class="meta">L'IA étudie tes ${files.length} miniature${files.length > 1 ? "s" : ""}…</p>`;
  try {
    const big = await Promise.all(files.map((f) => shrink(f, 1024, 0.85)));
    const d = await api("/api/thumb-style", { body: { images: big } });
    const samples = await Promise.all(files.slice(0, 4).map((f) => shrink(f, 480, 0.75)));
    const name = ((await uiAsk("Nom de ce style", "", "Enregistrer", "Annuler", d.style.nom)) || d.style.nom).trim().slice(0, 40);
    d.style.nom = name;
    const t = { id: "s" + Date.now().toString(36), style: d.style, samples, niche: nicheId };
    TS.push(t);
    S.thumbDef = S.thumbDef || {}; if (!S.thumbDef[nicheId]) S.thumbDef[nicheId] = t.id;
    tsSave(); save(); msgEl.innerHTML = "";
    toast(`Style « ${name} » enregistré ✓`);
    return t;
  } catch (err) { msgEl.innerHTML = ""; toast(err.message, 5000); return null; }
}
$("#tsFiles").onchange = async (e) => {
  const fl = e.target.files; const t = await newStyle(fl, tsNiche(), $("#tsInfo")); e.target.value = "";
  if (t && SB) { S.thumbPick = S.thumbPick || {}; S.thumbPick[SB.id] = t.id; save(); renderTS(); drawThumbs(); if (PK.data) runPack(); }
};

/* ---------- onglet Miniatures ---------- */
let MN = null;
const POS_L = { gauche: "Texte à gauche", droite: "Texte à droite", centre: "Texte au centre", haut: "Texte en haut", bas: "Texte en bas" };
const FONT_L = { impact_condense: "Impact condensée", sans_grasse: "Grasse moderne", serif_elegante: "Élégante italique", serif_ancienne: "Classique", manuscrite: "Manuscrite" };
const SIZE_L = { geante: "Géante", grande: "Grande", moyenne: "Moyenne" };
const sampleImg = {};
function loadSample(t) {
  if (sampleImg[t.id] || !t.samples[0]) return Promise.resolve(sampleImg[t.id] || null);
  return new Promise((r) => { const im = new Image(); im.onload = () => { sampleImg[t.id] = im; r(im); }; im.onerror = () => r(null); im.src = t.samples[0]; });
}
async function renderMN() {
  MN = niche(); $("#mnSeg").classList.add("hidden");
  $("#mnSeg").innerHTML = Object.keys(NICHE_L).map((n) => `<button data-mn="${n}" class="${n === MN ? "on" : ""}">${NICHE_L[n]}</button>`).join("");
  $("#mnSeg").querySelectorAll("[data-mn]").forEach((b) => (b.onclick = () => { MN = b.dataset.mn; renderMN(); }));
  const L = tsOf(MN), def = (S.thumbDef || {})[MN];
  if (!L.length) { $("#mnList").innerHTML = `<div class="card"><p class="meta">Aucun style pour ${NICHE_L[MN]} pour l'instant. Importe 2 à 5 miniatures que tu aimes, ci-dessus.</p></div>`; return; }
  const opt = (o, v) => Object.entries(o).map(([k, l]) => `<option value="${k}" ${k === v ? "selected" : ""}>${l}</option>`).join("");
  $("#mnList").innerHTML = L.map((t) => { const T = t.style.texte = t.style.texte || {}; return `<div class="mncard ${t.id === def ? "def" : ""}" data-id="${t.id}">
    <canvas></canvas>
    <input type="text" data-f="nom" value="${esc(t.style.nom)}">
    <div class="grid">
      <label>Place du texte<select data-f="position">${opt(POS_L, T.position || "gauche")}</select></label>
      <label>Police<select data-f="police">${opt(FONT_L, T.police || "sans_grasse")}</select></label>
      <label>Taille<select data-f="taille">${opt(SIZE_L, T.taille || "grande")}</select></label>
      <label>Lignes<select data-f="lignes">${opt({ 1: "1 ligne", 2: "2 lignes", 3: "3 lignes" }, String(T.lignes || 2))}</select></label>
      <label>Couleur du texte<input type="color" data-f="couleur_principale" value="${T.couleur_principale || "#FFFFFF"}"></label>
      <label>Couleur du mot-clé<input type="color" data-f="couleur_accent" value="${T.couleur_accent || "#FFD23F"}"></label>
      <label class="ck"><input type="checkbox" data-f="majuscules" ${T.majuscules ? "checked" : ""}> Majuscules</label>
      <label class="ck"><input type="checkbox" data-f="contour" ${T.contour ? "checked" : ""}> Contour noir</label>
      <label>Niche<select data-f="niche">${opt(NICHE_L, t.niche || MN)}</select></label>
    </div>
    <div class="smp">${t.samples.map((u) => `<img src="${u}" alt="">`).join("")}</div>
    <div class="row gap wrapit">${t.id === def ? `<span class="pill ok">Style par défaut ✓</span>` : `<button class="btn dark sm" data-def>Utiliser par défaut</button>`}<button class="btn ghost sm" data-del>Supprimer</button></div>
  </div>`; }).join("");
  try { await Promise.all(["400 100px Anton", "900 100px Montserrat", 'italic 600 100px "Playfair Display"', '600 100px "Cormorant Garamond"'].map((f) => document.fonts.load(f))); } catch (e) {}
  for (const el of $$("#mnList .mncard")) {
    const t = TS.find((x) => x.id === el.dataset.id), cv = el.querySelector("canvas");
    const demo = MN === "football" ? ["LE CHOC QUE PERSONNE N'ATTENDAIT", "choc"] : MN === "islam" ? ["Ce rappel va changer ta journée", "rappel"] : MN === "devperso" ? ["OBLIGE-TOI À DEVENIR FORT", "fort"] : MN === "astro" ? ["Ce chiffre change ton destin", "chiffre"] : MN === "cinema" ? ["CE DÉTAIL CHANGE TOUT LE FILM", "détail"] : ["Cette prière ouvre les portes", "prière"];
    const draw = async () => drawThumb(cv, demo[0], demo[1], t.style, await loadSample(t), false);
    draw();
    el.querySelectorAll("[data-f]").forEach((f) => (f.onchange = () => {
      const k = f.dataset.f, T = t.style.texte;
      if (k === "nom") t.style.nom = f.value.trim().slice(0, 40) || t.style.nom;
      else if (k === "niche") { t.niche = f.value; tsSave(); return renderMN(); }
      else if (k === "majuscules") T.majuscules = f.checked;
      else if (k === "contour") T.contour = f.checked ? "#000000" : "";
      else if (k === "lignes") T.lignes = +f.value;
      else T[k] = f.value;
      tsSave(); draw();
    }));
    const d = el.querySelector("[data-def]"); if (d) d.onclick = () => { S.thumbDef = S.thumbDef || {}; S.thumbDef[MN] = t.id; save(); renderMN(); toast("Ce style sera proposé après chaque montage " + NICHE_L[MN] + " ✓"); };
    el.querySelector("[data-del]").onclick = async () => { if (!(await uiAsk(`Supprimer le style « ${t.style.nom} » ?`, "", "Supprimer"))) return; TS = TS.filter((x) => x.id !== t.id); if ((S.thumbDef || {})[MN] === t.id) delete S.thumbDef[MN]; tsSave(); save(); renderMN(); };
  }
}
$("#mnFiles").onchange = async (e) => { const fl = e.target.files; const t = await newStyle(fl, MN || niche(), $("#mnMsg")); e.target.value = ""; if (t) renderMN(); };
async function runPack() {
  if (!SB) return;
  if (!(INFO && INFO.keys.groq)) return toast("Ajoute ta clé Groq dans Réglages pour préparer la publication.", 4500);
  $("#packGo").disabled = true;
  try {
    const d = await api(`/api/project/${SB.id}/pack`, { body: { style: tsCur() ? tsCur().style : null } });
    const r = await track(d.job, $("#packJob"), { slot: "pack" });
    if (r) { PK.data = r; S.packs = S.packs || {}; S.packs[SB.id] = r; save(); showPack(); }
  } catch (e) { toast(e.message, 5000); }
  $("#packGo").disabled = false;
}
$("#packGo").onclick = runPack;
function showPack() {
  const r = PK.data; if (!r) return;
  $("#pkPrompt").value = r.prompt_image || "";
  $("#pkTitles").innerHTML = (r.titres || []).map((t) => `<div class="tline"><span>${esc(t)}</span><em>${t.length} car.</em>${copyBtn(t)}</div>`).join("") || `<p class="meta">—</p>`;
  $("#pkDesc").value = r.description || ""; $("#pkTags").value = (r.tags || []).join(", ");
  PK.texts = (r.textes || []).map((t) => ({ ...t }));
  drawThumbs();
}
$("#pkImg").onchange = (e) => {
  const f = e.target.files[0]; e.target.value = ""; if (!f) return;
  const im = new Image(); im.onload = () => { PK.img = im; PK.flip = false; $("#pkFlip").classList.remove("hidden"); drawThumbs(); }; im.src = URL.createObjectURL(f);
};
$("#pkFlip").onclick = () => { PK.flip = !PK.flip; drawThumbs(); };
const TFONT = { impact_condense: (px) => `400 ${px}px Anton, Impact, sans-serif`, sans_grasse: (px) => `900 ${px}px Montserrat, "Arial Black", sans-serif`,
  serif_elegante: (px) => `italic 600 ${px}px "Playfair Display", Georgia, serif`, serif_ancienne: (px) => `600 ${px}px "Cormorant Garamond", Georgia, serif`,
  manuscrite: (px) => `italic 600 ${px}px "Playfair Display", Georgia, serif` };
function thumbStyle() {
  const t = tsCur(); if (t) return t.style;
  const foot = SB && SB.niche === "football";
  return { texte: { position: "gauche", alignement: "gauche", lignes: 2, majuscules: true, police: foot ? "impact_condense" : "sans_grasse", taille: "grande",
    couleur_principale: "#FFFFFF", couleur_accent: foot ? "#C8FF2E" : "#FFD23F", contour: "#000000", ombre: true, fond_texte: "", mot_cle_en_couleur: true },
    sujet: { position: "droite" }, effets: ["dégradé sombre du côté du texte"] };
}
function splitLines(words, n) {
  if (n <= 1 || words.length < 2) return [words.join(" ")];
  n = Math.min(n, words.length); const total = words.join(" ").length, out = []; let cur = [];
  for (const w of words) { cur.push(w); if (out.length < n - 1 && cur.join(" ").length >= total / n) { out.push(cur.join(" ")); cur = []; } }
  if (cur.length) out.push(cur.join(" "));
  return out;
}
function drawThumb(c, text, kw, st, ownImg, ownFlip) {
  const W = 1280, H = 720; c.width = W; c.height = H; const x = c.getContext("2d");
  const T = st.texte || {}, side = T.position || "gauche", img = ownImg !== undefined ? ownImg : PK.img, flip = ownImg !== undefined ? ownFlip : PK.flip;
  x.fillStyle = "#111"; x.fillRect(0, 0, W, H);
  if (img) {
    const k = Math.max(W / img.width, H / img.height), w = img.width * k, h = img.height * k;
    x.save(); if (flip) { x.translate(W, 0); x.scale(-1, 1); } x.drawImage(img, (W - w) / 2, (H - h) / 2, w, h); x.restore();
  }
  // dégradé sombre du côté du texte pour la lisibilité
  const g = side === "droite" ? x.createLinearGradient(W, 0, W * 0.35, 0) : side === "haut" ? x.createLinearGradient(0, 0, 0, H * 0.6) : side === "bas" ? x.createLinearGradient(0, H, 0, H * 0.4) : x.createLinearGradient(0, 0, W * 0.65, 0);
  if (side !== "centre") { g.addColorStop(0, "rgba(0,0,0,0.72)"); g.addColorStop(1, "rgba(0,0,0,0)"); x.fillStyle = g; x.fillRect(0, 0, W, H); }
  else { x.fillStyle = "rgba(0,0,0,0.28)"; x.fillRect(0, 0, W, H); }
  const words = String(text || "").trim().split(/\s+/).filter(Boolean); if (!words.length) return;
  const up = (s) => (T.majuscules ? s.toUpperCase() : s);
  const lines = splitLines(words, T.lignes || 2);
  const boxW = side === "haut" || side === "bas" || side === "centre" ? W * 0.86 : W * 0.56, maxH = H * (side === "haut" || side === "bas" ? 0.42 : 0.72);
  const font = TFONT[T.police] || TFONT.sans_grasse;
  let px = { geante: 190, grande: 150, moyenne: 112 }[T.taille] || 150;
  for (; px > 40; px -= 4) { x.font = font(px); if (lines.every((l) => x.measureText(up(l)).width <= boxW) && lines.length * px * 1.05 <= maxH) break; }
  x.font = font(px); x.textBaseline = "alphabetic";
  const lh = px * 1.04, total = lines.length * lh, m = W * 0.05;
  let y0 = side === "haut" ? m + px : side === "bas" ? H - m - total + px * 0.9 : (H - total) / 2 + px * 0.86;
  const kwl = (kw || "").toLowerCase();
  lines.forEach((ln, i) => {
    const ws = ln.split(" "), sp = x.measureText(" ").width, wd = ws.map((w) => x.measureText(up(w)).width), lw = wd.reduce((a, b) => a + b, 0) + sp * (ws.length - 1);
    const al = T.alignement || "gauche";
    let xx = side === "droite" ? W - m - (al === "gauche" ? boxW : lw) : side === "gauche" ? m : (W - lw) / 2;
    if (side === "droite" && al === "centre") xx = W - m - boxW / 2 - lw / 2;
    if (side === "gauche" && al === "centre") xx = m + boxW / 2 - lw / 2;
    const y = y0 + i * lh;
    ws.forEach((w, j) => {
      const hot = T.mot_cle_en_couleur !== false && kwl && w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "") === kwl.replace(/[^\p{L}\p{N}']/gu, "");
      if (hot && T.fond_texte) { x.fillStyle = T.fond_texte; x.fillRect(xx - px * 0.08, y - px * 0.86, wd[j] + px * 0.16, px * 1.02); }
      x.save();
      if (T.ombre) { x.shadowColor = "rgba(0,0,0,0.75)"; x.shadowBlur = px * 0.18; x.shadowOffsetY = px * 0.05; }
      if (T.contour) { x.lineJoin = "round"; x.lineWidth = px * 0.12; x.strokeStyle = T.contour; x.strokeText(up(w), xx, y); x.shadowColor = "transparent"; }
      x.fillStyle = hot ? T.couleur_accent : T.couleur_principale; x.fillText(up(w), xx, y);
      x.restore();
      xx += wd[j] + sp;
    });
  });
}
async function drawThumbs() {
  const box = $("#pkThumbs"); if (!box) return;
  if (!PK.texts || !PK.texts.length) { box.innerHTML = ""; return; }
  if (!PK.img) { $("#pkThumbNote").textContent = "Importe l'image principale (point 2 ci-dessus) : tes miniatures apparaîtront ici, prêtes à télécharger."; box.innerHTML = PK.texts.map((t, i) => `<div class="thumb"><p class="meta">Texte ${i + 1}</p><b>${esc(t.texte)}</b></div>`).join(""); return; }
  $("#pkThumbNote").textContent = "Modifie le texte si tu veux, puis télécharge la miniature qui te plaît (1280 × 720).";
  try { await Promise.all(["400 100px Anton", "900 100px Montserrat", 'italic 600 100px "Playfair Display"', '600 100px "Cormorant Garamond"'].map((f) => document.fonts.load(f))); } catch (e) {}
  const st = thumbStyle();
  box.innerHTML = PK.texts.map((t, i) => `<div class="thumb"><canvas data-i="${i}"></canvas><input data-t="${i}" value="${esc(t.texte)}"><div class="row gap"><input data-k="${i}" value="${esc(t.mot_cle || "")}" placeholder="Mot en couleur" style="max-width:170px"><button class="btn dark sm" data-dl="${i}">Télécharger</button></div></div>`).join("");
  PK.texts.forEach((t, i) => drawThumb(box.querySelector(`canvas[data-i="${i}"]`), t.texte, t.mot_cle, st));
  box.querySelectorAll("[data-t]").forEach((el) => (el.oninput = () => { const i = +el.dataset.t; PK.texts[i].texte = el.value; drawThumb(box.querySelector(`canvas[data-i="${i}"]`), el.value, PK.texts[i].mot_cle, st); }));
  box.querySelectorAll("[data-k]").forEach((el) => (el.oninput = () => { const i = +el.dataset.k; PK.texts[i].mot_cle = el.value; drawThumb(box.querySelector(`canvas[data-i="${i}"]`), PK.texts[i].texte, el.value, st); }));
  box.querySelectorAll("[data-dl]").forEach((b) => (b.onclick = () => {
    const i = +b.dataset.dl, c = box.querySelector(`canvas[data-i="${i}"]`);
    c.toBlob((bl) => { const a = document.createElement("a"); a.href = URL.createObjectURL(bl); a.download = `Miniature ${((SB && SB.title) || "Lumina").replace(/[^\p{L}\p{N} -]+/gu, "").trim().slice(0, 50)} ${i + 1}.png`; document.body.appendChild(a); a.click(); a.remove(); }, "image/png");
  }));
}
function openPack(auto) {
  renderTS();
  PK = { img: null, flip: false, data: (S.packs || {})[SB.id] || null, texts: null };
  $("#pkFlip").classList.add("hidden");
  if (PK.data) showPack(); else { $("#pkPrompt").value = ""; $("#pkTitles").innerHTML = `<p class="meta">—</p>`; $("#pkDesc").value = ""; $("#pkTags").value = ""; $("#pkThumbs").innerHTML = ""; }
  if (auto && !PK.data && INFO && INFO.keys.groq) runPack();
}
$("#packBtn").onclick = () => { if (!SB) return; screen("s4"); $(".donehero").classList.add("hidden"); $("#doneTip").classList.add("hidden"); openPack(true); setTimeout(() => $("#packCard").scrollIntoView({ behavior: "smooth" }), 50); };

/* ================= Connexion YouTube (cookies de l'utilisateur) ================= */
const YT_KEY = "lumina_yt_cookies";
const ytGet = () => { try { return localStorage.getItem(YT_KEY) || ""; } catch (e) { return ""; } };
function ytShow(on) {
  $("#st-yt").textContent = on ? "connectée ✓" : "non connectée"; $("#st-yt").className = "pill " + (on ? "ok" : "");
  $("#ytClear").classList.toggle("hidden", !on);
}
// le serveur gratuit oublie tout quand il redémarre : on lui renvoie la connexion gardée dans le navigateur
async function ensureYt() {
  const c = ytGet(); if (!c) return false;
  try { const st = await api("/api/yt-cookies"); if (st.on) return true; await api("/api/yt-cookies", { body: { cookies: c } }); return true; }
  catch (e) { return false; }
}
$("#ytSave").onclick = async () => {
  const c = $("#ytCookies").value.trim(); if (!c) return toast("Colle d'abord le texte copié avec l'extension.");
  $("#ytMsg").textContent = "Connexion…";
  try {
    const d = await api("/api/yt-cookies", { body: { cookies: c } });
    try { localStorage.setItem(YT_KEY, c.split("\n").filter((l) => /youtube\.com|google\.com|^# Netscape/.test(l)).join("\n")); } catch (e) {}
    $("#ytCookies").value = ""; $("#ytMsg").textContent = `${d.n} cookies YouTube gardés ✓`; ytShow(true);
  } catch (e) { $("#ytMsg").textContent = ""; toast(e.message, 6000); }
};
$("#ytClear").onclick = async () => {
  try { localStorage.removeItem(YT_KEY); } catch (e) {}
  try { await api("/api/yt-cookies", { body: { clear: true } }); } catch (e) {}
  ytShow(false); $("#ytMsg").textContent = "Déconnectée.";
};
ytShow(!!ytGet());
ensureYt();

// Transfert des réglages d'une adresse Lumina à une autre
$("#showKeys").onclick = () => {
  const ins = $$("#k-pexels,#k-pixabay,#k-groq,#k-minimax,#k-ai33,#k-eleven,#k-gemini,#k-supadata,#k-brave,#k-claude,#k-pw");
  const show = ins[0].type === "password"; ins.forEach((i) => (i.type = show ? "text" : "password"));
  $("#showKeys").textContent = show ? "🙈 Cacher les clés" : "👁 Afficher les clés";
};
$("#expKeys").onclick = () => {
  let ts = []; try { ts = JSON.parse(localStorage.getItem(TS_KEY) || "[]"); } catch (e) {}
  const data = { lumina: 1, keys: S.keys || {}, yt: ytGet(), ts, chaines: S.chaines || [], styles: S.styles || [] };
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: "application/json" }));
  a.download = "lumina-reglages.json"; document.body.appendChild(a); a.click(); a.remove();
  toast("Fichier « lumina-reglages.json » téléchargé ✓ Importe-le sur le nouveau Lumina.", 6000);
};
$("#impKeys").onclick = () => $("#impFile").click();
function settingsPack() {
  let ts = []; try { ts = JSON.parse(localStorage.getItem(TS_KEY) || "[]"); } catch (e) {}
  let sc = []; try { sc = JSON.parse(localStorage.getItem("lumina_script_tpl") || "[]"); } catch (e) {}
  return { lumina: 1, keys: S.keys || {}, yt: ytGet(), ts, chaines: S.chaines || [], styles: S.styles || [], sct: sc };
}
const b64e = (t) => btoa(String.fromCharCode(...new TextEncoder().encode(t))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64d = (t) => new TextDecoder().decode(Uint8Array.from(atob(t.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)));
/* envoi en un clic vers Lumina sur ton ordinateur : les réglages voyagent dans l'adresse (#…), jamais par un serveur */
function sendToLocal() {
  const u = "http://127.0.0.1:5099/#lumina-import=" + b64e(JSON.stringify(settingsPack()));
  const w = window.open(u, "_blank");
  if (!w) location.href = u;
  toast("Réglages envoyés vers Lumina sur ton ordinateur ✓", 5000);
}
$("#sendLocal").onclick = sendToLocal;
async function applySettings(d, fromDisk) {
  if (IS_LOCAL && !fromDisk) { try { await api("/api/local/settings", { body: Object.assign({}, d, { at: Date.now() }) }); } catch (e) {} }
  if (d.at) { S.settingsAt = d.at; save(); }
  if (d.sct && d.sct.length) { try { const have = JSON.parse(localStorage.getItem("lumina_script_tpl") || "[]"); const ids = new Set(have.map((x) => x.id)); localStorage.setItem("lumina_script_tpl", JSON.stringify(have.concat(d.sct.filter((x) => !ids.has(x.id))))); } catch (e) {} }
  S.keys = Object.assign({}, S.keys || {}, d.keys); save(); fillKeys();
  if (d.styles && d.styles.length) { const have = new Set((S.styles || []).map((x) => x.id)); S.styles = (S.styles || []).concat(d.styles.filter((x) => !have.has(x.id))); save(); }
  if (d.chaines && d.chaines.length) { const have = new Set((S.chaines || []).map((c) => c.id)); S.chaines = (S.chaines || []).concat(d.chaines.filter((c) => !have.has(c.id))); save(); }
  if (d.ts && d.ts.length) { try { localStorage.setItem(TS_KEY, JSON.stringify(d.ts)); TS = d.ts; } catch (e) {} }
  if (d.yt) { try { localStorage.setItem(YT_KEY, d.yt); } catch (e) {} ytShow(await ensureYt()); }
  if (!fromDisk) { toast("Réglages importés ✓ Je vérifie tes clés…", 5000); $("#saveKeys").click(); }
  else { fillKeys(); chInit(); renderSpaces(); }
}
// sur ton ordinateur : la fenêtre Lumina reprend les réglages gardés sur le disque (arrivés par Chrome)
async function pullLocalSettings() {
  if (!IS_LOCAL) return false;
  try {
    const d = await api("/api/local/settings");
    if (d && d.lumina && (d.at || 0) > (S.settingsAt || 0)) { await applySettings(d, true); return true; }
  } catch (e) {}
  return false;
}
$("#impFile").onchange = async (ev) => {
  const f = ev.target.files[0]; ev.target.value = ""; if (!f) return;
  let d; try { d = JSON.parse(await f.text()); } catch (e) { return toast("Ce fichier n'est pas un fichier de réglages Lumina."); }
  if (!d || !d.lumina || !d.keys) return toast("Ce fichier n'est pas un fichier de réglages Lumina.");
  applySettings(d);
};
// arrivée des réglages envoyés depuis Lumina en ligne
(async () => {
  const m = location.hash.match(/^#lumina-import=([\w-]+)/);
  if (m) {
    history.replaceState(null, "", location.pathname);
    try { const d = JSON.parse(b64d(m[1])); if (d && d.lumina) { await applySettings(d); chInit(); renderSpaces(); toast("Tes clés, chaînes et styles sont arrivés ✓", 6000);
      if (!(window.chrome && window.chrome.webview)) { // onglet Chrome ouvert juste pour l'envoi : on renvoie vers la fenêtre Lumina
        await uiAsk("Réglages envoyés ✓", "Retourne dans la fenêtre Lumina : tes clés, chaînes et styles y sont.", "Fermer cet onglet", "");
        window.close();
      } } } catch (e) { toast("Les réglages n'ont pas pu être lus : refais l'envoi depuis Lumina en ligne."); }
    return;
  }
  if (location.hash === "#send-local" && !IS_LOCAL) { history.replaceState(null, "", location.pathname); setTimeout(sendToLocal, 800); return; }
  if (IS_LOCAL && await pullLocalSettings()) toast("Tes clés, chaînes et styles sont là ✓", 4000);
  // Lumina sur ton ordinateur sans clés : on propose de les faire venir en un clic
  if (IS_LOCAL && !Object.values(S.keys || {}).some((v) => v && String(v).length > 10)) {
    setTimeout(async () => {
      if (await uiAsk("Tes clés ne sont pas encore ici", "Lumina sur ton ordinateur ne voit pas les réglages de Lumina en ligne. Un clic : Lumina en ligne s'ouvre dans Chrome et t'envoie tes clés, chaînes, styles et gabarits. Reviens ensuite dans cette fenêtre.", "Faire venir mes réglages", "Plus tard")) {
        window.open("https://lumina-95q1.onrender.com/#send-local", "_blank");
        for (let i = 0; i < 90; i++) { await new Promise((r) => setTimeout(r, 3000)); if (await pullLocalSettings()) { toast("Tes clés, chaînes et styles sont arrivés ✓", 6000); break; } }
      }
    }, 1500);
  }
})();
// ancien réglage : un seul style choisi pour tout → devient le style par défaut du christianisme
if (S.thumbStyle && !S.thumbDef) { S.thumbDef = { christianisme: S.thumbStyle }; delete S.thumbStyle; save(); }


/* ================= gabarits de script + écriture par l'IA ================= */
const SC_KEY = "lumina_script_tpl";
let SCT = (() => { try { return JSON.parse(localStorage.getItem(SC_KEY) || "[]"); } catch (e) { return []; } })();
const scSave = () => { try { localStorage.setItem(SC_KEY, JSON.stringify(SCT)); } catch (e) { toast("Mémoire du navigateur pleine : supprime un ancien gabarit."); } };
let SC = null;
const scOf = (n) => SCT.filter((t) => !t.niche || t.niche === n);
function renderSC() {
  SC = niche(); $("#scSeg").classList.add("hidden");
  $("#scSeg").innerHTML = Object.keys(NICHE_L).map((n) => `<button data-sc="${n}" class="${n === SC ? "on" : ""}">${NICHE_L[n]}</button>`).join("");
  $("#scSeg").querySelectorAll("[data-sc]").forEach((b) => (b.onclick = () => { SC = b.dataset.sc; renderSC(); }));
  const L = scOf(SC), def = (S.tplDef || {})[SC];
  $("#scList").innerHTML = L.length ? L.map((t) => `<div class="sccard ${t.id === def ? "def" : ""}" data-id="${t.id}">
    <div class="sbh"><h3>${esc(t.name)}</h3><div class="row gap">${t.id === def ? `<span class="pill ok">Par défaut ✓</span>` : `<button class="btn dark sm" data-def>Utiliser par défaut</button>`}<button class="btn ghost sm" data-del>Supprimer</button></div></div>
    <details><summary class="meta">Voir / modifier le gabarit</summary><textarea data-f="text" rows="12">${esc(t.text)}</textarea></details>
    <label class="lbl">Mes instructions habituelles</label><textarea data-f="instr" rows="4" placeholder="Les consignes que tu envoies d'habitude avec tes infos.">${esc(t.instr || "")}</textarea>
  </div>`).join("") : `<div class="card"><p class="meta">Aucun gabarit pour ${NICHE_L[SC]} pour l'instant.</p></div>`;
  $$("#scList .sccard").forEach((el) => {
    const t = SCT.find((x) => x.id === el.dataset.id);
    el.querySelectorAll("[data-f]").forEach((f) => (f.onchange = () => { t[f.dataset.f] = f.value; scSave(); toast("Gabarit mis à jour ✓"); }));
    const d = el.querySelector("[data-def]"); if (d) d.onclick = () => { S.tplDef = S.tplDef || {}; S.tplDef[SC] = t.id; save(); renderSC(); };
    el.querySelector("[data-del]").onclick = async () => { if (!(await uiAsk(`Supprimer le gabarit « ${t.name} » ?`, "", "Supprimer"))) return; SCT = SCT.filter((x) => x.id !== t.id); if ((S.tplDef || {})[SC] === t.id) delete S.tplDef[SC]; scSave(); save(); renderSC(); };
  });
}
$("#scFile").onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = ""; if (!f) return;
  $("#scMsg").textContent = "Lecture du fichier…";
  try {
    let text;
    if (/\.(odt|docx)$/i.test(f.name)) { const fd = new FormData(); fd.append("file", f); text = (await api("/api/doc-text", { body: fd })).text; }
    else { text = await f.text(); try { text = JSON.stringify(JSON.parse(text), null, 1); } catch (er) {} }
    $("#scText").value = text;
    if (!$("#scName").value.trim()) $("#scName").value = f.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim();
    $("#scMsg").textContent = "Fichier lu ✓ Vérifie le nom puis enregistre.";
  } catch (er) { $("#scMsg").textContent = ""; toast(er.message, 5000); }
};
$("#scSave").onclick = () => {
  const text = $("#scText").value.trim(), name = $("#scName").value.trim() || "Mon gabarit";
  if (text.length < 30) return toast("Importe ou colle d'abord ton gabarit.");
  const t = { id: "g" + Date.now().toString(36), name: name.slice(0, 60), niche: SC || niche(), text, instr: $("#scInstr").value.trim() };
  SCT.push(t); S.tplDef = S.tplDef || {}; if (!S.tplDef[t.niche]) S.tplDef[t.niche] = t.id;
  scSave(); save(); $("#scText").value = ""; $("#scName").value = ""; $("#scInstr").value = ""; $("#scMsg").textContent = "";
  toast(`Gabarit « ${t.name} » enregistré ✓`); renderSC();
};
function renderWrite() {
  const n = niche(), L = scOf(n), def = (S.tplDef || {})[n];
  $("#wrTpl").innerHTML = `<option value="">Sans gabarit (style YouTube naturel)</option>` + L.map((t) => `<option value="${t.id}">${esc(t.name)}</option>`).join("");
  $("#wrTpl").value = L.some((t) => t.id === (S.wrTpl || def)) ? (S.wrTpl || def) : (def || "");
  $("#wrTplInfo").innerHTML = (L.length ? "" : "Aucun gabarit pour cette niche. ") + `<a href="#" data-go="scripts">${L.length ? "Gérer mes gabarits" : "Ajouter un gabarit"}</a>`;
  if (S.wrInfos && !$("#wrInfos").value) $("#wrInfos").value = S.wrInfos;
  if (S.wrScript && !$("#wrScript").value) { $("#wrScript").value = S.wrScript; $("#wrOut").classList.remove("hidden"); wrCount(); }
  wrHint();
}
function wrHint() { const m = +$("#wrMin").value || 10, r = myWpm() || 150; $("#wrHint").textContent = `≈ ${Math.round(m * r)} mots à écrire`; }
function wrCount() { const w = ($("#wrScript").value.match(/\S+/g) || []).length, r = myWpm() || 150; $("#wrCount").textContent = w ? `${num(w)} mots · environ ${(w / r).toFixed(1).replace(".", ",")} min de voix` : ""; }
$("#wrMin").oninput = wrHint;
$("#wrTpl").onchange = () => { S.wrTpl = $("#wrTpl").value; save(); };
$("#wrInfos").onchange = () => { S.wrInfos = $("#wrInfos").value; save(); };
$("#wrScript").oninput = () => { S.wrScript = $("#wrScript").value; save(); wrCount(); };
async function runWrite() {
  const infos = $("#wrInfos").value.trim();
  if (infos.length < 40) return toast("Colle d'abord les infos trouvées sur Internet.");
  if (!(INFO && (INFO.keys.groq || INFO.keys.claude))) return toast("Ajoute ta clé Claude ou Groq dans Réglages pour écrire le script.", 4500);
  S.wrInfos = infos; save();
  const t = SCT.find((x) => x.id === $("#wrTpl").value);
  $("#wrGo").disabled = true;
  try {
    const d = await api("/api/write-script", { body: { template: t ? t.text : "", instructions: t ? t.instr || "" : "", infos, consigne: $("#wrCons").value.trim(),
      minutes: +$("#wrMin").value || 10, wpm: myWpm(), niche: niche() } });
    const r = await track(d.job, $("#wrJob"), { slot: "write" });
    if (r && r.script) { $("#wrScript").value = r.script; S.wrScript = r.script; save(); $("#wrOut").classList.remove("hidden"); wrCount(); $("#wrJob").innerHTML = ""; toast("Script prêt ✓ Relis-le, puis génère la voix."); $("#wrOut").scrollIntoView({ behavior: "smooth" }); }
  } catch (e) { toast(e.message, 6000); }
  $("#wrGo").disabled = false;
}
$("#wrGo").onclick = runWrite;
$("#wrAgain").onclick = async () => { if (await uiAsk("Réécrire un nouveau script avec les mêmes infos ?", "", "Réécrire")) runWrite(); };
$("#wrToVoice").onclick = () => {
  const t = $("#wrScript").value.trim(); if (!t) return;
  $("#ttsText").value = t; $("#ttsText").oninput(); setMode("minimax");
  setTimeout(() => $("#m-minimax").scrollIntoView({ behavior: "smooth" }), 50);
  toast("Script prêt : choisis ta voix puis « Générer la voix »", 5000);
};

$("#partsAi").onclick = aiOrder;

// démarrage : on arrive toujours sur le choix de l'espace
S.inSpace = false; document.body.classList.add("launcher"); document.body.dataset.view = "espaces"; delete document.documentElement.dataset.niche;
setTimeout(() => { if (INFO) renderSpaces(); }, 0);

/* ---- écran toujours allumé pendant le travail ----
   Tant qu'une tâche tourne (voix, préparation, montage, export, envoi vers ton compte) ou que l'écran de progression
   est affiché, Lumina demande à l'appareil de ne pas éteindre l'écran. Dès que tout est fini, l'appareil se remet
   en veille normalement. Ça marche tant que l'onglet Lumina est affiché (pas en arrière-plan). */
const AWAKE = { lock: null, want: false };
function luminaBusy() {
  if (LOCAL_RUN) return true;
  if (Object.keys(S.jobs || {}).length) return true;
  if (document.body.dataset.view === "studio" && S.screen === "wait") return true;
  if (window.LUMINA_UPLOADING) return true;
  return false;
}
async function awakeTick() {
  const want = document.visibilityState === "visible" && luminaBusy();
  AWAKE.want = want;
  try {
    if (want && !AWAKE.lock && navigator.wakeLock) {
      AWAKE.lock = await navigator.wakeLock.request("screen");
      AWAKE.lock.addEventListener("release", () => { AWAKE.lock = null; });
    } else if (!want && AWAKE.lock) { const l = AWAKE.lock; AWAKE.lock = null; await l.release(); }
  } catch (e) { AWAKE.lock = null; }
}
setInterval(awakeTick, 3000);
document.addEventListener("visibilitychange", awakeTick);
