// Sorare NBA Arcade: tonight's best lineup for your current step.
//
// Reads from Sorare (signed in as you): your current board step + lives, and your NBA cards
// with today's edition bonus and Arcade stars. Reads from GitHub: tonight.json, the model's
// score range for every player playing tonight (refreshed every 30 min before tip-off).
// Then picks the 5 cards (<= 16 stars) with the best chance of reaching your step's target,
// and shows that chance, corrected with the calibration fitted on past nights.
//
// Uses the same Keychain entries as your NBA2 script: sorare_email, sorare_password,
// sorare_api_key (and caches the session token in sorare_jwt).

// ---------- Settings ----------
const API_URL = "https://api.sorare.com/graphql";
const AUD = "luka_magic";
const TONIGHT_URL = "https://raw.githubusercontent.com/goncalofgfreitas/sorare-arcade/data/tonight.json";

const TEAM_SIZE = 5;
const MAX_HALF_STARS = 32;     // 16 stars
const N_SIMS = 8000;           // simulated nights per lineup (more = steadier, slower)
const USABLE = ["None", "Available", "Probable"];  // NBA report statuses that count as playing
const MANUAL_OUT = [];         // names to leave out by hand, e.g. ["Jayson Tatum"]
const FORCE_STEP = null;       // e.g. 5 to look at step 5 whatever your board says
const STALE_AFTER_MIN = 90;    // warn if tonight.json is older than this
const INJURY_URL = "https://raw.githubusercontent.com/goncalofgfreitas/nba-injuries/main/injuries.json";
const LINEUPS_URL = "https://stats.nba.com/js/data/leaders/00_daily_lineups_";  // + YYYYMMDD.json
const EXPECTED_TRUST = 0.9;    // how often an "Expected" (not yet confirmed) starter really starts

// ---------- Auth (same as NBA2) ----------
async function getBcrypt() {
  if (globalThis.dcodeIO && globalThis.dcodeIO.bcrypt) return globalThis.dcodeIO.bcrypt;
  const src = await new Request("https://cdnjs.cloudflare.com/ajax/libs/bcryptjs/2.4.3/bcrypt.min.js").loadString();
  if (typeof setTimeout === "undefined") {
    globalThis.setTimeout = (fn, ms) => { const t = new Timer(); t.timeInterval = ms || 0; t.schedule(fn); return t; };
  }
  (0, eval)(src);
  return globalThis.dcodeIO.bcrypt;
}

async function getToken() {
  if (Keychain.contains("sorare_jwt")) {
    const cached = JSON.parse(Keychain.get("sorare_jwt"));
    if (new Date(cached.expiredAt).getTime() - Date.now() > 3600 * 1000) return cached.token;
  }
  const email = Keychain.get("sorare_email");
  const password = Keychain.get("sorare_password");
  const apiKey = Keychain.get("sorare_api_key");
  const saltData = await new Request(`https://api.sorare.com/api/v1/users/${email}`).loadJSON();
  const bcrypt = await getBcrypt();
  const hashed = bcrypt.hashSync(password, saltData.salt);
  const req = new Request(API_URL);
  req.method = "POST";
  req.headers = { "Content-Type": "application/json", "APIKEY": apiKey };
  req.body = JSON.stringify({
    query: `mutation SignIn($input: signInInput!) { signIn(input: $input) {
      currentUser { slug } jwtToken(aud: "${AUD}") { token expiredAt } errors { message } } }`,
    variables: { input: { email, password: hashed } },
  });
  const res = await req.loadJSON();
  const jwt = res?.data?.signIn?.jwtToken;
  if (!jwt) throw new Error("Sign-in failed: " + JSON.stringify(res?.data?.signIn?.errors || res));
  Keychain.set("sorare_jwt", JSON.stringify(jwt));
  return jwt.token;
}

let HEADERS;
async function gql(query, variables) {
  const req = new Request(API_URL);
  req.method = "POST";
  req.headers = HEADERS;
  req.body = JSON.stringify({ query, variables: variables || {} });
  const res = await req.loadJSON();
  if (res.errors) throw new Error(JSON.stringify(res.errors));
  return res.data;
}

// ---------- Sorare: cards and board ----------
const GALLERY_QUERY = `
query MyNBACards($after: String) {
  currentUser {
    cards(first: 100, after: $after, sport: NBA) {
      nodes {
        ... on NBACard {
          anyPlayer {
            slug
            displayName
            activeInjuries { status }
            gameplayTierStars(gameMode: SET)
          }
          skinEdition { bonus variantName }
        }
      }
      pageInfo { endCursor hasNextPage }
    }
  }
}`;

