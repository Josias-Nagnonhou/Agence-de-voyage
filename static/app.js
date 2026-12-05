/* Lumina — interface */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const STORE = "lumina_state";
let S = { keys: {}, preset: "matin", project: null, voiceProject: null, jobs: {}, voiceMode: "upload" };
try { const raw = localStorage.getItem(STORE); if (raw) S = Object.assign(S, JSON.parse(raw)); } catch (e) {}
const save = () => { try { localStorage.setItem(STORE, JSON.stringify(S)); } catch (e) {} };
let INFO = null, SB = null, currentScene = null;

const esc = (t) => String(t ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (s) => { s = Math.round(s || 0); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60; return (h ? h + ":" + String(m).padStart(2, "0") : String(m).padStart(2, "0")) + ":" + String(x).padStart(2, "0"); };
const num = (n) => (n || 0).toLocaleString("fr-FR");
const kfmt = (n) => n >= 1e6 ? (n / 1e6).toFixed(1).replace(".", ",") + " M" : n >= 1e3 ? Math.round(n / 1e3) + " k" : String(n || 0);

function toast(msg, ms = 2600) { const t = $("#toast"); t.textContent = msg; t.classList.add("on"); clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove("on"), ms); }

function headers(json = true) {
  const k = S.keys || {};
  const h = { "X-Groq": k.groq || "", "X-Pexels": k.pexels || "", "X-Pixabay": k.pixabay || "", "X-Minimax": k.minimax || "", "X-Minimax-Base": k.minimaxBase || "", "X-App-Password": k.pw || "" };
  if (json) h["Content-Type"] = "application/json";
  return h;
}
async function api(path, opts = {}) {
  const isForm = opts.body instanceof FormData;
  const r = await fetch(path, { method: opts.method || (opts.body ? "POST" : "GET"), headers: headers(!isForm), body: isForm ? opts.body : opts.body ? JSON.stringify(opts.body) : undefined });
  let d = {};
  try { d = await r.json(); } catch (e) { d = { error: "Réponse illisible du serveur (HTTP " + r.status + ")" }; }
  if (r.status === 401 && d.login) { go("reglages"); $("#pwRow").classList.remove("hidden"); throw new Error("Entre le mot de passe de l'outil dans Réglages."); }
  if (!r.ok || d.error) throw new Error(d.error || "Erreur " + r.status);
  return d;
}

/* ---------- onglets ---------- */
function go(tab) {
  $$("nav button").forEach((b) => b.classList.toggle("on", b.dataset.tab === tab));
  $$(".tab").forEach((t) => t.classList.toggle("on", t.id === "tab-" + tab));
  window.scrollTo({ top: 0, behavior: "smooth" });
  if (tab === "musique") renderMusic();
}
$$("nav button").forEach((b) => (b.onclick = () => go(b.dataset.tab)));

/* ---------- thème ---------- */
function setThemeLabel() { $("#themeBtn span").textContent = document.documentElement.dataset.theme === "dark" ? "Mode clair" : "Mode sombre"; }
$("#themeBtn").onclick = () => { const n = document.documentElement.dataset.theme === "dark" ? "light" : "dark"; document.documentElement.dataset.theme = n; try { localStorage.setItem("lumina_theme", n); } catch (e) {} setThemeLabel(); };
setThemeLabel();

/* ---------- tâches de fond ---------- */
function trackJob(jobId, box, { slot, onDone, onError } = {}) {
  if (slot) { S.jobs[slot] = jobId; save(); }
  box.innerHTML = `<div class="job"><div class="msg"><span class="m">Démarrage…</span><span><b class="p">0 %</b> <button class="cancel">annuler</button></span></div><div class="bar"><i></i></div></div>`;
  const el = box.firstElementChild;
  el.querySelector(".cancel").onclick = async () => { try { await api(`/api/job/${jobId}/cancel`, { body: {} }); } catch (e) {} };
  let fails = 0;
  return new Promise((resolve) => {
    const tick = async () => {
      let j;
      try { j = await api(`/api/job/${jobId}`); fails = 0; }
      catch (e) {
        if (++fails < 8 && !/introuvable/.test(e.message)) return setTimeout(tick, 4000);
        el.classList.add("err"); el.querySelector(".m").textContent = e.message;
        if (slot) { delete S.jobs[slot]; save(); }
        onError && onError(e.message); return resolve(null);
      }
      el.querySelector(".m").textContent = j.status === "erreur" ? "Erreur : " + j.error : j.message;
      el.querySelector(".p").textContent = Math.round(j.progress * 100) + " %";
      el.querySelector(".bar i").style.width = (j.progress * 100).toFixed(1) + "%";
      if (j.status === "en_cours") return setTimeout(tick, 2500);
      if (slot) { delete S.jobs[slot]; save(); }
      el.querySelector(".cancel").remove();
      if (j.status === "termine") { onDone && onDone(j.result, j); resolve(j.result); }
      else { el.classList.add("err"); onError && onError(j.error || "Annulé"); resolve(null); }
    };
    tick();
  });
}

