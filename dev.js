/*
 * GWSM HLL Stats Dev Dashboard
 * GitHub Pages reads the repository; an optional backend can handle writes.
 */
const API_BASE = String(window.GWSM_STATS_API || "").replace(/\/$/, "");
let ADMIN_KEY = sessionStorage.getItem("gwsm_admin_key") || "";
let GITHUB_TOKEN = sessionStorage.getItem("gwsm_github_token") || "";
const GH_OWNER = "skrane1";
const GH_REPO = "hll-stats";
const GH_BRANCH = "main";
let unified = { updatedAt: null, players: {} };
let syncMeta = { sources: {}, matches: 0, duplicates: 0, logs: [] };

const $ = selector => document.querySelector(selector);
const esc = value => String(value ?? "").replace(/[&<>"']/g, char => ({
  "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"
}[char]));
const dateLabel = value => value ? new Date(value).toLocaleString("de-DE") : "—";

async function getJson(file, fallback) {
  // GitHub Pages can keep JSON files cached independently of the HTML.
  // Read the repository source first so the Dev dashboard always sees the
  // same sync-meta/unified data that the GitHub Action just committed.
  try {
    const response = await fetch(
      `https://raw.githubusercontent.com/${GH_OWNER}/${GH_REPO}/${GH_BRANCH}/${file}?t=${Date.now()}`,
      { cache: "no-store" }
    );
    if (response.ok) return await response.json();
  } catch (_) {}

  try {
    const response = await fetch(`./${file}?t=${Date.now()}`, { cache: "no-store" });
    if (response.ok) return await response.json();
  } catch (_) {}

  return fallback;
}

function setStatus(message, good = true) {
  if ($("#dev-status")) $("#dev-status").textContent = message;
  if ($("#sync-state")) $("#sync-state").textContent = message;
  const dot = document.querySelector(".status-dot");
  if (dot) dot.style.background = good ? "#77a56b" : "#a56b6b";
}

function authHeaders(extra = {}) {
  ADMIN_KEY = $("#admin-key")?.value || ADMIN_KEY;
  if (ADMIN_KEY) sessionStorage.setItem("gwsm_admin_key", ADMIN_KEY);
  return { "Content-Type": "application/json", "x-gwsm-admin-key": ADMIN_KEY, ...extra };
}

async function apiJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: authHeaders(options.headers || {})
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}
async function githubFile(path) {
  if (!GITHUB_TOKEN) throw new Error("GitHub-Token fehlt");
  const response = await fetch(`https://api.github.com/repos/${GH_OWNER}/${GH_REPO}/contents/${path}?ref=${GH_BRANCH}`, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      "X-GitHub-Api-Version": "2026-03-10"
    },
    cache: "no-store"
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || `GitHub HTTP ${response.status}`);
  const bytes = Uint8Array.from(atob(data.content.replace(/\\n/g, "")), c => c.charCodeAt(0));
  return { content: new TextDecoder().decode(bytes), sha: data.sha };
}

