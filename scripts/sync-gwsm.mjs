import fs from "node:fs/promises";

const readJson = async (path, fallback) => {
  try { return JSON.parse(await fs.readFile(path, "utf8")); }
  catch { return fallback; }
};

const now = new Date().toISOString();
// Unified schema includes source-specific HLLStats.dev career data.
const stats = await readJson("stats.json", {});
const registry = await readJson("players.json", { version: 1, players: {} });
const unified = await readJson("unified-stats.json", { updatedAt: null, players: {} });
const meta = await readJson("sync-meta.json", { sources: {}, matches: 0, duplicates: 0, logs: [] });

const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const steamIdValid = value => /^7656119\d{10}$/.test(String(value || "").trim());
const escapeRegex = value => String(value).replace(/[.*+?^$()|[\]\\]/g, "\\$&");

const decodeHtml = value => String(value || "")
  .replace(/&nbsp;/gi, " ")
  .replace(/&amp;/gi, "&")
  .replace(/&quot;/gi, '"')
  .replace(/&#39;/gi, "'")
  .replace(/&lt;/gi, "<")
  .replace(/&gt;/gi, ">");

const htmlToText = html => decodeHtml(
  String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
).replace(/\s+/g, " ").trim();

const numberAfterLabel = (text, label, occurrence = 0) => {
  const exact = new RegExp("(^|\\n)\\s*" + escapeRegex(label) + "\\s*(?:\\n|$)\\s*([0-9][0-9,]*(?:\.[0-9]+)?)", "gi");
  let m;
  let index = 0;
  while ((m = exact.exec(String(text || "")))) {
    if (index++ === occurrence) {
      const n = Number(m[2].replace(/,/g, ""));
      return Number.isFinite(n) ? n : null;
    }
  }

  const re = new RegExp("\\b" + escapeRegex(label) + "\\b\\s*[:\\-]?\\s*([0-9][0-9,]*(?:\.[0-9]+)?)", "i");
  const fallback = text.match(re);
  if (!fallback) return null;
  const n = Number(fallback[1].replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
};

const percentAfterLabel = (text, label) => {
  const re = new RegExp("\\b" + escapeRegex(label) + "\\b\\s*[:\\-]?\\s*([0-9]+(?:\.[0-9]+)?)\\s*%", "i");
  const m = text.match(re);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
};

const fetchText = async url => {
  const headers = {
    "User-Agent": "Mozilla/5.0 (compatible; GWSM-HLL-Stats/2.0; +https://skrane1.github.io/)",
    "Accept": "text/html,application/xhtml+xml"
  };

  try {
    const response = await fetch(url, { headers, redirect: "follow" });
    if (response.ok) return htmlToText(await response.text());
    if (![403, 429, 451, 500, 502, 503, 504].includes(response.status)) {
      throw new Error("HTTP " + response.status);
    }
  } catch (error) {
    if (error?.message?.startsWith("HTTP ") && !/HTTP (403|429|451|500|502|503|504)$/.test(error.message)) {
      throw error;
    }
  }

  const proxyUrl = "https://r.jina.ai/http://" + url.replace(/^https?:\/\//, "");
  const proxyResponse = await fetch(proxyUrl, {
    headers: { "User-Agent": "GWSM-HLL-Stats/2.0" },
    redirect: "follow"
  });
  if (!proxyResponse.ok) throw new Error("HTTP " + proxyResponse.status);
  return htmlToText(await proxyResponse.text());
};

const looseNumberAfterLabel = (text, label) => {
  const re = new RegExp(escapeRegex(label) + "[\\s\\S]{0,80}?([0-9][0-9,]*(?:\.[0-9]+)?)", "i");
  const m = text.match(re);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
};

const loosePercentAfterLabel = (text, label) => {
  const re = new RegExp(escapeRegex(label) + "[\\s\\S]{0,80}?([0-9]+(?:\.[0-9]+)?)\\s*%", "i");
  const m = text.match(re);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
};

const fetchBrowserText = async (url, steamId, labels = []) => {
  const { spawn } = await import("node:child_process");

  const candidates = [
    process.env.CHROMEDRIVER || "chromedriver",
    "/usr/bin/chromedriver",
    "/usr/local/bin/chromedriver"
  ];

  let driver = null;
  for (const executable of candidates) {
    try {
      driver = spawn(executable, ["--port=9515"], { stdio: ["ignore", "pipe", "pipe"] });
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 5000);
        driver.once("error", error => { clearTimeout(timer); reject(error); });
        driver.once("spawn", () => { clearTimeout(timer); resolve(); });
      });
      if (driver.exitCode === null) break;
      driver = null;
    } catch {
      driver = null;
    }
  }

  if (!driver) throw new Error("Kein ChromeDriver verfügbar");

  const request = async (path, options = {}) => {
    const response = await fetch("http://127.0.0.1:9515" + path, {
      ...options,
      headers: { "Content-Type": "application/json", ...(options.headers || {}) }
    });
    const body = await response.text();
    if (!response.ok) throw new Error("ChromeDriver HTTP " + response.status + ": " + body.slice(0, 300));
    const json = JSON.parse(body);
    if (json.value?.error) throw new Error("ChromeDriver " + json.value.error + ": " + (json.value.message || ""));
    return json.value;
  };

  let sessionId = null;
  try {
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        const statusResponse = await fetch("http://127.0.0.1:9515/status");
        if (statusResponse.ok) break;
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 250));
      if (attempt === 19) throw new Error("ChromeDriver startet nicht auf Port 9515");
    }

    const session = await request("/session", {
      method: "POST",
      body: JSON.stringify({
        capabilities: {
          alwaysMatch: {
            browserName: "chrome",
            pageLoadStrategy: "none",
            "goog:chromeOptions": {
              args: ["--headless=new","--no-sandbox","--disable-dev-shm-usage","--disable-gpu","--window-size=1440,2400"]
            }
          }
        }
      })
    });

    sessionId = session.sessionId;
    await request("/session/" + sessionId + "/url", {
      method: "POST",
      body: JSON.stringify({ url })
    });

    await new Promise(resolve => setTimeout(resolve, labels.includes("__HTML__") ? 1800 : 1200));

    if (!labels.includes("__HTML__")) {
    await request("/session/" + sessionId + "/execute/sync", {
      method: "POST",
      body: JSON.stringify({
        script: `
          const input = document.querySelector('input');
          const submit = [...document.querySelectorAll('button, input[type="submit"]')]
            .find(el => String(el.innerText || el.value || '').trim().toLowerCase() === 'submit');
          if (!input || !submit) return false;
          input.value = ${JSON.stringify(steamId)};
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          submit.click();
          return true;
        `,
        args: []
      })
    });

    await new Promise(resolve => setTimeout(resolve, labels.includes("__HTML__") ? 1800 : 5000));
    }

    const extracted = await request("/session/" + sessionId + "/execute/async", {
      method: "POST",
      body: JSON.stringify({
        script: `
          const labels = arguments[0] || [];
          const clean = value => String(value ?? '').replace(/\\u00a0/g, ' ').replace(/\\s+/g, ' ').trim();
          const visible = el => {
            if (!el) return false;
            const style = getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden') return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const numberText = value => {
            const s = clean(value).replace(/,/g, '');
            return /^\\d+(?:\.\\d+)?$/.test(s) ? Number(s) : null;
          };

          const capture = () => {
            if (labels.includes("__HTML__")) return { html: document.documentElement ? document.documentElement.outerHTML : '' };
            const out = {};
            for (const label of labels) {
              const wanted = clean(label);
              const matches = [...document.querySelectorAll('*')].filter(el =>
                el.children.length === 0 && visible(el) && clean(el.textContent) === wanted
              );
              const candidates = [];

              for (const match of matches) {
                let node = match;
                for (let depth = 0; depth < 8 && node; depth++, node = node.parentElement) {
                  if (!visible(node)) continue;
                  const leaves = [...node.querySelectorAll('*')].filter(el => el.children.length === 0 && visible(el));
                  const idx = leaves.indexOf(match);
                  if (idx < 0) continue;
                  const nums = leaves.slice(idx + 1)
                    .map(el => numberText(el.textContent))
                    .filter(v => v !== null);
                  if (nums.length) {
                    candidates.push(nums);
                    break;
                  }
                }
              }
              out[label] = candidates;
            }
            return { text: document.body ? document.body.innerText : '', dom: out };
          };

          const snapshots = [capture()];
          const tabNames = labels.includes("__HTML__") ? [] : ['Games','Career','Kills','Other'];

          for (const tabName of tabNames) {
            const tab = [...document.querySelectorAll('button,a,[role="tab"]')]
              .find(el => clean(el.textContent) === tabName && visible(el));
            if (!tab) continue;
            tab.click();
            await new Promise(resolve => setTimeout(resolve, 800));
            snapshots.push(capture());
          }

          arguments[arguments.length - 1](snapshots);
        `,
        args: [labels]
      })
    });

    return Array.isArray(extracted) ? extracted : [];
  } finally {
    if (sessionId) {
      try { await request("/session/" + sessionId, { method: "DELETE" }); } catch {}
    }
    try { driver.kill("SIGTERM"); } catch {}
  }
};
const fetchHllRatings = async steamId => {
  const text = await fetchText("https://hellor.pro/player/" + steamId);

  // GitHub Actions currently receives Cloudflare's challenge page instead
  // of the actual player profile. Never store that response as a valid
  // ratings snapshot.
  if (/Just a moment\.\.\.|challenge|CAPTCHA|requires CAPTCHA|Warning: This page maybe requiring CAPTCHA/i.test(text)) {
    throw new Error("Zugriffsschutz");
  }

  if (/Player Not Found|Unable to load player data/i.test(text)) {
    throw new Error("Spieler nicht gefunden");
  }

  const overall = looseNumberAfterLabel(text, "Overall");
  const team = looseNumberAfterLabel(text, "Team");
  const impact = looseNumberAfterLabel(text, "Impact");
  const winRate = loosePercentAfterLabel(text, "Win Rate");
  const kdr = looseNumberAfterLabel(text, "K/D");
  const kpm = looseNumberAfterLabel(text, "Kills/Min");
  const scorePerMin = looseNumberAfterLabel(text, "Score/Min");
  const comp = looseNumberAfterLabel(text, "Comp Rating");
  const playtime = text.match(/Playtime\s+([0-9]+h(?:\s+[0-9]+m)?)/i)?.[1] || null;
  const kdTotals = text.match(/K\/D\s+[0-9.]+\s+([0-9,]+)\s*K\s*[·|]\s*([0-9,]+)\s*D/i);

  return {
    provider: "hll-ratings",
    url: "https://hellor.pro/player/" + steamId,
    fetchedAt: now,
    overall, team, impact, comp, winRate, kdr, kpm, scorePerMin, playtime,
    kills: kdTotals ? Number(kdTotals[1].replace(/,/g, "")) : null,
    deaths: kdTotals ? Number(kdTotals[2].replace(/,/g, "")) : null
  };
};

