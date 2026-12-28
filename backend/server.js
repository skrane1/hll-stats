import "dotenv/config";
import express from "express";
import cors from "cors";
import fetch from "node-fetch";

const app = express();
app.use(cors({ origin: true, methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"], allowedHeaders: ["Content-Type", "x-gwsm-admin-key", "x-gwsm-bot-key"] }));
app.use(express.json({ limit: "1mb" }));

const PORT = Number(process.env.PORT || 8787);
const ADMIN_KEY = process.env.GWSM_ADMIN_KEY || "";
const CHALLENGE_BOT_KEY = process.env.CHALLENGE_BOT_KEY || "";
const OWNER = process.env.GITHUB_OWNER || "skrane1";
const REPO = process.env.GITHUB_REPO || "hll-stats";
const BRANCH = process.env.GITHUB_BRANCH || "main";
const TOKEN = process.env.GITHUB_TOKEN || "";

function auth(req, res, next) {
  if (!ADMIN_KEY) return res.status(503).json({ error: "GWSM_ADMIN_KEY is not configured." });
  if (req.get("x-gwsm-admin-key") !== ADMIN_KEY) return res.status(401).json({ error: "Unauthorized" });
  next();
}

function ghHeaders() {
  return {
    Authorization: `Bearer ${TOKEN}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json"
  };
}

async function githubFile(path) {
  if (!TOKEN) throw new Error("GITHUB_TOKEN is not configured.");
  const url = `https://api.github.com/repos/${OWNER}/${REPO}/contents/${path}?ref=${BRANCH}`;
  const r = await fetch(url, { headers: ghHeaders() });
  if (r.status === 404) return { path, sha: null, value: null };
  if (!r.ok) throw new Error(`GitHub GET ${path}: ${r.status} ${await r.text()}`);
  const file = await r.json();
  const value = JSON.parse(Buffer.from(file.content || "", "base64").toString("utf8"));
  return { path, sha: file.sha, value };
}

async function putGithubFile(path, value, sha, message) {
  const url = `https://api.github.com/repos/${OWNER}/${REPO}/contents/${path}`;
  const body = {
    message,
    content: Buffer.from(JSON.stringify(value, null, 2) + "\n", "utf8").toString("base64"),
    branch: BRANCH
  };
  if (sha) body.sha = sha;
  const r = await fetch(url, { method: "PUT", headers: ghHeaders(), body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`GitHub PUT ${path}: ${r.status} ${await r.text()}`);
  return r.json();
}

function normalizePlayer(id, p = {}) {
  return {
    id: String(id),
    username: p.username || p.name || String(id),
    steamId: p.steamId || p.steamID || p.steamid || "",
    epicId: p.epicId || "",
    discordId: p.discordId || "",
    aliases: Array.isArray(p.aliases) ? p.aliases : [],
    createdAt: p.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}

function mergePlayers(registry, stats) {
  const out = { ...(registry?.players || {}) };
  for (const [discordId, p] of Object.entries(stats || {})) {
    if (!out[discordId]) {
      out[discordId] = normalizePlayer(discordId, {
        username: p.username || discordId,
        discordId
      });
    } else {
      out[discordId] = normalizePlayer(discordId, {
        ...out[discordId],
        username: out[discordId].username || p.username,
        discordId: out[discordId].discordId || discordId
      });
    }
  }
  return out;
}

function buildUnified(stats, registry) {
  const players = {};
  for (const [discordId, raw] of Object.entries(stats || {})) {
    const managed = registry.players?.[discordId] || registry.players?.[raw.discordId] || {};
    const values = {};
    for (const [key, value] of Object.entries(raw || {})) {
      if (["username","discordId","steamId","epicId"].includes(key)) continue;
      if (typeof value === "number" && Number.isFinite(value)) values[key] = value;
    }
    const totalKills = Object.entries(values)
      .filter(([k]) => /kill|absch|t[oö]t|counter|thanatos|mage|op|garry|alchemist|kettenblitz|sniperwizard/i.test(k))
      .reduce((n, [, v]) => n + Number(v || 0), 0);
    players[managed.steamId || managed.epicId || discordId] = {
      id: managed.steamId || managed.epicId || discordId,
      username: managed.username || raw.username || discordId,
      steamId: managed.steamId || "",
      epicId: managed.epicId || "",
      discordId: managed.discordId || discordId,
      stats: values,
      coverage: managed.steamId || managed.epicId ? "Discord + externe ID" : "Discord",
      updatedAt: new Date().toISOString(),
      legacy: { discordId, totalCategoryValue: totalKills }
    };
  }
  return { updatedAt: new Date().toISOString(), players };
}

async function syncAll() {
  const [stats, registry] = await Promise.all([
    githubFile("stats.json"),
    githubFile("players.json")
  ]);

  const players = mergePlayers(registry.value || { players: {} }, stats.value || {});
  const unified = buildUnified(stats.value || {}, { players });

  await putGithubFile("players.json", { version: 1, players }, registry.sha, "Sync GWSM player registry");
  const unifiedRemote = await githubFile("unified-stats.json");
  await putGithubFile("unified-stats.json", unified, unifiedRemote.sha, "Sync unified HLL stats");

  const metaRemote = await githubFile("sync-meta.json");
  const oldMeta = metaRemote.value || {};
  const meta = {
    ...oldMeta,
    updatedAt: unified.updatedAt,
    matches: Number(oldMeta.matches || 0),
    duplicates: Number(oldMeta.duplicates || 0),
    sources: {
      ...(oldMeta.sources || {}),
      discord: {
        status: "ok",
        updatedAt: unified.updatedAt,
        matches: Object.keys(stats.value || {}).length
      }
    },
    logs: [
      { time: unified.updatedAt, level: "info", message: `Discord/GWSM stats synchronisiert: ${Object.keys(unified.players).length} Spieler.` },
      ...(Array.isArray(oldMeta.logs) ? oldMeta.logs : [])
    ].slice(0, 50)
  };
  await putGithubFile("sync-meta.json", meta, metaRemote.sha, "Update HLL sync metadata");

  return { updatedAt: unified.updatedAt, players: Object.keys(unified.players).length };
}

app.get("/health", (_req, res) => res.json({ ok: true, service: "gwsm-hll-stats-backend" }));

function challengeWeekKey(date = new Date()) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return d.getUTCFullYear() + "-W" + String(week).padStart(2, "0");
}

function challengeMedalFor(value, limits = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  if (limits.gold != null && limits.gold !== "" && n >= Number(limits.gold)) return "Gold";
  if (limits.silver != null && limits.silver !== "" && n >= Number(limits.silver)) return "Silber";
  if (limits.bronze != null && limits.bronze !== "" && n >= Number(limits.bronze)) return "Bronze";
  return "—";
}

function challengeMythosCounts(goldHistory = []) {
  const counts = {};
  for (const entry of goldHistory) {
    const playerId = String(entry.playerId || "");
    const category = String(entry.category || "");
    if (!playerId || !category) continue;
    const key = playerId + "|" + category;
    counts[key] ||= { playerId, category, username: entry.username || playerId, gold: 0 };
    counts[key].gold++;
    if (entry.username) counts[key].username = entry.username;
  }
  return counts;
}

async function createFreshChallengeEvaluation() {
  const [challengesFile, awardsFile] = await Promise.all([
    githubFile("challenges.json"),
    githubFile("challenge-awards.json")
  ]);
  const challengeRows = challengesFile.value;
  if (!Array.isArray(challengeRows) || !challengeRows.length) {
    throw new Error("Keine Challenge-Leaderboards aus challenges.json geladen.");
  }

  const awards = awardsFile.value || {
    version: 1, settings: {}, goldHistory: [], weeklyEvaluations: [], discordOutbox: []
  };
  awards.settings ||= {};
  awards.goldHistory ||= [];
  awards.weeklyEvaluations ||= [];
  awards.discordOutbox ||= [];

  const invalid = challengeRows.filter(challenge =>
    !Array.isArray(challenge.leaderboard) ||
    challenge.leaderboard.some(player =>
      player.value == null || !Number.isFinite(Number(player.value))
    )
  );
  if (invalid.length) {
    throw new Error("Ungültige oder fehlende Challenge-Werte: " +
      invalid.map(x => x.name || x.id).join(", "));
  }

  const weekKey = challengeWeekKey();
  const evaluatedAt = new Date().toISOString();
  const evaluationId = weekKey + "-" + Date.now();
  const goldBefore = challengeMythosCounts(awards.goldHistory);

  const evaluated = challengeRows.map(challenge => {
    const category = String(challenge.category || "");
    const displayName = String(
      challenge.categoryLabel || challenge.description || category || challenge.name
    );
    const limits = awards.settings["category:" + category] ||
      awards.settings[challenge.id] || {};
    const leaderboard = [...challenge.leaderboard]
      .sort((a, b) => Number(b.value) - Number(a.value))
      .map(player => ({
        playerId: String(player.playerId || ""),
        username: player.username || player.playerId || "Unbekannt",
        value: Number(player.value),
        medal: challengeMedalFor(player.value, limits)
      }));

    for (const player of leaderboard) {
      if (player.medal !== "Gold" || !player.playerId) continue;
      const exists = awards.goldHistory.some(entry =>
        entry.weekKey === weekKey &&
        String(entry.challengeId) === String(challenge.id) &&
        String(entry.playerId) === player.playerId &&
        entry.source === "weekly-evaluation"
      );
      if (!exists) {
        awards.goldHistory.push({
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

  const goldAfter = challengeMythosCounts(awards.goldHistory);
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

  awards.weeklyEvaluations.push({
    id: evaluationId, weekKey, evaluatedAt, dataSource: "challenges.json",
    challenges: evaluated, mythos: newlyReachedMythos
  });
  const entry = {
    id: evaluationId, weekKey, createdAt: evaluatedAt,
    status: "prepared-for-bot", attempts: 0, payload
  };
  awards.discordOutbox.push(entry);

  await putGithubFile(
    "challenge-awards.json",
    awards,
    awardsFile.sha,
    "Create fresh challenge evaluation " + evaluationId
  );
  return { evaluationId, entry };
}

app.post("/api/challenge-awards/evaluate", async (req, res) => {
  try {
    if (!CHALLENGE_BOT_KEY) {
      return res.status(503).json({ error: "CHALLENGE_BOT_KEY is not configured." });
    }
    if (req.get("x-gwsm-bot-key") !== CHALLENGE_BOT_KEY) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const result = await createFreshChallengeEvaluation();
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/challenge-awards", async (_req, res) => {
  try {
    const file = await githubFile("challenge-awards.json");
    res.json(file.value || { version: 1, settings: {}, goldHistory: [], weeklyEvaluations: [], discordOutbox: [] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.put("/api/challenge-awards", async (req, res) => {
  try {
    const value = req.body || {};
    if (Number(value.version) !== 1 || !value.settings || !Array.isArray(value.goldHistory) ||
        !Array.isArray(value.weeklyEvaluations) || !Array.isArray(value.discordOutbox)) {
      return res.status(400).json({ error: "Invalid challenge-awards payload." });
    }
    // Normalize pending entries from cached/older dashboard clients.
    // Only evaluations with real medal awards are exposed as bot-ready.
    for (const entry of value.discordOutbox) {
      if (entry?.status !== "pending") continue;
      const challenges = entry?.payload?.challenges;
      const hasMedal = Array.isArray(challenges) && challenges.some(challenge =>
        Array.isArray(challenge?.leaderboard) && challenge.leaderboard.some(player =>
          ["Gold", "Silber", "Bronze"].includes(String(player?.medal || "").trim())
        )
      );
      entry.status = hasMedal ? "prepared-for-bot" : "no-medals";
    }
    const file = await githubFile("challenge-awards.json");
    await putGithubFile("challenge-awards.json", value, file.sha, "Update GWSM challenge awards");
    res.json({ ok: true, updatedAt: value.updatedAt || new Date().toISOString() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Bot acknowledgement: mark an outbox item as sent only after Discord accepted it.
app.post("/api/challenge-outbox/:id/sent", async (req, res) => {
  try {
    if (!CHALLENGE_BOT_KEY) {
      return res.status(503).json({ error: "CHALLENGE_BOT_KEY is not configured." });
    }
    if (req.get("x-gwsm-bot-key") !== CHALLENGE_BOT_KEY) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const file = await githubFile("challenge-awards.json");
    const awards = file.value || {
      version: 1, settings: {}, goldHistory: [], weeklyEvaluations: [], discordOutbox: []
    };
    const entry = (awards.discordOutbox || []).find(item => String(item.id) === String(req.params.id));
    if (!entry) return res.status(404).json({ error: "Outbox entry not found." });

    entry.status = "sent";
    entry.sentAt = new Date().toISOString();
    entry.discordMessageId = req.body?.discordMessageId || null;
    awards.updatedAt = entry.sentAt;

    await putGithubFile(
      "challenge-awards.json",
      awards,
      file.sha,
      "Mark challenge evaluation as sent: " + entry.id
    );
    res.json({ ok: true, id: entry.id, status: entry.status, sentAt: entry.sentAt });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/admin/players", auth, async (_req, res) => {
  try {
    const file = await githubFile("players.json");
    res.json(file.value || { version: 1, players: {} });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/admin/players", auth, async (req, res) => {
  try {
    const file = await githubFile("players.json");
    const registry = file.value || { version: 1, players: {} };
    const p = req.body || {};
    if (!p.username) return res.status(400).json({ error: "username is required" });
    const id = p.discordId || p.steamId || p.epicId || `player-${Date.now()}`;
    if (registry.players[id]) return res.status(409).json({ error: "Player already exists" });
    registry.players[id] = normalizePlayer(id, p);
    await putGithubFile("players.json", registry, file.sha, `Add GWSM player ${registry.players[id].username}`);
    res.json(registry.players[id]);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.put("/api/admin/players/:id", auth, async (req, res) => {
  try {
    const file = await githubFile("players.json");
    const registry = file.value || { version: 1, players: {} };
    if (!registry.players?.[req.params.id]) return res.status(404).json({ error: "Player not found" });
    registry.players[req.params.id] = normalizePlayer(req.params.id, {
      ...registry.players[req.params.id],
      ...(req.body || {})
    });
    await putGithubFile("players.json", registry, file.sha, `Update GWSM player ${registry.players[req.params.id].username}`);
    res.json(registry.players[req.params.id]);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/admin/players/:id", auth, async (req, res) => {
  try {
    const file = await githubFile("players.json");
    const registry = file.value || { version: 1, players: {} };
    if (!registry.players?.[req.params.id]) return res.status(404).json({ error: "Player not found" });
    delete registry.players[req.params.id];
    await putGithubFile("players.json", registry, file.sha, `Remove GWSM player ${req.params.id}`);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/admin/stats/sync", auth, async (_req, res) => {
  try {
    res.json({ ok: true, ...(await syncAll()) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/admin/stats/sync/player", auth, async (req, res) => {
  try {
    const result = await syncAll();
    res.json({ ok: true, ...result, requested: req.body || {} });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

if (process.env.VERCEL !== "1") app.listen(PORT, () => console.log(`GWSM Stats Backend listening on :${PORT}`));

export default app;