/* ---------- infos & clés ---------- */
async function loadInfo() {
  try { INFO = await api("/api/info"); } catch (e) { toast(e.message); return; }
  if (INFO.password) $("#pwRow").classList.remove("hidden");
  for (const k of ["pexels", "pixabay", "groq", "minimax"]) {
    const p = $("#st-" + k); p.textContent = INFO.keys[k] ? "prête ✓" : "manquante"; p.classList.toggle("ok", INFO.keys[k]);
  }
  const miss = [];
  if (!INFO.keys.pexels && !INFO.keys.pixabay) miss.push("Pexels / Pixabay (pour les vidéos)");
  if (!INFO.keys.groq) miss.push("Groq (pour l'IA)");
  const b = $("#keysBanner");
  if (miss.length) { b.innerHTML = `Il manque encore : <b>${miss.join(", ")}</b>. <a onclick="go('reglages')">Ajouter mes clés →</a>`; b.classList.remove("hidden"); }
  else b.classList.add("hidden");
  renderPresets();
  $("#grade").innerHTML = Object.entries(INFO.grades).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join("");
  $("#grade").value = (INFO.presets[S.preset] || {}).grade || "chaud";
}
function fillKeys() {
  const k = S.keys || {};
  $("#k-pexels").value = k.pexels || ""; $("#k-pixabay").value = k.pixabay || ""; $("#k-groq").value = k.groq || "";
  $("#k-minimax").value = k.minimax || ""; $("#k-minimax-base").value = k.minimaxBase || "https://api.minimax.io"; $("#k-pw").value = k.pw || "";
}
$("#saveKeys").onclick = async () => {
  S.keys = { pexels: $("#k-pexels").value.trim(), pixabay: $("#k-pixabay").value.trim(), groq: $("#k-groq").value.trim(), minimax: $("#k-minimax").value.trim(), minimaxBase: $("#k-minimax-base").value, pw: $("#k-pw").value };
  save(); await loadInfo(); $("#savedMsg").textContent = "Enregistré ✓"; toast("Clés enregistrées ✓");
};