const fetchHllStatsDev = async steamId => {
  const url = "https://www.hllstats.dev/?steam64id=" + steamId;
  let text = await fetchText(url);

  // HLLStats.dev renders the empty/default form with the same "Totals"
  // section as a real profile. Do not mistake that placeholder page for
  // player data.
  // This sentence is part of the normal HLLStats.dev page and is also
  // displayed for valid public profiles. It is therefore NOT a privacy/error
  // signal. We determine availability from the actual tracked values below.
  // The input placeholder is present in the HTML even when a real SteamID
  // has been submitted, so it cannot be used to decide whether a player
  // exists. We determine that from the actual tracked values below.

  const labels = [
    "Kills", "Vehicle Destroyed", "Tanks Destroyed", "Jeeps Destroyed",
    "German", "USA", "Russia", "Estimated British",
    "Headshots", "Artillery", "Knife", "Spade", "Half-track MG",
    "Flamethrower", "Jeep Impact",
    "Career XP", "Commander", "Officer", "Tank Commander", "Spotter",
    "Rifleman", "Assault", "Autorifleman", "Medic", "Support",
    "Machine Gunner", "Anti Tank", "Engineer", "Sniper", "Crewman",
    "Estimated Total Games", "Wins", "Estimated Loss", "Estimated WL Ratio",
    "Estimated W/L Ratio", "Amount Of Maps Played",
    "SMDM", "Foy", "Hurtgen", "SME", "Utah", "Omaha", "PHL", "Hill 400",
    "Carentan", "Kursk", "Stalingrad", "Remagen", "Kharkov", "Driel",
    "El Alamein", "Night Maps", "Warfare", "Offensive",
    "Belgian Gate", "Barbed Wire", "Barricades", "Bunkers", "Repair Stations",
    "Fuel Nodes", "Manpower Nodes", "Munitions Nodes",
    "Received", "Given", "Total Dropped", "Total Used", "Truck Drops",
    "Jeep Drops", "Flare Gun Scans", "Half-track Spawns", "Molotovs Thrown",
    "Captured Sectors"
  ];

  const values = {};
  for (const label of labels) {
    const value = numberAfterLabel(text, label);
    if (value !== null) values[label] = value;
  }

  // HLLStats.dev renders the same HTML form for every request, including the
  // "Enter your steamID64" placeholder. The only reliable distinction is
  // whether actual tracked values are non-zero.
  if (values["Estimated W/L Ratio"] !== undefined && values["Estimated WL Ratio"] === undefined) {
    values["Estimated WL Ratio"] = values["Estimated W/L Ratio"];
  }

  const tracked = [
    "Kills", "Vehicle Destroyed", "Tanks Destroyed", "Jeeps Destroyed",
    "Headshots", "Artillery", "Knife", "Spade", "Half-track MG",
    "Flamethrower", "Jeep Impact", "Estimated Total Games", "Wins",
    "Estimated Loss", "Amount Of Maps Played", "Total Dropped", "Total Used",
    "Truck Drops", "Jeep Drops", "Molotovs Thrown", "Captured Sectors"
  ];
  let hasRealData = tracked.some(label => Number(values[label]) > 0);

  // The server-rendered HTML is only the empty template. If no real values
  // are present, use the Chrome/ChromeDriver-rendered page so its client-side
  // Steam lookup can complete exactly like it does in a normal browser.
  if (!hasRealData) {
    try {
      const snapshots = await fetchBrowserText(url, steamId, labels);
      const renderedValues = {};

      // HLLStats.dev is a tabbed application. Read every tab and merge the
      // values, rather than only scraping the default Games view.
      for (const snapshot of snapshots) {
        const dom = snapshot?.dom || {};
        for (const label of labels) {
          const groups = Array.isArray(dom[label]) ? dom[label] : [];
          if (!groups.length) continue;

          // A statistic card has the label followed by its value. Use the
          // first numeric value in that card, including an actual 0.
          const candidate = groups[0]?.[0];
          if (Number.isFinite(Number(candidate))) {
            if (renderedValues[label] === undefined) {
              renderedValues[label] = Number(candidate);
            }
          }
        }

        // Text fallback for labels whose DOM card structure is unusual.
        const renderedText = String(snapshot?.text || "");
        for (const label of labels) {
          if (renderedValues[label] !== undefined) continue;
          const value = numberAfterLabel(renderedText, label);
          if (value !== null) renderedValues[label] = value;
        }
      }

      if (renderedValues["Estimated W/L Ratio"] !== undefined && renderedValues["Estimated WL Ratio"] === undefined) {
        renderedValues["Estimated WL Ratio"] = renderedValues["Estimated W/L Ratio"];
      }

      text = snapshots.map(s => s?.text || "").join("\\n");
      for (const [label, value] of Object.entries(renderedValues)) {
        values[label] = value;
      }
      hasRealData = tracked.some(label => Number(values[label]) > 0);
    } catch (error) {
      throw new Error("HLLStats.dev Browser-Abfrage fehlgeschlagen: " + (error instanceof Error ? error.message : String(error)));
    }
  }

  if (!hasRealData) {
    throw new Error("Keine erfassten HLLStats.dev-Spielerdaten");
  }

  const maps = Object.fromEntries([
    "SMDM","Foy","Hurtgen","SME","Utah","Omaha","PHL","Hill 400",
    "Carentan","Kursk","Stalingrad","Remagen","Kharkov","Driel","El Alamein","Night Maps"
  ].map(key => [key, values[key] ?? 0]));

  const factions = Object.fromEntries(
    ["German","USA","Russia","Estimated British"].map(key => [key, values[key] ?? 0])
  );

  const roles = Object.fromEntries(
    ["Rifleman","Assault","Autorifleman","Medic","Support","Machine Gunner","Anti Tank","Engineer","Sniper","Crewman"]
      .map(key => [key, values[key] ?? 0])
  );

  const gameModes = Object.fromEntries(
    ["Warfare","Offensive"].map(key => [key, values[key] ?? 0])
  );

  const built = Object.fromEntries(
    ["Belgian Gate","Barbed Wire","Barricades","Bunkers","Repair Stations","Fuel Nodes","Manpower Nodes","Munitions Nodes"]
      .map(key => [key, values[key] ?? 0])
  );

  const hllstats = {
    ...values,
    maps,
    factions,
    roles,
    gameModes,
    built,
    commends: {
      received: values.Received ?? 0,
      given: values.Given ?? 0
    },
    supplies: {
      totalDropped: numberAfterLabel(text, "Total Dropped", 0) ?? 0,
      totalUsed: numberAfterLabel(text, "Total Used", 0) ?? 0,
      truckDrops: values["Truck Drops"] ?? 0
    },
    ammo: {
      totalDropped: numberAfterLabel(text, "Total Dropped", 1) ?? 0
    }
  };

  return {
    provider: "hllstats.dev",
    url: "https://www.hllstats.dev/?steam64id=" + steamId,
    fetchedAt: now,
    stats: hllstats
  };
};