const BOARD_QUERY = `
query { currentUser { setBoard(mode: CAREER, sport: NBA) {
  title
  myCurrentStep { level target state ... on CareerStep { remainingLineupsCount maxLineupsCount } }
} } }`;

async function fetchCards() {
  const cards = [];
  let cursor = null;
  while (true) {
    const conn = (await gql(GALLERY_QUERY, { after: cursor })).currentUser.cards;
    cards.push(...conn.nodes);
    if (!conn.pageInfo.hasNextPage) break;
    cursor = conn.pageInfo.endCursor;
  }
  return cards;
}

async function fetchBoard() {
  try {
    const b = (await gql(BOARD_QUERY)).currentUser.setBoard;
    return b && b.myCurrentStep ? b : null;
  } catch (e) {
    console.log("Board not readable: " + e.message);
    return null;
  }
}

async function fetchTonight() {
  const req = new Request(`${TONIGHT_URL}?t=${Date.now()}`);
  req.timeoutInterval = 15;
  return await req.loadJSON();
}

// Live NBA injury report (your nba-injuries job, every 15 min): {normalised name: status}
const STATUS_CASE = { OUT: "Out", DOUBTFUL: "Doubtful", QUESTIONABLE: "Questionable", PROBABLE: "Probable", AVAILABLE: "Available" };
async function fetchInjuries(todayET) {
  try {
    const req = new Request(`${INJURY_URL}?t=${Date.now()}`);
    req.timeoutInterval = 10;
    const d = await req.loadJSON();
    if (!d?.ok || d.date_et !== todayET || !d.players) return null;
    const map = new Map();
    for (const [name, st] of Object.entries(d.players)) map.set(normName(name), STATUS_CASE[String(st).toUpperCase()] || String(st));
    return { map, at: d.generated_at_utc };
  } catch (e) { return null; }
}

// nba.com's lineups for tonight: {personId: {start: true, confirmed, inactive}}, plus the teams listed
async function fetchLineups(todayET) {
  try {
    const req = new Request(`${LINEUPS_URL}${todayET.replace(/-/g, "")}.json`);
    req.headers = { "User-Agent": "Mozilla/5.0", "Referer": "https://www.nba.com/", "Origin": "https://www.nba.com" };
    req.timeoutInterval = 10;
    const d = await req.loadJSON();
    const players = new Map(), teams = new Map();
    for (const g of d.games || []) for (const side of ["homeTeam", "awayTeam"]) {
      const t = g[side];
      const ps = t?.players || [];
      const starters = ps.filter((p) => p.position && p.rosterStatus !== "Inactive");
      if (starters.length >= 5) teams.set(t.teamAbbreviation, starters.every((p) => p.lineupStatus === "Confirmed"));
      for (const p of ps) players.set(p.personId, {
        start: !!p.position, confirmed: p.lineupStatus === "Confirmed", inactive: p.rosterStatus === "Inactive" });
    }
    return { players, teams };
  } catch (e) { return null; }
}

const CHAR_MAP = { "ø": "o", "đ": "d", "ł": "l", "ß": "ss", "æ": "ae", "œ": "oe", "ı": "i" };
function normName(name) {
  let s = String(name || "").toLowerCase().replace(/[øđłßæœı]/g, (c) => CHAR_MAP[c]);
  s = s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[.'’`]/g, "").replace(/-/g, " ");
  const parts = s.split(/\s+/).filter(Boolean);
  while (parts.length > 1 && ["jr", "sr", "ii", "iii", "iv", "v"].includes(parts[parts.length - 1])) parts.pop();
  return parts.join(" ");
}

// ---------- Simulation and optimiser (same method as lineup.py) ----------
const QS = [0.1, 0.25, 0.5, 0.75, 0.9];

// One player's simulated scores (edition bonus applied), from his 10/25/50/75/90% values.
// With a lineup known, each simulated night first draws whether he starts (chance p.pStart),
// then uses the 'if he starts' or 'if he comes off the bench' range.
function drawFrom(q) {
  const u = Math.random();
  if (u > 0.9) return q[4] - 1.07 * Math.log(1 - Math.random()) * (q[4] - q[3]);  // exponential tail above 90%
  const xs = [q[0] - 1.5 * (q[1] - q[0]), ...q];
  const ps = [0, ...QS];
  let k = 0;
  while (k < ps.length - 2 && u > ps[k + 1]) k++;
  return xs[k] + (u - ps[k]) / (ps[k + 1] - ps[k]) * (xs[k + 1] - xs[k]);
}

function simulatePlayer(p, n) {
  const usual = [p.q10, p.q25, p.q50, p.q75, p.q90];
  const start = p.start ? p.start.slice(1) : usual, bench = p.bench ? p.bench.slice(1) : usual;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const q = p.pStart == null ? usual : (Math.random() < p.pStart ? start : bench);
    out[i] = drawFrom(q) * p.bonus;
  }
  return out;
}