/* ---------- Studio : étape 1 ---------- */
function setVoiceMode(m) {
  S.voiceMode = m; save();
  $$("#voiceMode button").forEach((b) => b.classList.toggle("on", b.dataset.m === m));
  $("#vm-upload").classList.toggle("hidden", m !== "upload");
  $("#vm-minimax").classList.toggle("hidden", m !== "minimax");
}
$$("#voiceMode button").forEach((b) => (b.onclick = () => setVoiceMode(b.dataset.m)));
const drop = $("#audioDrop");
["dragover", "dragenter"].forEach((e) => drop.addEventListener(e, (ev) => { ev.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach((e) => drop.addEventListener(e, () => drop.classList.remove("over")));
drop.addEventListener("drop", (ev) => { ev.preventDefault(); if (ev.dataTransfer.files[0]) { $("#audioFile").files = ev.dataTransfer.files; showAudioName(); } });
$("#audioFile").onchange = showAudioName;
function showAudioName() { const f = $("#audioFile").files[0]; $("#audioName").textContent = f ? `${f.name} (${(f.size / 1048576).toFixed(1)} Mo)` : "Clique ou dépose ton audio ici"; }
$("#ttsText").oninput = () => { const n = $("#ttsText").value.length, w = $("#ttsText").value.split(/\s+/).filter(Boolean).length; $("#ttsCount").textContent = n ? `${num(n)} caractères · environ ${Math.max(1, Math.round(w / 130))} min de voix` : ""; };
$("#speed").oninput = () => ($("#speedVal").textContent = $("#speed").value);
$("#loadVoices").onclick = loadVoices;
async function loadVoices() {
  try {
    const d = await api("/api/voices");
    $("#voiceSel").innerHTML = `<option value="">— Choisis une voix (${d.voices.length}) —</option>` + d.voices.map((v) => `<option value="${esc(v.id)}">${esc(v.name)}</option>`).join("");
    if (S.voiceId) $("#voiceSel").value = S.voiceId;
    toast(d.voices.length ? `${d.voices.length} voix chargées` : "Aucune voix clonée trouvée sur ce compte");
  } catch (e) { toast(e.message, 4000); }
}
$("#voiceSel").onchange = () => { S.voiceId = $("#voiceSel").value; $("#voiceId").value = ""; save(); };
$("#genVoice").onclick = async () => {
  const text = $("#ttsText").value.trim(), vid = $("#voiceId").value.trim() || $("#voiceSel").value;
  if (!text) return toast("Colle d'abord le texte à lire.");
  if (!vid) return toast("Choisis une voix (bouton ↻ pour charger tes voix).");
  $("#genVoice").disabled = true; $("#voiceResult").classList.add("hidden");
  try {
    const d = await api("/api/voice", { body: { text, voice_id: vid, speed: $("#speed").value, model: $("#model").value, emotion: $("#emotion").value } });
    await trackJob(d.job, $("#voiceJob"), { slot: "voice", onDone: (r) => voiceReady(r.voice_project) });
  } catch (e) { toast(e.message, 4000); }
  $("#genVoice").disabled = false;
};
function voiceReady(pid, silent) {
  S.voiceProject = pid; save();
  const pw = encodeURIComponent((S.keys || {}).pw || "");
  $("#voicePlayer").src = `/api/voice/${pid}.mp3?pw=${pw}`;
  $("#voiceDl").href = `/api/voice/${pid}.mp3?dl=1&pw=${pw}`;
  $("#voiceResult").classList.remove("hidden");
  if (!silent) toast("Voix prête ✓ Passe à l'étape 2");
}

/* ---------- Studio : étape 2 ---------- */
const PCOL = { matin: "#E8A33D", soir: "#5B5BB7", adoration: "#D4AF37", delivrance: "#B5473A", sommeil: "#2E4A7A", histoire: "#A8794A" };
function renderPresets() {
  $("#presets").innerHTML = Object.entries(INFO.presets).map(([k, p]) => `<button class="preset ${k === S.preset ? "on" : ""}" data-p="${k}" style="--g:${PCOL[k] || "var(--gold)"}"><b>${esc(p.label)}</b><span>${esc(p.desc)}</span></button>`).join("");
  $$(".preset").forEach((b) => (b.onclick = () => { S.preset = b.dataset.p; save(); renderPresets(); $("#grade").value = INFO.presets[S.preset].grade; }));
}
$("#rythme").oninput = () => ($("#rythmeVal").textContent = $("#rythme").value + " s");
$("#prepareBtn").onclick = async () => {
  const fd = new FormData();
  if (S.voiceMode === "minimax") {
    if (!S.voiceProject) return toast("Génère d'abord la voix (étape 1).");
    fd.append("voice_project", S.voiceProject);
  } else {
    const f = $("#audioFile").files[0];
    if (!f) return toast("Importe ton audio (étape 1).");
    fd.append("audio", f);
    fd.append("script", $("#scriptText").value);
    fd.append("transcribe", $("#transcribe").checked ? "1" : "0");
  }
  if (!$("#srcPexels").checked && !$("#srcPixabay").checked) return toast("Coche au moins une banque de vidéos.");
  fd.append("preset", S.preset); fd.append("rythme", $("#rythme").value); fd.append("title", $("#projTitle").value);
  fd.append("sources", [$("#srcPexels").checked && "pexels", $("#srcPixabay").checked && "pixabay"].filter(Boolean).join(","));
  $("#prepareBtn").disabled = true;
  $("#prepJob").innerHTML = `<div class="job"><div class="msg"><span>Envoi de l'audio…</span></div></div>`;
  try {
    const d = await api("/api/project", { body: fd });
    S.project = d.project; save();
    await trackJob(d.job, $("#prepJob"), { slot: "prep", onDone: () => loadStoryboard(d.project, true) });
  } catch (e) { $("#prepJob").innerHTML = `<div class="job err">${esc(e.message)}</div>`; }
  $("#prepareBtn").disabled = false;
};

/* ---------- Studio : étape 3 ---------- */
async function loadStoryboard(pid, scroll) {
  try { SB = await api("/api/project/" + pid); }
  catch (e) { if (/introuvable/i.test(e.message)) { S.project = null; save(); } return; }
  $("#step3").classList.remove("hidden"); $("#step4").classList.remove("hidden");
  stepState(3);
  const counts = {}; SB.scenes.forEach((s) => s.clip && (counts[s.clip.src] = (counts[s.clip.src] || 0) + 1));
  $("#sbInfo").textContent = `${SB.scenes.length} plans · ${fmt(SB.duration)} · ${Object.entries(counts).map(([k, v]) => v + " " + k).join(" · ")}`;
  $("#warnings").innerHTML = (SB.warnings || []).map((w) => `<div class="warn">${esc(w)}</div>`).join("");
  drawStoryboard();
  if (SB.has_final) showFinal();
  if (scroll) $("#step3").scrollIntoView({ behavior: "smooth" });
}
let sbLimit = 120;
function shotHTML(s) {
  if (!s.clip) return `<button class="shot empty" data-i="${s.i}">Aucune vidéo</button>`;
  return `<button class="shot" data-i="${s.i}" data-prev="${esc(s.clip.preview || "")}"><img loading="lazy" src="${esc(s.clip.thumb)}" alt=""><span class="t">${fmt(s.start)}</span><span class="src">${s.clip.src}</span></button>`;
}
function drawStoryboard() {
  let html = "", shown = 0;
  SB.blocks.forEach((b, bi) => {
    if (shown >= sbLimit) return;
    const sc = SB.scenes.filter((s) => s.block === bi);
    html += `<div class="chap"><b>${esc(b.title || "Partie " + (bi + 1))}</b><span>${fmt(b.start)} – ${fmt(b.end)}</span><span class="q">${esc((b.queries || []).slice(0, 3).join(" · "))}</span></div><div class="shots">`;
    sc.forEach((s) => { if (shown++ < sbLimit) html += shotHTML(s); });
    html += `</div>`;
  });
  if (SB.scenes.length > sbLimit) html += `<button class="btn ghost more" id="moreShots">Afficher plus de plans (${SB.scenes.length - sbLimit} restants)</button>`;
  $("#storyboard").innerHTML = html;
  bindShots($("#storyboard"));
  const m = $("#moreShots"); if (m) m.onclick = () => { sbLimit += 200; drawStoryboard(); };
}
function bindShots(root) {
  $$(".shot", root).forEach((el) => {
    el.onclick = () => openScene(+el.dataset.i);
    el.onmouseenter = () => { const p = el.dataset.prev; if (!p || el.querySelector("video") || matchMedia("(hover: none)").matches) return; const v = document.createElement("video"); v.src = p; v.muted = true; v.loop = true; v.playsInline = true; v.autoplay = true; el.appendChild(v); };
    el.onmouseleave = () => { const v = el.querySelector("video"); if (v) v.remove(); };
  });
}
function openScene(i) {
  currentScene = SB.scenes.find((s) => s.i === i);
  if (!currentScene) return;
  $("#mTitle").textContent = `Plan à ${fmt(currentScene.start)} (${(currentScene.end - currentScene.start).toFixed(1)} s)`;
  $("#mQuery").value = currentScene.query || "";
  const pv = $("#mPreview");
  if (currentScene.clip && currentScene.clip.preview) { pv.src = currentScene.clip.preview; pv.classList.remove("hidden"); pv.play().catch(() => {}); } else pv.classList.add("hidden");
  drawAlts();
  $("#modal").classList.remove("hidden");
}
function drawAlts() {
  const alts = currentScene.alts || [];
  $("#mGrid").innerHTML = alts.length ? alts.map((c) => `<button class="shot" data-k="${esc(c.key)}" data-prev="${esc(c.preview || "")}"><img loading="lazy" src="${esc(c.thumb)}"><span class="t">${Math.round(c.dur)} s</span><span class="src">${c.src}</span></button>`).join("") : `<p class="muted">Pas d'autre proposition : fais une recherche ci-dessus.</p>`;
  $$("#mGrid .shot").forEach((el) => {
    el.onclick = async () => {
      try {
        const s = await api(`/api/project/${SB.id}/scene/${currentScene.i}`, { body: { key: el.dataset.k } });
        replaceScene(s); toast("Plan remplacé ✓"); $("#modal").classList.add("hidden"); $("#mPreview").pause();
      } catch (e) { toast(e.message); }
    };
    el.onmouseenter = () => { const p = el.dataset.prev; if (p) { $("#mPreview").src = p; $("#mPreview").classList.remove("hidden"); $("#mPreview").play().catch(() => {}); } };
  });
}
function replaceScene(s) {
  const idx = SB.scenes.findIndex((x) => x.i === s.i); SB.scenes[idx] = s; currentScene = s;
  const el = $(`#storyboard .shot[data-i="${s.i}"]`);
  if (el) { el.outerHTML = shotHTML(s); bindShots($("#storyboard")); }
  $("#final").classList.add("hidden");
}
$("#mSearch").onclick = async () => {
  const q = $("#mQuery").value.trim(); if (!q) return;
  $("#mSearch").disabled = true;
  try { const s = await api(`/api/project/${SB.id}/scene/${currentScene.i}`, { body: { query: q } }); currentScene = s; SB.scenes[SB.scenes.findIndex((x) => x.i === s.i)] = s; drawAlts(); }
  catch (e) { toast(e.message, 4000); }
  $("#mSearch").disabled = false;
};
$("#mQuery").onkeydown = (e) => { if (e.key === "Enter") $("#mSearch").click(); };
$("#mClose").onclick = () => { $("#modal").classList.add("hidden"); $("#mPreview").pause(); };
$("#modal").onclick = (e) => { if (e.target.id === "modal") $("#mClose").click(); };

/* ---------- Studio : étape 4 ---------- */
$("#fade").oninput = () => ($("#fadeVal").textContent = $("#fade").value + " s");
$("#mvol").oninput = () => ($("#mvolVal").textContent = $("#mvol").value + " %");
$("#renderBtn").onclick = async () => {
  if (!SB) return;
  const fd = new FormData();
  fd.append("res", $("#res").value); fd.append("grade", $("#grade").value); fd.append("pan", $("#pan").checked ? "1" : "0");
  fd.append("vignette", $("#vignette").checked ? "1" : "0"); fd.append("particles", $("#particles").checked ? "1" : "0");
  fd.append("fade", $("#fade").value); fd.append("music_vol", (+$("#mvol").value / 100).toFixed(2));
  const mid = $("#musicSel").value;
  if (mid) { const t = await musicGet(mid); if (t) fd.append("music", new File([t.blob], t.name || "musique.mp3", { type: t.blob.type || "audio/mpeg" })); }
  $("#renderBtn").disabled = true; $("#final").classList.add("hidden");
  $("#renderJob").innerHTML = `<div class="job"><div class="msg"><span>Envoi…</span></div></div>`;
  try {
    const d = await api(`/api/project/${SB.id}/render`, { body: fd });
    await trackJob(d.job, $("#renderJob"), { slot: "render", onDone: () => { SB.has_final = true; showFinal(); } });
  } catch (e) { $("#renderJob").innerHTML = `<div class="job err">${esc(e.message)}</div>`; }
  $("#renderBtn").disabled = false;
};
async function showFinal() {
  stepState(5);
  const pw = encodeURIComponent((S.keys || {}).pw || "");
  $("#dlBtn").href = `/api/project/${SB.id}/download?pw=${pw}`;
  try { const t = await api(`/api/project/${SB.id}/texts`); $("#chapters").value = t.chapters; $("#credits").value = t.credits; } catch (e) {}
  $("#finalInfo").textContent = `Durée ${fmt(SB.duration)} · ${SB.scenes.length} plans`;
  $("#final").classList.remove("hidden");
}
function stepState(n) { $$(".stp").forEach((s) => { const k = +s.dataset.s; s.classList.toggle("done", k < n); s.classList.toggle("on", k === n); }); }

/* ---------- copier ---------- */
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-copy]"); if (!b) return;
  const el = document.getElementById(b.dataset.copy); const txt = el ? (el.value ?? el.textContent) : b.dataset.copy;
  navigator.clipboard.writeText(txt).then(() => toast("Copié ✓"), () => toast("Copie impossible"));
});
function copyBtn(text) { return `<button class="link" onclick="navigator.clipboard.writeText(decodeURIComponent('${encodeURIComponent(text).replace(/'/g, "%27")}')).then(()=>toast('Copié ✓'))">Copier</button>`; }