const fetchBrowserHtml = async url => {
  const { spawn } = await import("node:child_process");
  const candidates = [process.env.CHROMEDRIVER || "chromedriver", "/usr/bin/chromedriver", "/usr/local/bin/chromedriver"];
  let driver = null;
  for (const executable of candidates) {
    try {
      driver = spawn(executable, ["--port=9516"], { stdio: ["ignore", "pipe", "pipe"] });
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 5000);
        driver.once("error", error => { clearTimeout(timer); reject(error); });
        driver.once("spawn", () => { clearTimeout(timer); resolve(); });
      });
      if (driver.exitCode === null) break;
      driver = null;
    } catch { driver = null; }
  }
  if (!driver) throw new Error("Kein ChromeDriver für HLLRecords verfügbar");
  const request = async (path, options = {}) => {
    const response = await fetch("http://127.0.0.1:9516" + path, {
      ...options, headers: { "Content-Type": "application/json", ...(options.headers || {}) }
    });
    const body = await response.text();
    if (!response.ok) throw new Error("ChromeDriver HTTP " + response.status + ": " + body.slice(0, 250));
    const json = JSON.parse(body);
    if (json.value?.error) throw new Error("ChromeDriver " + json.value.error + ": " + (json.value.message || ""));
    return json.value;
  };
  let sessionId = null;
  try {
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        const status = await fetch("http://127.0.0.1:9516/status");
        if (status.ok) break;
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 250));
      if (attempt === 19) throw new Error("ChromeDriver startet nicht");
    }
    const session = await request("/session", { method:"POST", body:JSON.stringify({
      capabilities:{alwaysMatch:{browserName:"chrome",pageLoadStrategy:"eager","goog:chromeOptions":{args:[
        "--headless=new","--no-sandbox","--disable-dev-shm-usage","--disable-gpu","--window-size=1440,2400"
      ]}}}
    })});
    sessionId = session.sessionId;
    await request("/session/"+sessionId+"/timeouts",{method:"POST",body:JSON.stringify({pageLoad:20000,script:10000,implicit:0})});
    await request("/session/"+sessionId+"/url",{method:"POST",body:JSON.stringify({url})});
    await new Promise(resolve=>setTimeout(resolve,2000));
    const result = await request("/session/"+sessionId+"/execute/sync",{method:"POST",body:JSON.stringify({
      script:"return document.documentElement ? document.documentElement.outerHTML : '';",
      args:[]
    })});
    const html = typeof result === "string" ? result : "";
    if (!html || /Just a moment\.\.\.|enable javascript and cookies|access denied/i.test(html)) {
      throw new Error("HLLRecords Browser liefert keine Profilseite (Challenge/Access denied)");
    }
    return html;
  } finally {
    if (sessionId) { try { await request("/session/"+sessionId,{method:"DELETE"}); } catch {} }
    try { driver.kill("SIGTERM"); } catch {}
  }
};
const htmlText = html => decodeHtml(String(html || "")
  .replace(/<script[\s\S]*?<\/script>/gi, " ")
  .replace(/<style[\s\S]*?<\/style>/gi, " ")
  .replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
const cellText = (row, column) => {
  const re = new RegExp("<(?:td|th)\\b(?=[^>]*data-column=[\"']" + column + "[\"'])[^>]*>([\\s\\S]*?)<\\/(?:td|th)>", "i");
  const m = String(row || "").match(re);
  return m ? htmlToText(m[1]) : "";
};
const parseCompMatches = html => {
  const rows = [...String(html || "").matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi)].map(m => m[0]);
  return rows.filter(row => /data-column=["']date["']/i.test(row) && /\/matches\//i.test(row)).map(row => {
    const dateCell = row.match(/data-column=["']date["'][^>]*>[\s\S]*?<time[^>]*datetime=["']([^"']+)/i);
    const title = row.match(/class=["'][^"']*yzGTrq_matchTitle[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
    const ariaMap = row.match(/aria-label=["']([^"']+?)\s*(?:·| - )\s*[\d:]/i);
    const href = row.match(/href=["'](?:https:\/\/hllrecords\.com)?\/matches\/([^"'?#]+)/i);
    const killsText = cellText(row, "kills").match(/[0-9,]+(?:\.[0-9]+)?(?=\s*$)/)?.[0]?.replace(/,/g, "") || "";
    const deathsText = cellText(row, "deaths").match(/[0-9,]+(?:\.[0-9]+)?(?=\s*$)/)?.[0]?.replace(/,/g, "") || "";
    const kdText = cellText(row, "kd").match(/[0-9,]+(?:\.[0-9]+)?(?=\s*$)/)?.[0]?.replace(/,/g, "") || "";
    const kills = /^\d+$/.test(killsText) ? Number(killsText) : null;
    const deaths = /^\d+$/.test(deathsText) ? Number(deathsText) : null;
    const kd = /^\d+(?:\.\d+)?$/.test(kdText) ? Number(kdText) : (kills != null && deaths != null && deaths > 0 ? Number((kills / deaths).toFixed(2)) : null);
    const mapText = htmlToText(title?.[1] || ariaMap?.[1] || "").replace(/\s*[·|].*$/, "").trim();
    return {
      id: href?.[1] || null,
      startAt: dateCell?.[1] || null,
      map: mapText || "—",
      result: cellText(row, "result") || "—",
      kills, deaths, kd, comp: true, source: "hllrecords"
    };
  }).filter(match => match.startAt || match.id);
};
const fetchHllRecords = async steamId => {
  const url = "https://hllrecords.com/profiles/" + steamId;
  const compUrl = url + "?comp=only";
  const [normalText, compText, archiveSnapshots] = await Promise.all([
    fetchText(url), fetchText(compUrl), fetchBrowserText(compUrl, steamId, ["__HTML__"])
  ]);
  const matchesHtml = archiveSnapshots[0]?.html || "";
  if (process.env.DEBUG_COMP === "1" && steamId === "76561198140989441") {
    const rowCount = matchesHtml.split("<tr").length - 1;
    const linkCount = matchesHtml.split("/matches/").length - 1;
    const bodyText = htmlToText(matchesHtml);
    const matchUrls = compText.split("](").map(part => part.split(")")[0]).filter(value => value.includes("hllrecords.com/matches/") || value.startsWith("/matches/")).map(value => value.startsWith("/") ? "https://hllrecords.com" + value : value);
    const firstMatchText = matchUrls[0] ? await fetchText(matchUrls[0]) : "";
    console.log("[COMP DEBUG]", JSON.stringify({ steamId, matchUrls: matchUrls.slice(0, 10), firstMatchText: firstMatchText.slice(0, 9000), compTextLength: compText.length, archiveText: compText.slice(Math.max(0, compText.toLowerCase().indexOf("match archive") - 500), compText.toLowerCase().indexOf("match archive") + 7000), htmlLength: matchesHtml.length, rowCount, linkCount, compRows: parseCompMatches(matchesHtml).length, bodyText: bodyText.slice(0, 5000), htmlStart: matchesHtml.slice(0, 2500) }));
  }
  if (/player not found|profile not found|page not found|404 not found/i.test(normalText)) throw new Error("Spielerprofil nicht gefunden");

  const matches = normalText.match(/Matches played[\s\S]{0,60}?([0-9,]+)\+?/i);
  const hours = normalText.match(/Hours played[\s\S]{0,60}?([0-9,]+)\+?/i);
  const killsCard = normalText.match(/Enemy kills[\s\S]{0,50}?([0-9.]+)\s*KPM[\s\S]{0,30}?([0-9,]+)/i);
  const deathsCard = normalText.match(/Deaths[\s\S]{0,50}?([0-9.]+)\s*DPM[\s\S]{0,30}?([0-9,]+)/i);
  const kills = killsCard ? Number(killsCard[2].replace(/,/g, "")) : null;
  const deaths = deathsCard ? Number(deathsCard[2].replace(/,/g, "")) : null;
  const kpm = killsCard ? Number(killsCard[1]) : null;
  const dpm = deathsCard ? Number(deathsCard[1]) : null;
  const kdrMatch = normalText.match(/Overall K\/D\s+([0-9.]+)/i);
  const kdr = kdrMatch ? Number(kdrMatch[1]) : null;
  const teamKillsMatch = normalText.match(/Team kills\s+([0-9,]+)/i);
  const teamKills = teamKillsMatch ? Number(teamKillsMatch[1].replace(/,/g, "")) : null;
  const winRate = loosePercentAfterLabel(normalText, "Win rate");
  const totalMatches = matches ? Number(matches[1].replace(/,/g, "")) : null;
  const playtimeHours = hours ? Number(hours[1].replace(/,/g, "")) : null;

  const compNumber = label => looseNumberAfterLabel(compText, label);
  const compPercent = label => loosePercentAfterLabel(compText, label);
  const compRows = parseCompMatches(matchesHtml);
  const archiveCount = compText.match(/Match archive[\s\S]{0,100}?([0-9,]+)\s*[–-]\s*[0-9,]+\s+of\s+([0-9,]+)/i);
  // HLLRecords renders the lifetime combat cards as:
  // "Enemy kills · 0.59 KPM 3,017 Deaths · 0.53 DPM 2,751 Overall K/D 1.10".
  // Capture counts after KPM/DPM; the first number is the rate, not the count.
  const compKillsCard = compText.match(/Enemy kills[\s·•]*([0-9.]+)\s*KPM\s*([0-9,]+)/i);
  const compDeathsCard = compText.match(/Deaths[\s·•]*([0-9.]+)\s*DPM\s*([0-9,]+)/i);
  const compKdMatch = compText.match(/Overall K\/D\s*([0-9.]+)/i);
  const compStats = {
    matches: archiveCount ? Number(archiveCount[2].replace(/,/g, "")) : compRows.length,
    wins: null, losses: null, winrate: compPercent("Win rate"),
    kills: compKillsCard ? Number(compKillsCard[2].replace(/,/g, "")) : null,
    deaths: compDeathsCard ? Number(compDeathsCard[2].replace(/,/g, "")) : null,
    kd: compKdMatch ? Number(compKdMatch[1]) : null,
    kpm: compKillsCard ? Number(compKillsCard[1]) : null,
    dpm: compDeathsCard ? Number(compDeathsCard[1]) : null,
    elo: compNumber("Warfare Win ELO"), infantryKillElo: compNumber("Infantry Kill ELO"),
    duelStrength: compNumber("Duel Strength"), scorePerMin: compNumber("Combat Score/min")
  };
  if (compStats.winrate != null) {
    compStats.wins = Math.round(compStats.matches * compStats.winrate / 100);
    compStats.losses = compStats.matches - compStats.wins;
  }
  if (kills === null && deaths === null && totalMatches === null) throw new Error("HLLRecords-Profil ohne verwertbare Statistiken");
  // Match archive parsing is best-effort; do not discard valid lifetime
  // Comp metrics when HLLRecords returns a text-rendered archive.

  return {
    provider: "hllrecords", url, fetchedAt: now, totalMatches, winRate,
    kills, deaths, kdr, kpm, dpm, teamKills, level: null, hours: playtimeHours,
    compStats, compMatches: compRows
  };
};

const SOURCE_REFRESH_MS = {
  "hllstats.dev": 0,
  hllrecords: 0
};

const refreshExternal = async (player, previousExternal) => {
  const steamId = String(player.steamId || "").trim();
  if (!steamIdValid(steamId)) return { external: previousExternal || {}, ok: false, skipped: true, success: 0 };

  const external = { ...(previousExternal || {}) };
  delete external["hll-ratings"];
  delete external.frostbite;
  let success = 0;
  let attempted = 0;

  // Until HLLStats.dev is reachable again, HLLRecords is the sole
  // external profile provider. Do not query or merge stale Dev snapshots.
  delete external["hllstats.dev"];
  for (const [key, loader] of [
    ["hllrecords", fetchHllRecords]
  ]) {
    const previous = external[key] || {};
    const lastAttempt = previous.fetchedAt || previous.failedAt;
    const age = lastAttempt ? Date.now() - new Date(lastAttempt).getTime() : Infinity;
    const interval = SOURCE_REFRESH_MS[key] ?? 0;

    // Missing/failed HLLStats.dev and Frostbite sources are retried on the
    // next workflow run. Successful data is still protected from excessive
    // requests by the normal 30-minute refresh interval.
    if (age < interval) {
      if (previous.fetchedAt) success++;
      continue;
    }

    attempted++;
    try {
      external[key] = await loader(steamId);
      success++;
    } catch (error) {
      // Keep the last successful snapshot when a provider is temporarily
      // unavailable. Otherwise one failed request would erase valid player
      // history from the website on every scheduled sync.
      const message = error instanceof Error ? error.message : String(error);
      if (previous.fetchedAt) {
        external[key] = {
          ...previous,
          lastError: message,
          lastFailedAt: now
        };
      } else {
        external[key] = {
          provider: key,
          error: message,
          failedAt: now
        };
      }
    }
  }

  external._lastRefresh = now;
  return {
    external,
    ok: success > 0,
    skipped: attempted === 0,
    success,
    attempted
  };
};

registry.version = 1;
registry.players ||= {};

/* Merge Discord stats into the central registry. */
for (const [discordId, raw] of Object.entries(stats)) {
  const existing = registry.players[discordId] || {};
  const next = {
    id: discordId,
    username: existing.username || raw.username || discordId,
    steamId: existing.steamId || "",
    epicId: existing.epicId || "",
    discordId: existing.discordId || discordId,
    aliases: Array.isArray(existing.aliases) ? existing.aliases : [],
    createdAt: existing.createdAt || now,
    updatedAt: existing.updatedAt || now
  };

  const comparableExisting = { ...existing };
  delete comparableExisting.updatedAt;
  const comparableNext = { ...next };
  delete comparableNext.updatedAt;

  if (!sameJson(comparableExisting, comparableNext)) next.updatedAt = now;
  else if (existing.updatedAt) next.updatedAt = existing.updatedAt;

  registry.players[discordId] = next;
}

/* Build unified stats and refresh public Steam sources. */
const nextPlayers = {};
const externalResults = [];

for (const [discordId, managed] of Object.entries(registry.players || {})) {
  const raw = stats[discordId] || {};
  const values = {};

  for (const [key, value] of Object.entries(raw || {})) {
    if (["username", "discordId", "steamId", "epicId"].includes(key)) continue;
    if (typeof value === "number" && Number.isFinite(value)) values[key] = value;
  }

  const id = managed.steamId || managed.epicId || discordId;
  const previous = unified.players?.[id] || {};
  const externalResult = await refreshExternal(managed, previous.external || {});
  externalResults.push({ player: managed, ...externalResult });

  const ext = externalResult.external || {};
  const records = ext.hllrecords?.fetchedAt ? ext.hllrecords : null;

  // Generic stats are merged without overwriting the existing Discord
  // challenge values. Public sources fill the missing global HLL metrics.
  const generic = {
    kills: records?.kills,
    deaths: records?.deaths,
    kd: records?.kdr,
    kpm: records?.kpm,
    dpm: records?.dpm,
    wins: records?.winRate != null && records?.totalMatches != null
      ? Math.round(records.totalMatches * records.winRate / 100) : null,
    losses: records?.winRate != null && records?.totalMatches != null
      ? records.totalMatches - Math.round(records.totalMatches * records.winRate / 100) : null,
    matches: records?.totalMatches,
    playtimeHours: records?.hours,
    winrate: records?.winRate,
    teamKills: records?.teamKills,
    headshots: null,
    vehicleDestroyed: null,
    tanksDestroyed: null,
    jeepsDestroyed: null,
    capturedSectors: null,
    longestKillstreak: null,
    ratings: null,
    hllstats: null,
    sources: { hllrecords: Boolean(records), "hllstats.dev": false }
  };

  // Explicit nulls clear stale values that were previously imported from
  // HLLStats.dev; challenge/category counters remain untouched.
  for (const [key, value] of Object.entries(generic)) {
    values[key] = value ?? null;
  }

  nextPlayers[id] = {
    id,
    username: managed.username || raw.username || discordId,
    steamId: managed.steamId || "",
    epicId: managed.epicId || "",
    discordId,
    stats: values,
    compStats: records?.compStats || previous.compStats || null,
    matches: records?.compMatches || previous.matches || [],
    external: externalResult.external,
    coverage: managed.steamId
      ? "Discord + Steam + externe Stats"
      : managed.epicId
        ? "Discord + EpicID"
        : "Discord",
    updatedAt: previous.updatedAt || now
  };

  const oldComparable = { ...previous };
  delete oldComparable.updatedAt;
  const newComparable = { ...nextPlayers[id] };
  delete newComparable.updatedAt;

  if (!sameJson(oldComparable, newComparable)) nextPlayers[id].updatedAt = now;
}

const oldComparablePlayers = Object.fromEntries(
  Object.entries(unified.players || {}).map(([id, p]) => {
    const copy = { ...p };
    delete copy.updatedAt;
    return [id, copy];
  })
);
const newComparablePlayers = Object.fromEntries(
  Object.entries(nextPlayers).map(([id, p]) => {
    const copy = { ...p };
    delete copy.updatedAt;
    return [id, copy];
  })
);
const playersChanged = !sameJson(oldComparablePlayers, newComparablePlayers);

if (playersChanged || !unified.updatedAt) unified.updatedAt = now;
unified.players = nextPlayers;

/* Source status for the Dev dashboard. */
const steamPlayers = Object.values(registry.players).filter(p => steamIdValid(p.steamId));
console.log("SteamID64-Spieler:", steamPlayers.map(p => `${p.username}=${p.steamId}`).join(", ") || "keine");
const successfulRatings = externalResults.filter(x => x.external?.["hll-ratings"]?.fetchedAt).length;
const successfulHllRecords = externalResults.filter(x => x.external?.hllrecords?.fetchedAt).length;
const previousMetaSources = meta.sources || {};
const currentDiscordMatches = Object.keys(stats).length;
const source = (key, fallback) => previousMetaSources[key] || fallback;

const storedRatings = Object.values(unified.players || {}).filter(
  player => player?.external?.["hll-ratings"]?.fetchedAt
);
const storedHllRecords = Object.values(unified.players || {}).filter(
  player => player?.external?.hllrecords?.fetchedAt
);

const sourceStats = key => {
  const list = Object.values(unified.players || {}).filter(
    player => player?.external?.[key]?.fetchedAt
  );
  const timestamps = list
    .map(player => player.external[key].fetchedAt)
    .map(value => new Date(value).getTime())
    .filter(Number.isFinite);
  return {
    matches: list.length,
    updatedAt: timestamps.length ? new Date(Math.max(...timestamps)).toISOString() : null
  };
};

const recordsSource = sourceStats("hllrecords");

const providerError = key => {
  const errors = Object.values(unified.players || {})
    .map(player => player?.external?.[key]?.error)
    .filter(Boolean);
  return errors[0] || null;
};

const externalSources = {
  "hllstats.dev": { status: "vorübergehend deaktiviert", updatedAt: null, matches: 0 },
  "hll-ratings": { status: "entfernt", updatedAt: null, matches: 0 },
  "hllrecords": {
    status: recordsSource.matches ? "ok" : (steamPlayers.length ? "Wird gesucht" : "SteamID erforderlich"),
    updatedAt: recordsSource.updatedAt,
    matches: recordsSource.matches
  },
  "crcon": {
    status: recordsSource.matches ? "über HLL Records" : "HLL Records noch nicht verfügbar",
    updatedAt: recordsSource.updatedAt,
    matches: recordsSource.matches
  },
  "frostbite": { status: "entfernt", updatedAt: null, matches: 0 }
};

const previousDiscord = previousMetaSources.discord || {};
const discordChanged =
  previousDiscord.status !== "ok" ||
  Number(previousDiscord.matches || 0) !== currentDiscordMatches;

const stableSources = {
  ...previousMetaSources,
  discord: {
    status: "ok",
    updatedAt: discordChanged ? now : (previousDiscord.updatedAt || now),
    matches: currentDiscordMatches
  },
  ...externalSources
};

const sourcesChanged = !sameJson(previousMetaSources, stableSources);

const nextMeta = {
  ...meta,
  sources: stableSources,
  matches: Number(meta.matches || 0),
  duplicates: Number(meta.duplicates || 0)
};

if (playersChanged || sourcesChanged || !Array.isArray(meta.logs) || meta.logs.length === 0) {
  const runLog = {
    time: now,
    level: "info",
    message:
      "Automatischer GWSM-Sync: " +
      Object.keys(nextPlayers).length +
      " Spieler, " +
      steamPlayers.length +
      " mit SteamID64, " +
      successfulHllRecords +
      " HLLRecords-Abfragen erfolgreich."
  };
  nextMeta.logs = [runLog, ...(Array.isArray(meta.logs) ? meta.logs : [])].slice(0, 50);
}

await fs.writeFile("players.json", JSON.stringify(registry, null, 2) + "\n");
await fs.writeFile("unified-stats.json", JSON.stringify(unified, null, 2) + "\n");
await fs.writeFile("sync-meta.json", JSON.stringify(nextMeta, null, 2) + "\n");

console.log(
  "Synced " + Object.keys(nextPlayers).length +
  " players; " + steamPlayers.length +
  " Steam players; " + successfulHllRecords + " HLLRecords."
);