// Best total of `values` with exactly TEAM_SIZE players and <= MAX_HALF_STARS (banned skipped).
function knapsack(values, halfStars, banned) {
  const n = values.length, K = TEAM_SIZE, S = MAX_HALF_STARS, NEG = -1e18;
  let dp = Array.from({ length: K + 1 }, () => new Array(S + 1).fill(NEG));
  dp[0][0] = 0;
  const take = [];
  for (let i = 0; i < n; i++) {
    const t = Array.from({ length: K + 1 }, () => new Uint8Array(S + 1));
    take.push(t);
    if (banned && banned.has(i)) continue;
    const st = halfStars[i], v = values[i];
    const nd = dp.map((r) => r.slice());
    for (let k = K; k >= 1; k--) {
      for (let s = st; s <= S; s++) {
        const c = dp[k - 1][s - st];
        if (c > NEG / 2 && c + v > nd[k][s]) { nd[k][s] = c + v; t[k][s] = 1; }
      }
    }
    dp = nd;
  }
  let bestS = -1, best = NEG / 2;
  for (let s = 0; s <= S; s++) if (dp[K][s] > best) { best = dp[K][s]; bestS = s; }
  if (bestS < 0) return null;
  const team = [];
  let k = K, s = bestS;
  for (let i = n - 1; i >= 0 && k > 0; i--) {
    if (take[i][k][s]) { team.push(i); s -= halfStars[i]; k--; }
  }
  return team.sort((a, b) => a - b);
}

// Candidate lineups: knapsack on median + w x upside for several w, each with one player left out.
function candidates(pool) {
  const half = pool.map((p) => Math.round(p.stars * 2));
  const found = new Map();
  const add = (t) => { if (t) found.set(t.join(","), t); };
  for (let j = 0; j < 12; j++) {
    const w = -0.6 + (2.2 * j) / 11;
    const vals = pool.map((p) => p.bonus * (p.q50 + w * (p.q90 - p.q50)));
    const best = knapsack(vals, half);
    add(best);
    if (best) for (const i of best) add(knapsack(vals, half, new Set([i])));
  }
  add(knapsack(pool.map((p) => p.bonus * p.mean), half));
  return [...found.values()];
}

function bestLineup(pool, target) {
  if (pool.length < TEAM_SIZE) return null;
  const sims = pool.map((p) => simulatePlayer(p, N_SIMS));
  let best = null;
  for (const team of candidates(pool)) {
    let hits = 0, sum = 0;
    for (let i = 0; i < N_SIMS; i++) {
      let tot = 0;
      for (const j of team) tot += sims[j][i];
      sum += tot;
      if (tot >= target) hits++;
    }
    const p = hits / N_SIMS, mean = sum / N_SIMS;
    if (!best || p > best.p || (p === best.p && mean > best.mean)) best = { team, p, mean };
  }
  return best;
}

function correctedChance(p, target, cal) {
  const c = Math.min(Math.max(p, 1e-3), 1 - 1e-3);
  const z = cal.a * Math.log(c / (1 - c)) + cal.b * target / 100 + cal.c;
  return 1 / (1 + Math.exp(-z));
}