/* ---------- L'Espion ---------- */
$("#chanBtn").onclick = async () => {
  const url = $("#chanUrl").value.trim(); if (!url) return toast("Colle le lien de la chaîne.");
  $("#chanBtn").disabled = true; $("#report").innerHTML = "";
  try { const d = await api("/api/channel", { body: { url } }); await trackJob(d.job, $("#chanJob"), { slot: "chan", onDone: (r) => { S.lastReport = r; save(); drawReport(r); } }); }
  catch (e) { $("#chanJob").innerHTML = `<div class="job err">${esc(e.message)}</div>`; }
  $("#chanBtn").disabled = false;
};
$("#chanUrl").onkeydown = (e) => { if (e.key === "Enter") $("#chanBtn").click(); };
function list(arr, fn) { return (arr || []).map(fn).join(""); }
function drawReport(r) {
  const c = r.channel, st = r.stats, a = r.ai || {}, maxMed = Math.max(1, ...(st.by_duration || []).map((x) => x.median));
  let h = `<div class="card"><div class="chan">${c.avatar ? `<img src="${esc(c.avatar)}">` : ""}<div><h2>${esc(c.name)}</h2><a href="${esc(c.url)}" target="_blank" rel="noopener" class="small">${esc(c.url)}</a></div></div>
  <div class="kpis"><div class="kpi"><b>${c.subs ? kfmt(c.subs) : "—"}</b><span>abonnés</span></div><div class="kpi"><b>${kfmt(st.total_views)}</b><span>vues (${st.count} vidéos lues)</span></div>
  <div class="kpi"><b>${kfmt(st.median_views)}</b><span>vues médianes par vidéo</span></div><div class="kpi"><b>${fmt(st.median_duration)}</b><span>durée médiane</span></div></div>
  ${st.frequence ? `<p class="muted small mt">Rythme : <b>${esc(st.frequence)}</b>${st.last_upload ? " · dernière vidéo le " + st.last_upload : ""}</p>` : ""}
  <h3 class="mt">Vues selon la durée des vidéos</h3><div class="bars">${list(st.by_duration, (b) => `<div class="brow"><span>${esc(b.label)}</span><div class="b"><i style="width:${(b.median / maxMed) * 100}%"></i></div><small>${kfmt(b.median)} · ${b.count} vid.</small></div>`)}</div></div>`;
  if (r.ai_missing) h += `<div class="warn">Ajoute ta clé Groq dans Réglages pour obtenir l'analyse complète par l'IA.</div>`;
  if (r.ai_error) h += `<div class="warn">${esc(r.ai_error)}</div>`;
  if (r.ai) {
    h += `<div class="card sec"><h2>La recette de la chaîne</h2><p><b>${esc(a.concept)}</b></p><p>${esc(a.resume)}</p><p class="muted"><b>Public :</b> ${esc(a.public)}</p><p class="muted"><b>Ton et style :</b> ${esc(a.langue_et_ton)}</p><p class="muted"><b>Durée idéale :</b> ${esc(a.duree_ideale)} · <b>Fréquence :</b> ${esc(a.frequence)}</p></div>
    <div class="card"><h2>Les thèmes qui font des vues</h2><div class="list">${list(a.themes_gagnants, (t) => `<div class="item"><b>${esc(t.theme)}</b><div>${esc(t.pourquoi)}</div><div class="ex">${esc((t.exemples || []).join(" · "))}</div></div>`)}</div></div>
    <div class="card"><h2>Les formules de titres</h2><div class="list">${list(a.formules_titres, (t) => `<div class="item"><b>${esc(t.formule)}</b><div class="ex">Original : ${esc(t.exemple)}</div><div>🇫🇷 ${esc(t.version_fr)} ${copyBtn(t.version_fr || "")}</div></div>`)}</div></div>
    <div class="grid2"><div class="card"><h2>Leurs points forts</h2><ul>${list(a.points_forts, (x) => `<li>${esc(x)}</li>`)}</ul><h3>Ce qu'on peut faire mieux</h3><ul>${list(a.faiblesses, (x) => `<li>${esc(x)}</li>`)}</ul></div>
    <div class="card"><h2>Accroches à reprendre</h2><ul>${list(a.accroches, (x) => `<li>${esc(x)}</li>`)}</ul><h3>Opportunités francophones</h3><ul>${list(a.opportunites_fr, (x) => `<li>${esc(x)}</li>`)}</ul></div></div>
    <div class="card"><h2>15 idées de vidéos pour toi</h2><div class="list">${list(a.idees_videos, (v) => `<div class="item"><b>${esc(v.titre_fr)}</b> ${copyBtn(v.titre_fr || "")}<div>${esc(v.angle)}</div><div class="ex">${esc(v.duree || "")}${v.inspire_de ? " · inspiré de « " + esc(v.inspire_de) + " »" : ""}</div></div>`)}</div></div>
    <div class="card"><h2>Ton plan de lancement</h2><ol>${list(a.plan_lancement, (x) => `<li>${esc(x)}</li>`)}</ol></div>`;
  }
  if (r.thumbs) {
    const t = r.thumbs;
    h += `<div class="card"><h2>Leurs miniatures</h2><div class="shots">${list(r.top.slice(0, 4), (v) => `<div class="shot" style="cursor:default"><img src="${esc(v.thumb)}"></div>`)}</div>
    <p class="mt"><b>Style :</b> ${esc(t.style)}</p><p><b>Personnages :</b> ${esc(t.personnages)}</p><p><b>Texte :</b> ${esc(t.texte)}</p><p><b>Émotion :</b> ${esc(t.emotion)}</p>
    <h3>Prompts pour tes miniatures</h3>${list(t.prompts, (p) => `<div class="prompt">${copyBtn(p)}${esc(p)}</div>`)}</div>`;
  }
  h += `<div class="card"><h2>Leurs vidéos les plus vues</h2><p class="muted small">Clique sur « Adapter » pour réécrire une vidéo en français.</p><div class="vids">${list(r.top.slice(0, 40), (v) => `<div class="vid"><img loading="lazy" src="${esc(v.thumb)}"><div><div class="tt">${esc(v.title)}</div><div class="mm">${num(v.views)} vues · ${fmt(v.duration)}</div></div><button class="btn sm" data-adapt="${esc(v.id)}">Adapter</button></div>`)}</div></div>`;
  $("#report").innerHTML = h;
  $$("[data-adapt]").forEach((b) => (b.onclick = () => { $("#adSource").value = "https://www.youtube.com/watch?v=" + b.dataset.adapt; go("adapter"); }));
}