function base64Utf8(value) {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

async function githubWriteFile(path, content, sha, message) {
  if (!GITHUB_TOKEN) throw new Error("GitHub-Token fehlt");
  const response = await fetch(`https://api.github.com/repos/${GH_OWNER}/${GH_REPO}/contents/${path}`, {
    method: "PUT",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      "X-GitHub-Api-Version": "2026-03-10",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      message,
      content: base64Utf8(content),
      sha,
      branch: GH_BRANCH
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || `GitHub HTTP ${response.status}`);
  return data;
}

async function loadRepositoryPlayers() {
  const file = await githubFile("players.json");
  return { data: JSON.parse(file.content), sha: file.sha };
}

async function saveRepositoryPlayers(players, sha, message) {
  const next = JSON.stringify(players, null, 2) + "\n";
  return githubWriteFile("players.json", next, sha, message);
}

async function migrateLocalPlayers() {
  if (!GITHUB_TOKEN) return;
  const local = JSON.parse(localStorage.getItem("gwsm_managed_players") || "{}");
  const localSteam = Object.values(local).filter(p => p && p.steamId);
  if (!localSteam.length) return;

  try {
    const { data, sha } = await loadRepositoryPlayers();
    data.version = 1;
    data.players ||= {};
    let changed = false;

    for (const localPlayer of localSteam) {
      const id = localPlayer.discordId || localPlayer.id;
      if (!id) continue;
      const existing = data.players[id] || {
        id,
        username: localPlayer.username || id,
        steamId: "",
        epicId: "",
        discordId: localPlayer.discordId || id,
        aliases: [],
        createdAt: new Date().toISOString()
      };
      if (localPlayer.steamId && existing.steamId !== localPlayer.steamId) {
        existing.steamId = localPlayer.steamId;
        existing.updatedAt = new Date().toISOString();
        data.players[id] = existing;
        changed = true;
      }
    }

    if (changed) {
      await saveRepositoryPlayers(data, sha, "Sync player identifiers from Dev");
      localStorage.removeItem("gwsm_managed_players");
      setStatus("Lokale Spieler-IDs ins Repository übernommen");
    }
  } catch (error) {
    setStatus(`Repository-Speicherung: ${error.message}`, false);
  }
}

function renderSources() {
  const sources = [
    ["CRCON", "crcon"],
    ["Frostbite", "frostbite"],
    ["HLL Ratings", "hll-ratings"],
    ["HLLRecords", "hllrecords"],
    ["HLLStats.dev", "hllstats.dev"],
    ["Discord", "discord"]
  ];

  $("#sources").innerHTML = sources.map(([name, key]) => {
    const source = syncMeta.sources?.[key] || {};
    let status = source.status;
    if (!status) {
      status =
        key === "discord" ? "ok" :
        key === "crcon" || key === "frostbite" ? "Nicht verbunden" :
        key === "hllrecords" ? "API erforderlich" :
        "SteamID erforderlich";
    }
    const stateClass = status === "ok" ? "ok" : (status.startsWith("Fehler") || status.includes("403") ? "error" : "pending");

    return `<div class="source-card">
      <div class="source-title">
        <b>${esc(name)}</b>
        <span class="source-state ${stateClass}">${esc(status)}</span>
      </div>
      <div class="source-meta">Letztes Update: ${dateLabel(source.updatedAt)}</div>
      <div class="source-meta">Matches: ${Number(source.matches || 0).toLocaleString("de-DE")}</div>
      ${source.error ? `<div class="source-error">${esc(source.error)}</div>` : ""}
    </div>`;
  }).join("");
}

function renderPlayers() {
  const query = ($("#dev-search")?.value || "").trim().toLocaleLowerCase("de-DE");
  const players = Object.entries(unified.players || {})
    .map(([id, player]) => ({ id, ...player }))
    .filter(player =>
      !query ||
      String(player.username || player.id).toLocaleLowerCase("de-DE").includes(query)
    )
    .sort((a, b) =>
      String(a.username || a.id).localeCompare(String(b.username || b.id), "de-DE")
    );

  $("#dev-players").innerHTML = players.length
    ? `<table>
        <thead><tr><th>Spieler</th><th>SteamID64</th><th>Stats</th><th>Coverage</th><th>Update</th></tr></thead>
        <tbody>
          ${players.map(player => `
            <tr>
              <td><b>${esc(player.username || player.id)}</b></td>
              <td><input class="inline-steam" data-player-id="${esc(player.discordId || player.id)}" value="${esc(player.steamId || "")}" placeholder="SteamID64" inputmode="numeric"></td>
              <td>${Object.keys(player.stats || {}).length} Kategorien</td>
              <td>${esc(player.coverage || "Discord")}</td>
              <td class="muted">${dateLabel(player.updatedAt)}</td>
            </tr>`).join("")}
        </tbody>
      </table>`
    : `<div class="empty">Keine Unified-Stats vorhanden.</div>`;

  document.querySelectorAll(".inline-steam").forEach(input => {
    input.addEventListener("change", () => saveSteam(input));
  });
}

async function saveSteam(input) {
  const id = input.dataset.playerId;
  const steamId = input.value.trim();

  try {
    if (API_BASE) {
      await apiJson(`${API_BASE}/api/admin/players/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: JSON.stringify({ steamId })
      });
      setStatus("SteamID gespeichert");
      return load();
    }

    const { data, sha } = await loadRepositoryPlayers();
    data.players ||= {};
    const player = data.players[id];
    if (!player) throw new Error("Spieler nicht im Repository gefunden");
    player.steamId = steamId;
    player.updatedAt = new Date().toISOString();
    await saveRepositoryPlayers(data, sha, `Set SteamID for ${player.username || id}`);
    setStatus("SteamID im Repository gespeichert");
    await load();
  } catch (error) {
    setStatus(`SteamID konnte nicht gespeichert werden: ${error.message}`, false);
  }
}

function renderLogs() {
  const logs = Array.isArray(syncMeta.logs) ? syncMeta.logs : [];

  $("#sync-log").innerHTML = logs.length
    ? logs.slice(0, 30).map(log => `
      <div class="log-row">
        <span class="log-time">${dateLabel(log.time)}</span>
        <span class="log-level">${esc(log.level || "info")}</span>
        <span>${esc(log.message || "")}</span>
      </div>`).join("")
    : `<div class="empty">Noch keine Sync-Informationen.</div>`;
}


let challengeRows = [];
let challengeAwards = { version: 1, settings: {}, goldHistory: [], weeklyEvaluations: [], discordOutbox: [] };
let challengeExportText = "";

const CHALLENGE_CATALOG = [
  ["commander-counter", "COMMANDER CREMATOR – Kommandantenabschüsse"],
  ["you-shall-not-pass", "YOU SHALL NOT PASS – Zerstörte Fahrzeuge"],
  ["meele-mage", "MEELE-MAGE – Nahkampftötungen"],
  ["garry-grounder", "GARRY GROUNDER – Zerstörte Garnisonen"],
  ["alchemist", "ALCHEMIST – Gebaute Knotenpunkte"],
  ["kettenblitz", "KETTENBLITZ – Tötungen aus Fahrzeug"],
  ["sniperwizard", "SNIPERWIZARD – Längster Kopfschuss"],
  ["Oppenheimer", "OPPENHEIMER – Sprengstofftötungen"],
  ["arcan-commando", "ARCANE-COMMANDO – Infanterieabschüsse"],
  ["NECROMANCER", "NECROMANCER – Wiederbelebungen"],
  ["WO OP?", "WO OP? – Zerstörte Außenposten"],
  ["headhunter", "HEADHUNTER"],
  ["officer-down", "OFFICER DOWN"],
  ["thanatos", "THANATOS"]
];

function challengeWeekKey(date = new Date()) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return d.getUTCFullYear() + "-W" + String(week).padStart(2, "0");
}

function medalFor(value, limits = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  if (limits.gold != null && limits.gold !== "" && n >= Number(limits.gold)) return "Gold";
  if (limits.silver != null && limits.silver !== "" && n >= Number(limits.silver)) return "Silber";
  if (limits.bronze != null && limits.bronze !== "" && n >= Number(limits.bronze)) return "Bronze";
  return "—";
}

function mythosCounts() {
  // Mythos is earned separately for each challenge/category.
  const counts = {};
  for (const entry of challengeAwards.goldHistory || []) {
    const id = String(entry.playerId || "");
    const category = String(entry.category || "");
    if (!id || !category) continue;
    const key = id + "|" + category;
    counts[key] ||= { playerId: id, category, username: entry.username || id, gold: 0 };
    counts[key].gold++;
    if (entry.username) counts[key].username = entry.username;
  }
  return counts;
}

function renderChallengeAwards() {
  const counts = mythosCounts();
  const mythos = Object.values(counts).filter(p => p.gold >= 3)
    .sort((a, b) => a.category.localeCompare(b.category, "de") || b.gold - a.gold || a.username.localeCompare(b.username, "de"));
  $("#challenge-mythos-summary").innerHTML =
    '<div class="challenge-mythos-card"><span class="challenge-medal-icon">✦</span><div><b>MYTHOS · 3× GOLD</b><div class="muted">' +
    (mythos.length ? mythos.map(p => esc(p.username) + " – " + esc(p.category) + " (" + p.gold + "×)").join(" · ") : "Noch niemand hat 3 Gold-Auszeichnungen erreicht.") +
    '</div></div></div><div class="challenge-gold-total"><b>' + (challengeAwards.goldHistory || []).length +
    '</b><span>gespeicherte Gold-Auszeichnungen</span></div>';

  const list = $("#challenge-list");
  if (!list) return;
  if (!challengeRows.length) {
    list.innerHTML = '<div class="empty">Keine Challenges in challenges.json gefunden.</div>';
    return;
  }

  list.innerHTML = challengeRows.map(challenge => {
    const limits = challengeAwards.settings?.["category:" + challenge.category] || challengeAwards.settings?.[challenge.id] || {};
    const leaderboard = [...(challenge.leaderboard || [])].sort((a,b) => Number(b.value || 0) - Number(a.value || 0));
    const boardRows = leaderboard.map((player, index) => {
      const medal = medalFor(player.value, limits);
      const pGold = counts[String(player.playerId) + "|" + String(challenge.category || "")]?.gold || 0;
      return '<tr><td>' + (index + 1) + '</td><td><b>' + esc(player.username || player.playerId) +
        '</b></td><td>' + Number(player.value || 0).toLocaleString("de-DE") + '</td><td><span class="challenge-medal ' +
        medal.toLowerCase() + '">' + esc(medal) + '</span></td><td>' + pGold + '/3 ' +
        (pGold >= 3 ? '<span class="challenge-mythos-tag">MYTHOS</span>' : '') + '</td></tr>';
    }).join("");

    return '<article class="challenge-card" data-challenge-id="' + esc(challenge.id) + '">' +
      '<div class="challenge-card-head"><div><span class="eyebrow">CHALLENGE · ' + esc(challenge.category || '') +
      '</span><h3>' + esc(challenge.name || "Challenge") + '</h3><div class="muted">' +
      esc(challenge.description || challenge.categoryLabel || '') + '</div></div><div class="challenge-card-meta"><span>' +
      leaderboard.length + ' Spieler</span><span>ID ' + esc(challenge.id) + '</span></div></div>' +

      '<div class="challenge-board-wrap"><table class="challenge-board"><thead><tr><th>#</th><th>Spieler</th><th>Wert</th><th>Medaille</th><th>Gold / Mythos</th></tr></thead><tbody>' +
      (boardRows || '<tr><td colspan="5" class="muted">Noch keine Leaderboard-Einträge.</td></tr>') + '</tbody></table></div>' +
      '<div class="challenge-history-add"><b>Historische Gold-Auszeichnung nachtragen</b><div class="challenge-history-form">' +
      '<input type="text" data-history-player placeholder="Spielername"><input type="text" data-history-id placeholder="Discord-Spieler-ID">' +
      '<input type="number" step="any" data-history-value placeholder="Gold-Wert"><input type="date" data-history-date value="' +
      new Date().toISOString().slice(0,10) + '"><button class="refresh challenge-add-history">Gold nachtragen</button></div></div>' +
      '<div class="challenge-card-foot">Dauerhaft gespeicherte Golds für diese Challenge: ' +
      (challengeAwards.goldHistory || []).filter(x => String(x.challengeId) === String(challenge.id)).length + '</div></article>';
  }).join("");

  const settingsHost = $("#challenge-medal-settings");
  if (settingsHost) settingsHost.innerHTML = CHALLENGE_CATALOG.map(([key, name]) => {
    const limits = challengeAwards.settings?.["category:" + key] || {};
    return '<article class="challenge-setting-card" data-category-key="' + esc(key) + '">' +
      '<h4>' + esc(name) + '</h4><div class="challenge-thresholds">' +
      '<label class="threshold-field gold-field"><span>Gold ab</span><input type="number" step="any" data-medal-limit="gold" value="' + (limits.gold ?? '') + '" placeholder="Wert"></label>' +
      '<label class="threshold-field silver-field"><span>Silber ab</span><input type="number" step="any" data-medal-limit="silver" value="' + (limits.silver ?? '') + '" placeholder="Wert"></label>' +
      '<label class="threshold-field bronze-field"><span>Bronze ab</span><input type="number" step="any" data-medal-limit="bronze" value="' + (limits.bronze ?? '') + '" placeholder="Wert"></label>' +
      '<button class="refresh challenge-save-category">Speichern</button></div></article>';
  }).join("");

  const latest = (challengeAwards.discordOutbox || []).slice(-1)[0];
  challengeExportText = latest ? JSON.stringify(latest.payload, null, 2) : "";
  $("#challenge-discord-preview").textContent = latest
    ? (latest.payload.title || "Wochenauswertung") + "\n\n" + (latest.payload.content || "") + "\n\nJSON:\n" + challengeExportText
    : "Noch keine Wochenauswertung erstellt.";
  $("#challenge-copy-export").disabled = !latest;
}

async function saveChallengeAwards(message = "Update challenge medal settings") {
  if (!API_BASE) throw new Error("Backend-Adresse fehlt noch in config.js. Der GitHub-Token wird danach serverseitig verwendet und muss nicht im Browser eingegeben werden.");
  challengeAwards.updatedAt = new Date().toISOString();
  await apiJson(API_BASE + "/api/challenge-awards", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(challengeAwards)
  });
}

async function saveChallengeLimits(card) {
  const key = card.dataset.categoryKey;
  const limits = {};
  card.querySelectorAll("[data-medal-limit]").forEach(input => {
    const value = input.value.trim();
    if (value !== "") {
      const number = Number(value);
      if (!Number.isFinite(number) || number < 0) throw new Error("Medaillen-Grenzen müssen gültige Werte ab 0 sein.");
      limits[input.dataset.medalLimit] = number;
    }
  });
  if (limits.gold != null && limits.silver != null && limits.gold < limits.silver) throw new Error("Gold-Grenze muss mindestens so hoch wie Silber sein.");
  if (limits.silver != null && limits.bronze != null && limits.silver < limits.bronze) throw new Error("Silber-Grenze muss mindestens so hoch wie Bronze sein.");
  challengeAwards.settings ||= {};
  challengeAwards.settings["category:" + key] = limits;
  await saveChallengeAwards("Set medal thresholds for category " + key);
  renderChallengeAwards();
  setStatus("Medaillenwerte für " + key + " gespeichert");
}

async function addHistoricalGold(card) {
  const challenge = challengeRows.find(x => String(x.id) === String(card.dataset.challengeId));
  const username = card.querySelector("[data-history-player]").value.trim();
  const playerId = card.querySelector("[data-history-id]").value.trim();
  const value = Number(card.querySelector("[data-history-value]").value);
  const date = card.querySelector("[data-history-date]").value;
  if (!username || !playerId || !date || !Number.isFinite(value)) throw new Error("Bitte Spielername, Discord-ID, Gold-Wert und Datum ausfüllen.");
  challengeAwards.goldHistory ||= [];
  challengeAwards.goldHistory.push({
    challengeId: challenge.id, challengeName: displayName, category: challenge.category,
    playerId, username, value, date: new Date(date + "T12:00:00Z").toISOString(),
    weekKey: challengeWeekKey(new Date(date + "T12:00:00Z")), source: "manual-backfill"
  });
  await saveChallengeAwards("Backfill historical Gold for " + username);
  renderChallengeAwards();
  setStatus("Historisches Gold für " + username + " nachgetragen");
}

async function evaluateChallengeWeek() {
  const weekKey = challengeWeekKey();
  const evaluatedAt = new Date().toISOString();
  const evaluationId = weekKey + "-" + Date.now();

  // The challenge-specific leaderboard in challenges.json is the sole
  // source for medal evaluation. Never substitute unified lifetime stats.
  if (!Array.isArray(challengeRows) || !challengeRows.length) {
    throw new Error("Keine Challenge-Leaderboards aus challenges.json geladen.");
  }

  const invalid = challengeRows.filter(challenge =>
    !Array.isArray(challenge.leaderboard) ||
    challenge.leaderboard.some(player =>
      player.value == null || !Number.isFinite(Number(player.value))
    )
  );
  if (invalid.length) {
    throw new Error(
      "Ungültige oder fehlende Challenge-Werte: " +
      invalid.map(x => x.name || x.id).join(", ")
    );
  }

  // Snapshot before this run. Historical/manual Gold remains untouched.
  const goldBefore = mythosCounts();

  const evaluated = challengeRows.map(challenge => {
    const category = String(challenge.category || "");
    // The challenge codeword (e.g. "SNUS") is not the display name.
    // Prefer the actual challenge title stored in categoryLabel/description.
    const displayName = String(
      challenge.categoryLabel || challenge.description || category || challenge.name
    );
    const limits = challengeAwards.settings?.["category:" + category] ||
      challengeAwards.settings?.[challenge.id] || {};
    const leaderboard = [...challenge.leaderboard]
      .sort((a, b) => Number(b.value) - Number(a.value))
      .map(player => ({
        playerId: String(player.playerId || ""),
        username: player.username || player.playerId || "Unbekannt",
        value: Number(player.value),
        medal: medalFor(player.value, limits)
      }));

    // A player can receive at most one weekly Gold per challenge/category.
    // Re-running the evaluation creates a new snapshot, but never deletes
    // or duplicates a historical Gold award.
    for (const player of leaderboard) {
      if (player.medal !== "Gold" || !player.playerId) continue;
      const exists = (challengeAwards.goldHistory || []).some(entry =>
        entry.weekKey === weekKey &&
        String(entry.challengeId) === String(challenge.id) &&
        String(entry.playerId) === player.playerId &&
        entry.source === "weekly-evaluation"
      );
      if (!exists) {
        challengeAwards.goldHistory.push({
          id: evaluationId + ":" + challenge.id + ":" + player.playerId,
          challengeId: challenge.id,
          challengeName: challenge.name,
          category,
          playerId: player.playerId,
          username: player.username,
          value: player.value,
          date: evaluatedAt,
          weekKey,
          source: "weekly-evaluation",
          evaluationId
        });
      }
    }

    return {
      challengeId: challenge.id,
      name: displayName,
      category,
      limits: { ...limits },
      leaderboard
    };
  });

  const goldAfter = mythosCounts();
  const newlyReachedMythos = Object.values(goldAfter)
    .filter(player =>
      player.gold >= 3 &&
      (goldBefore[String(player.playerId) + "|" + String(player.category)]?.gold || 0) < 3 &&
      !["headhunter", "officer-down"].includes(String(player.category).toLowerCase())
    )
    .map(player => ({
      playerId: player.playerId,
      username: player.username,
      category: player.category,
      gold: player.gold,
      title: "MYTHOS"
    }));

  const payload = {
    id: evaluationId,
    title: "GWSM Challenge-Auswertung · " + weekKey,
    weekKey,
    evaluatedAt,
    dataSource: "challenges.json",
    content: evaluated.map(challenge => {
      const rows = challenge.leaderboard.filter(player => player.medal !== "—");
      return "**" + challenge.name + " – " + challenge.category + "**\\n" +
        (rows.length
          ? rows.map(player =>
              (player.medal === "Gold" ? "🥇" : player.medal === "Silber" ? "🥈" : "🥉") +
              " " + player.username + ": " + player.value
            ).join("\\n")
          : "Keine Medaillen erreicht.");
    }).join("\\n\\n"),
    challenges: evaluated,
    mythos: newlyReachedMythos
  };

  challengeAwards.weeklyEvaluations ||= [];
  // Append-only: previous runs of the same week remain archived.
  challengeAwards.weeklyEvaluations.push({
    id: evaluationId,
    weekKey,
    evaluatedAt,
    dataSource: "challenges.json",
    challenges: evaluated,
    mythos: newlyReachedMythos
  });

  challengeAwards.discordOutbox ||= [];
  challengeAwards.discordOutbox.push({
    id: evaluationId,
    weekKey,
    createdAt: evaluatedAt,
    status: "prepared-for-bot",
    attempts: 0,
    payload
  });

  await saveChallengeAwards("Archive challenge evaluation " + evaluationId);
  renderChallengeAwards();
  setStatus("Auswertung " + evaluationId + " gespeichert · Discord-Versand ausstehend");
}

async function loadChallengeAwards() {
  challengeRows = await getJson("challenges.json", []);
  // Challenge awards are persisted by the backend, not served from the static repository snapshot.
  // Always reload the authoritative API value.
  if (!API_BASE) throw new Error("Backend-Adresse fehlt in config.js.");
  challengeAwards = await fetch(API_BASE + "/api/challenge-awards?t=" + Date.now(), {
    cache: "no-store"
  }).then(async response => {
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "HTTP " + response.status);
    return data;
  });
  challengeAwards.settings ||= {};
  challengeAwards.goldHistory ||= [];
  challengeAwards.weeklyEvaluations ||= [];
  challengeAwards.discordOutbox ||= [];
  renderChallengeAwards();
}

async function load() {
  // Repository data is the source of truth. Browser localStorage never
  // replaces synchronized repository data.
  unified = await getJson("unified-stats.json", { updatedAt: null, players: {} });
  syncMeta = await getJson("sync-meta.json", {
    sources: {}, matches: 0, duplicates: 0, logs: []
  });
  await loadChallengeAwards();

  $("#last-sync").textContent = unified.updatedAt ? dateLabel(unified.updatedAt) : "—";
  $("#player-count").textContent = Object.keys(unified.players || {}).length.toLocaleString("de-DE");
  $("#match-count").textContent = Number(syncMeta.matches || 0).toLocaleString("de-DE");
  $("#duplicate-count").textContent = Number(syncMeta.duplicates || 0).toLocaleString("de-DE");

  renderSources();
  renderPlayers();
  renderLogs();
  await loadManagedPlayers();
}

function clearPlayerForm() {
  ["player-username", "player-steam", "player-epic", "player-discord"].forEach(id => {
    if ($("#" + id)) $("#" + id).value = "";
  });
  $("#player-save").dataset.editId = "";
  $("#player-save").textContent = "＋ Spieler hinzufügen";
}

async function loadManagedPlayers() {
  if (API_BASE) {
    try {
      const data = await apiJson(`${API_BASE}/api/admin/players`);
      renderManagedPlayers(
        Object.entries(data.players || {}).map(([id, player]) => ({ id, ...player }))
      );
      return;
    } catch (error) {
      setStatus("Backend nicht erreichbar – Repository-Daten werden angezeigt", false);
    }
  }

  const repository = await getJson("players.json", { version: 1, players: {} });
  const local = JSON.parse(localStorage.getItem("gwsm_managed_players") || "{}");
  const merged = { ...(repository.players || {}), ...local };

  renderManagedPlayers(
    Object.entries(merged).map(([id, player]) => ({ id, ...player }))
  );
}

function renderManagedPlayers(players) {
  $("#managed-players").innerHTML = players.length
    ? `<div class="admin-player-list">
        ${players.map(player => `
          <div class="admin-player-row">
            <div>
              <b>${esc(player.username || player.id)}</b>
              <div class="muted">
                Steam: ${esc(player.steamId || "—")} ·
                Epic: ${esc(player.epicId || "—")} ·
                Discord: ${esc(player.discordId || "—")}
              </div>
            </div>
            <div class="admin-row-actions">
              <button class="refresh mini-edit" data-id="${esc(player.id)}">Bearbeiten</button>
              <button class="danger mini-delete" data-id="${esc(player.id)}">Entfernen</button>
            </div>
          </div>`).join("")}
      </div>`
    : `<div class="empty">Noch keine Spieler verwaltet.</div>`;

  document.querySelectorAll(".mini-edit").forEach(button => {
    button.addEventListener("click", () => editManagedPlayer(button.dataset.id, players));
  });
  document.querySelectorAll(".mini-delete").forEach(button => {
    button.addEventListener("click", () => deleteManagedPlayer(button.dataset.id));
  });
}

async function saveManagedPlayer() {
  const payload = {
    username: $("#player-username").value.trim(),
    steamId: $("#player-steam").value.trim(),
    epicId: $("#player-epic").value.trim(),
    discordId: $("#player-discord").value.trim()
  };

  if (!payload.username) {
    setStatus("Spielername erforderlich", false);
    return;
  }

  const editId = $("#player-save").dataset.editId;

  if (API_BASE) {
    try {
      await apiJson(
        `${API_BASE}/api/admin/players${editId ? "/" + encodeURIComponent(editId) : ""}`,
        {
          method: editId ? "PUT" : "POST",
          body: JSON.stringify(payload)
        }
      );
      clearPlayerForm();
      await load();
      setStatus("Spieler gespeichert");
      return;
    } catch (error) {
      setStatus(`Backend-Fehler: ${error.message}`, false);
      return;
    }
  }

  try {
    const { data, sha } = await loadRepositoryPlayers();
    data.version = 1;
    data.players ||= {};
    const id = editId || payload.discordId || payload.steamId || payload.epicId || `player-${Date.now()}`;
    const existing = data.players[id] || {};
    data.players[id] = {
      id,
      ...existing,
      ...payload,
      aliases: Array.isArray(existing.aliases) ? existing.aliases : [],
      createdAt: existing.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    await saveRepositoryPlayers(data, sha, `${editId ? "Update" : "Add"} GWSM player ${payload.username}`);
    clearPlayerForm();
    await load();
    setStatus("Spieler im Repository gespeichert");
  } catch (error) {
    setStatus(`Repository-Fehler: ${error.message}`, false);
  }
}

function editManagedPlayer(id, players) {
  const player = players.find(item => item.id === id);
  if (!player) return;

  $("#player-username").value = player.username || "";
  $("#player-steam").value = player.steamId || "";
  $("#player-epic").value = player.epicId || "";
  $("#player-discord").value = player.discordId || "";
  $("#player-save").dataset.editId = id;
  $("#player-save").textContent = "Speichern";
  window.scrollTo({ top: 0, behavior: "smooth" });
}

async function deleteManagedPlayer(id) {
  if (!confirm("Diesen GWSM-Spieler wirklich entfernen?")) return;

  if (API_BASE) {
    try {
      await apiJson(`${API_BASE}/api/admin/players/${encodeURIComponent(id)}`, {
        method: "DELETE"
      });
      await load();
      setStatus("Spieler entfernt");
      return;
    } catch (error) {
      setStatus(`Backend-Fehler: ${error.message}`, false);
      return;
    }
  }

  try {
    const { data, sha } = await loadRepositoryPlayers();
    if (!data.players?.[id]) throw new Error("Spieler nicht im Repository gefunden");
    delete data.players[id];
    await saveRepositoryPlayers(data, sha, `Remove GWSM player ${id}`);
    await load();
    setStatus("Spieler aus dem Repository entfernt");
  } catch (error) {
    setStatus(`Repository-Fehler: ${error.message}`, false);
  }
}

async function triggerSync() {
  setStatus("Repository-Sync wird geprüft …");

  try {
    await load();

    const updated = unified.updatedAt ? new Date(unified.updatedAt) : null;
    const ageMinutes = updated
      ? Math.max(0, Math.round((Date.now() - updated.getTime()) / 60000))
      : null;

    if (ageMinutes !== null && ageMinutes <= 10) {
      setStatus(
        `Synchronisiert vor ${ageMinutes} Min. – ${Object.keys(unified.players || {}).length} Spieler`
      );
      return;
    }

    setStatus(
      "GitHub Actions führt den automatischen Sync spätestens im nächsten Lauf aus."
    );
    window.open(
      "https://github.com/skrane1/hll-stats/actions/workflows/gwsm-stats-sync.yml",
      "_blank",
      "noopener,noreferrer"
    );
  } catch (error) {
    setStatus(`Sync-Status konnte nicht geladen werden: ${error.message}`, false);
  }
}


$("#challenge-list")?.addEventListener("click", async event => {
  const button = event.target.closest("button");
  if (!button) return;
  const card = button.closest("[data-category-key], [data-challenge-id]");
  if (!card) return;
  try {
    if (button.classList.contains("challenge-save-category")) await saveChallengeLimits(card);
    if (button.classList.contains("challenge-add-history")) await addHistoricalGold(card);
  } catch (error) {
    setStatus(error.message, false);
  }
});

// Medal threshold cards live in #challenge-medal-settings, not #challenge-list.
$("#challenge-medal-settings")?.addEventListener("click", async event => {
  const button = event.target.closest("button.challenge-save-category");
  if (!button) return;
  const card = button.closest("[data-category-key]");
  if (!card) return;
  button.disabled = true;
  const originalLabel = button.textContent;
  button.textContent = "Speichert …";
  try {
    await saveChallengeLimits(card);
  } catch (error) {
    setStatus("Medaillenwerte konnten nicht gespeichert werden: " + error.message, false);
  } finally {
    button.disabled = false;
    button.textContent = originalLabel;
  }
});
$("#challenge-evaluate")?.addEventListener("click", async () => {
  try {
    if (!confirm("Aktuelle Challenge-Leaderboards für diese Woche auswerten und Gold-Auszeichnungen dauerhaft speichern?")) return;
    await evaluateChallengeWeek();
  } catch (error) {
    setStatus("Auswertung fehlgeschlagen: " + error.message, false);
  }
});
document.querySelectorAll("[data-dev-tab]").forEach(button => button.addEventListener("click", () => {
  const tab = button.dataset.devTab;
  document.querySelectorAll("[data-dev-tab]").forEach(item => item.classList.toggle("active", item === button));
  document.querySelectorAll("[data-dev-panel]").forEach(panel => panel.classList.toggle("active", panel.dataset.devPanel === tab));
}));

$("#challenge-copy-export")?.addEventListener("click", async () => {
  if (!challengeExportText) return;
  try {
    await navigator.clipboard.writeText(challengeExportText);
    setStatus("Discord-Export in die Zwischenablage kopiert");
  } catch (_) {
    setStatus("Kopieren nicht möglich – JSON kann aus dem Exportfeld markiert werden.", false);
  }
});

$("#sync-all")?.addEventListener("click", triggerSync);
$("#sync-selected")?.addEventListener("click", triggerSync);
$("#player-save")?.addEventListener("click", saveManagedPlayer);
$("#player-steam")?.addEventListener("keydown", event => {
  if (event.key === "Enter") saveManagedPlayer();
});
$("#player-username")?.addEventListener("keydown", event => {
  if (event.key === "Enter") saveManagedPlayer();
});
$("#dev-search")?.addEventListener("input", renderPlayers);

if ($("#admin-key")) {
  $("#admin-key").value = ADMIN_KEY;
  $("#admin-key").placeholder = "Optional: Admin-Key für Spielerverwaltung";
  $("#admin-key").title = "Für Medaillengrenzen nicht erforderlich.";
  $("#admin-key").addEventListener("change", () => {
    ADMIN_KEY = $("#admin-key").value.trim();
    if (ADMIN_KEY) sessionStorage.setItem("gwsm_admin_key", ADMIN_KEY);
    else sessionStorage.removeItem("gwsm_admin_key");
  });
}
setInterval(() => {
  if ($("#dev-clock")) $("#dev-clock").textContent = new Date().toLocaleTimeString("de-DE");
}, 1000);

load();
setInterval(load, 30000);