// ---------- Build tonight's pool from your cards ----------
function buildPool(cards, tonight, liveInj, lineups) {
  const bySlug = new Map(tonight.players.map((p) => [p.player_slug, p]));
  const best = new Map();
  const notes = [];
  for (const c of cards) {
    const a = c?.anyPlayer;
    const bonus = c?.skinEdition?.bonus;
    if (!a?.slug || bonus == null || a.gameplayTierStars == null) continue;  // e.g. Limited cards
    const t = bySlug.get(a.slug);
    if (!t) continue;  // not playing tonight (or not in the model yet)
    if (MANUAL_OUT.includes(a.displayName)) continue;
    const sorareFlag = (a.activeInjuries || []).length > 0;
    // the live report (if it has today's) decides; otherwise the one inside tonight.json
    const injury = liveInj ? (liveInj.map.get(normName(a.displayName)) || "None") : t.injury;
    if (!USABLE.includes(injury)) { notes.push(`${a.displayName}: ${injury}`); continue; }
    if (injury === "None" && sorareFlag) { notes.push(`${a.displayName}: Sorare injury flag`); continue; }
    // role from nba.com's lineups, when his team's are out
    let pStart = null, role = "";
    const lu = lineups?.players.get(t.nba_id);
    if (lu?.inactive) { notes.push(`${a.displayName}: inactive (lineups)`); continue; }
    if (t.start && lineups?.teams.has(t.team)) {
      const confirmed = lineups.teams.get(t.team);
      if (lu?.start) { pStart = confirmed || lu.confirmed ? 1 : EXPECTED_TRUST; role = confirmed || lu.confirmed ? "starting ✓" : "starting (expected)"; }
      else { pStart = confirmed ? 0 : 1 - EXPECTED_TRUST; role = confirmed ? "bench ✓" : "bench (expected)"; }
    }
    const row = { ...t, injury, pStart, role, name: a.displayName, stars: a.gameplayTierStars, bonus, edition: c.skinEdition.variantName || "" };
    const cur = best.get(a.slug);
    if (!cur || bonus > cur.bonus) best.set(a.slug, row);
  }
  return { pool: [...best.values()], notes };
}

// ---------- Main ----------
const t0 = Date.now();
const token = await getToken();
HEADERS = {
  "Content-Type": "application/json",
  "APIKEY": Keychain.get("sorare_api_key"),
  "Authorization": `Bearer ${token}`,
  "JWT-AUD": AUD,
};

const todayET0 = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
const [cards, board, tonight, liveInj, lineups] = await Promise.all(
  [fetchCards(), fetchBoard(), fetchTonight(), fetchInjuries(todayET0), fetchLineups(todayET0)]);

const lines = [];
const todayET = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
const ageMin = Math.round((Date.now() - new Date(tonight.generated_at_utc).getTime()) / 60000);
let warn = "";
if (!tonight.ok) warn = `No ranges for tonight (${tonight.note || "no games?"})`;
else if (tonight.date !== todayET) warn = `tonight.json is for ${tonight.date}, not ${todayET}: the morning refresh may have failed`;
else if (ageMin > STALE_AFTER_MIN) warn = `tonight.json is ${ageMin} min old`;

// Which step: from your board (Sorare counts from 0; matched on the target)
let step, target, boardLine;
if (FORCE_STEP) {
  step = FORCE_STEP; target = tonight.targets[step - 1];
  boardLine = `Step ${step} (set by hand)`;
} else if (board) {
  const st = board.myCurrentStep;
  const idx = tonight.targets.indexOf(st.target);
  step = idx >= 0 ? idx + 1 : st.level + 1;
  target = st.target;
  boardLine = `Step ${step} of 6 · ${target} pts · ${st.remainingLineupsCount ?? "?"} of ${st.maxLineupsCount ?? 4} lives`;
  if (st.state === "LINEUP_SET" || st.state === "LIVE") boardLine += " · lineup already set";
} else {
  step = 1; target = tonight.targets[0];
  boardLine = "Couldn't read your board: showing step 1";
}

let result = null, chance = null;
const { pool, notes } = tonight.ok ? buildPool(cards, tonight, liveInj, lineups) : { pool: [], notes: [] };
if (tonight.ok) {
  result = bestLineup(pool, target);
  if (result) chance = correctedChance(result.p, target, tonight.calibration);
}

// ---------- Output ----------
// the range to show: the one for his most likely role tonight
const shownQ = (p) => p.pStart != null && p.pStart >= 0.5 && p.start ? p.start.slice(1)
  : p.pStart != null && p.pStart < 0.5 && p.bench ? p.bench.slice(1) : [p.q10, p.q25, p.q50, p.q75, p.q90];