/* ---------- Adapter ---------- */
$("#adBtn").onclick = async () => {
  const source = $("#adSource").value.trim(); if (!source) return toast("Colle un lien de vidéo ou un texte.");
  $("#adBtn").disabled = true; $("#adResult").classList.add("hidden");
  try {
    const d = await api("/api/adapt", { body: { source, liberte: $("#adLib").value, tutoiement: $("#adTu").value, consigne: $("#adConsigne").value } });
    await trackJob(d.job, $("#adJob"), { slot: "adapt", onDone: (r) => { S.lastAdapt = r; save(); drawAdapt(r); } });
  } catch (e) { $("#adJob").innerHTML = `<div class="job err">${esc(e.message)}</div>`; }
  $("#adBtn").disabled = false;
};
function drawAdapt(r) {
  $("#adScript").value = r.script;
  $("#adInfo").textContent = `${num(r.words)} mots · environ ${r.est_minutes} min de voix off`;
  const m = r.meta || {};
  $("#adMeta").textContent = [m.title, m.channel, m.views ? num(m.views) + " vues" : "", m.source].filter(Boolean).join(" · ");
  $("#adOrig").value = r.original || "";
  const s = r.seo || {};
  $("#adSeo").innerHTML = s.error ? `<div class="warn">${esc(s.error)}</div>` : `<h2>Titres, description, tags</h2>
    <div class="list">${list(s.titres, (t) => `<div class="item">${esc(t)} ${copyBtn(t)}</div>`)}</div>
    <label class="lbl">Description ${copyBtn(s.description || "")}</label><textarea rows="7" readonly>${esc(s.description || "")}</textarea>
    <label class="lbl">Tags ${copyBtn((s.tags || []).join(", "))}</label><div class="tags">${list(s.tags, (t) => `<span class="tag">${esc(t)}</span>`)}</div>
    ${s.miniature ? `<label class="lbl">Idée de miniature</label><p>${esc(s.miniature)}</p>` : ""}`;
  $("#adResult").classList.remove("hidden");
}
$("#adToVoice").onclick = () => { $("#ttsText").value = $("#adScript").value; $("#ttsText").oninput(); setVoiceMode("minimax"); go("studio"); toast("Texte envoyé : choisis ta voix et clique « Générer »"); };
$("#adToUpload").onclick = () => { $("#scriptText").value = $("#adScript").value; setVoiceMode("upload"); go("studio"); toast("Texte collé : importe ton enregistrement"); };