const rangeText = (p) => { const q = shownQ(p); return `range ${Math.round(q[0] * p.bonus)}–${Math.round(q[4] * p.bonus)} · mid ${Math.round(q[2] * p.bonus)}`; };
const pct = (x) => `${Math.round(x * 100)}%`;
const team = result ? result.team.map((i) => pool[i]).sort((a, b) => shownQ(b)[2] * b.bonus - shownQ(a)[2] * a.bonus) : [];
lines.push(boardLine);
const expected = result ? Math.round(result.mean) : null;
const sign = result ? (expected > target ? ">" : expected < target ? "<" : "=") : "";
if (result) {
  lines.push(`Chance of clearing ${target}: ${pct(chance)}`);
  lines.push(`Expected ${expected} ${sign} Target ${target}`);
  for (const p of team) {
    const game = p.home !== 0 ? `${p.team} v ${p.opp}` : `${p.opp} v ${p.team}`;  // home team first
    lines.push(`${p.name} ${p.stars}★ (${game}) · ${rangeText(p)}${p.role ? " · " + p.role : ""}${p.injury !== "None" ? " · " + p.injury : ""}`);
  }
  lines.push(`Stars ${team.reduce((s, p) => s + p.stars, 0)}/16`);
} else if (tonight.ok) {
  lines.push(`No valid lineup (${pool.length} of your players available tonight)`);
}
if (warn) lines.push("⚠ " + warn);
const info = tonight.ok
  ? `${tonight.games} games · ${pool.length} of your players · injuries: ${liveInj ? "live NBA report" : "from tonight.json (live report not available)"} · lineups: ${lineups ? `${[...lineups.teams.values()].filter(Boolean).length} teams confirmed, ${[...lineups.teams.values()].filter((v) => !v).length} expected` : "not available"} · ranges ${ageMin} min old · ${((Date.now() - t0) / 1000).toFixed(1)}s`
  : "";
console.log(lines.join("\n") + "\n" + info);
if (notes.length) console.log("Left out: " + notes.join("; "));

if (config.runsInApp) {
  const table = new UITable();
  table.showSeparators = true;
  const head = new UITableRow();
  head.isHeader = true;
  head.height = 70;
  const hc = head.addText(result ? `Chance of clearing: ${pct(chance)}` : "No lineup", boardLine);
  hc.titleFont = Font.boldSystemFont(22);
  table.addRow(head);
  if (result) {
    // expected total vs target, large: the numbers the decision rests on
    const cmp = new UITableRow();
    cmp.height = 64;
    const e = cmp.addText(String(expected), "expected");
    e.widthWeight = 40;
    e.centerAligned();
    e.titleFont = Font.boldSystemFont(30);
    e.subtitleColor = Color.gray();
    const sg = cmp.addText(sign);
    sg.widthWeight = 20;
    sg.centerAligned();
    sg.titleFont = Font.boldSystemFont(30);
    const tg = cmp.addText(String(target), "target");
    tg.widthWeight = 40;
    tg.centerAligned();
    tg.titleFont = Font.boldSystemFont(30);
    tg.subtitleColor = Color.gray();
    table.addRow(cmp);
    for (const p of team) {
      const row = new UITableRow();
      row.height = 60;
      // left: player, stars and range; right: his team (bright) and the opponent (dimmed)
      const c = row.addText(
        `${p.name}  ${p.stars}★`,
        `${rangeText(p)}${p.role ? " · " + p.role : ""}${p.injury !== "None" ? " · " + p.injury : ""}`
      );
      c.widthWeight = 60;
      c.titleFont = Font.semiboldSystemFont(16);
      c.subtitleColor = Color.gray();
      // home team first, away second, in fixed slots; the player's own team bright, the other dimmed
      const isHome = p.home !== 0;  // older files without "home": keep his team first
      const [first, second] = isHome ? [p.team, p.opp] : [p.opp, p.team];
      const styleTeam = (cell, isOwn) => {
        cell.titleFont = isOwn ? Font.boldSystemFont(16) : Font.systemFont(16);
        cell.titleColor = isOwn ? Color.dynamic(Color.black(), Color.white()) : Color.gray();
      };
      const c1 = row.addText(first);
      c1.widthWeight = 16;
      c1.rightAligned();
      styleTeam(c1, isHome);
      const v = row.addText("v");
      v.widthWeight = 8;
      v.centerAligned();
      v.titleFont = Font.systemFont(14);
      v.titleColor = Color.gray();
      const c2 = row.addText(second);
      c2.widthWeight = 16;
      c2.leftAligned();
      styleTeam(c2, !isHome);
      table.addRow(row);
    }
  }
  if (warn) {
    const w = new UITableRow();
    w.addText("⚠ " + warn).titleColor = Color.orange();
    table.addRow(w);
  }
  const foot = new UITableRow();
  const fc = foot.addText(info);
  fc.titleFont = Font.systemFont(11);
  fc.titleColor = Color.gray();
  table.addRow(foot);
  await table.present(false);
}
Script.setShortcutOutput(lines.join("\n"));
Script.complete();