/* ---------- Musique (IndexedDB) ---------- */
function db() { return new Promise((res, rej) => { const r = indexedDB.open("lumina", 1); r.onupgradeneeded = () => r.result.createObjectStore("music", { keyPath: "id" }); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
async function musicAll() { try { const d = await db(); return await new Promise((res) => { const q = d.transaction("music").objectStore("music").getAll(); q.onsuccess = () => res(q.result || []); q.onerror = () => res([]); }); } catch (e) { return []; } }
async function musicGet(id) { const d = await db(); return new Promise((res) => { const q = d.transaction("music").objectStore("music").get(id); q.onsuccess = () => res(q.result); q.onerror = () => res(null); }); }
async function musicPut(t) { const d = await db(); return new Promise((res, rej) => { const tx = d.transaction("music", "readwrite"); tx.objectStore("music").put(t); tx.oncomplete = res; tx.onerror = () => rej(tx.error); }); }
async function musicDel(id) { const d = await db(); return new Promise((res) => { const tx = d.transaction("music", "readwrite"); tx.objectStore("music").delete(id); tx.oncomplete = res; }); }
$("#musicFile").onchange = () => { const n = $("#musicFile").files.length; $("#musicPick").textContent = n ? `${n} fichier(s) sélectionné(s)` : "Ajouter une ou plusieurs musiques"; };
$("#musicAdd").onclick = async () => {
  const files = [...$("#musicFile").files]; if (!files.length) return toast("Choisis d'abord un fichier audio.");
  for (const f of files) await musicPut({ id: Date.now() + "_" + Math.random().toString(36).slice(2, 7), name: f.name, source: $("#musicSrc").value, note: $("#musicNote").value, blob: f, added: Date.now() });
  $("#musicFile").value = ""; $("#musicNote").value = ""; $("#musicPick").textContent = "Ajouter une ou plusieurs musiques";
  toast("Ajouté à ta bibliothèque ✓"); renderMusic();
};
async function renderMusic() {
  const all = (await musicAll()).sort((a, b) => b.added - a.added);
  $("#musicList").innerHTML = all.length ? all.map((t) => `<div class="track"><div><b>${esc(t.name)}</b><small>${esc(t.source)}${t.note ? " · " + esc(t.note) : ""}</small></div><audio controls preload="none" data-id="${t.id}"></audio><button class="btn ghost sm" data-del="${t.id}">Supprimer</button></div>`).join("") : `<p class="muted">Aucune musique pour l'instant.</p>`;
  $$("#musicList audio").forEach(async (a) => { const t = all.find((x) => x.id === a.dataset.id); a.src = URL.createObjectURL(t.blob); });
  $$("[data-del]").forEach((b) => (b.onclick = async () => { await musicDel(b.dataset.del); renderMusic(); }));
  const cur = $("#musicSel").value;
  $("#musicSel").innerHTML = `<option value="">Aucune musique</option>` + all.map((t) => `<option value="${t.id}">${esc(t.name)}</option>`).join("");
  if (cur) $("#musicSel").value = cur; else if (all[0]) $("#musicSel").value = all[0].id;
}

/* ---------- démarrage ---------- */
(async function boot() {
  fillKeys(); setVoiceMode(S.voiceMode || "upload");
  await loadInfo();
  renderMusic();
  if (S.voiceProject) voiceReady(S.voiceProject, true);
  if (S.project) await loadStoryboard(S.project);
  if (S.lastReport) drawReport(S.lastReport);
  if (S.lastAdapt) drawAdapt(S.lastAdapt);
  // reprise des tâches en cours après un rechargement
  const J = S.jobs || {};
  if (J.prep) trackJob(J.prep, $("#prepJob"), { slot: "prep", onDone: () => loadStoryboard(S.project, true) });
  if (J.render) trackJob(J.render, $("#renderJob"), { slot: "render", onDone: () => { SB && (SB.has_final = true); showFinal(); } });
  if (J.voice) trackJob(J.voice, $("#voiceJob"), { slot: "voice", onDone: (r) => voiceReady(r.voice_project) });
  if (J.chan) trackJob(J.chan, $("#chanJob"), { slot: "chan", onDone: (r) => { S.lastReport = r; save(); drawReport(r); } });
  if (J.adapt) trackJob(J.adapt, $("#adJob"), { slot: "adapt", onDone: (r) => { S.lastAdapt = r; save(); drawAdapt(r); } });
})();
