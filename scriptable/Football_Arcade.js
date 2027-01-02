// Variables used by Scriptable.
// These must be at the very top of the file. Do not edit.
// icon-color: deep-green; icon-glyph: futbol;
// Sorare Football Arcade: the best lineup for your current step, your Team lineup and the daily pick.
//
// Reads from Sorare (signed in as you): your Arcade step and lives, your football cards with their
// edition bonus, your Team squad, your daily pick. Reads from GitHub: football.json, the model's
// view of every player in today's and tomorrow's matchdays (chance he starts, chance he plays, his
// score if he plays, chance of a decisive action), refreshed every 30 minutes.
// Arcade lineup: 1 goalkeeper, 1 defender, 1 midfielder, 1 forward and 1 extra outfield player,
// no star or average cap. A player who doesn't play scores 0.
//
// Uses the same Keychain entries as the NBA script: sorare_email, sorare_password, sorare_api_key
// (and caches the session token in sorare_jwt).

// ---------- Updates ----------
const SCRIPT_VERSION = "20270102.1245";
const REPO_RAW = "https://raw.githubusercontent.com/goncalofgfreitas/sorare-arcade/main/scriptable";
async function selfUpdate() {
  try {
    const vr = new Request(`${REPO_RAW}/football_version.txt?t=${Math.floor(Date.now() / 60000)}`);
    vr.timeoutInterval = 5;
    const latest = (await vr.loadString()).trim();
    if (vr.response?.statusCode !== 200 || !/^\d{8}\.\d{4}$/.test(latest) || latest <= SCRIPT_VERSION) return;
    const sr = new Request(`${REPO_RAW}/Football_Arcade.js?v=${latest}`);
    sr.timeoutInterval = 15;
    const code = await sr.loadString();
    if (sr.response?.statusCode !== 200 || code.length < 30000 || !code.includes(`const SCRIPT_VERSION = "${latest}";`)) return;
    const path = module.filename;
    const fm = path.includes("/Mobile Documents/") ? FileManager.iCloud() : FileManager.local();
    fm.writeString(path, code);
    console.log(`Updated ${SCRIPT_VERSION} -> ${latest}`);
    return "installed";
  } catch (e) { console.log("Update check skipped: " + e.message); }
}
async function offerRestart() {
  try {
    if (!config.runsInApp) return;
    const a = new Alert();
    a.title = "Football Arcade updated";
    a.message = "A new version was installed. Restart to use it.";
    a.addAction("Restart");
    a.addCancelAction("Not now");
    if ((await a.presentAlert()) === 0) {
      Safari.open(`scriptable:///run/${encodeURIComponent(Script.name())}`);
      return "restart";
    }
  } catch (e) { console.log("Update check skipped: " + e.message); }
}
const UPDATE = selfUpdate();

// ---------- Settings ----------
const API_URL = "https://api.sorare.com/graphql";
const AUD = "luka_magic";
const DATA_URL = "https://raw.githubusercontent.com/goncalofgfreitas/sorare-arcade/football-data/football.json";
const DATA_API = "https://api.github.com/repos/goncalofgfreitas/sorare-arcade/contents/football.json?ref=football-data";
const TEAM_SIZE = 5;
const N_SIMS = 8000;            // simulated matchdays per lineup
const MANUAL_OUT = [];          // names to leave out by hand, e.g. ["Kylian Mbappé"]
const FORCE_STEP = null;
const STALE_AFTER_MIN = 75;     // warn if football.json is older than this
const POS_ORDER = ["GK", "DEF", "MID", "FWD"];
const POS_OF = { Goalkeeper: "GK", Defender: "DEF", Midfielder: "MID", Forward: "FWD" };

// ---------- Auth ----------
async function loadJson(req, what) {
  const text = await req.loadString();
  try { return JSON.parse(text); } catch (e) {
    const code = req.response?.statusCode;
    const snippet = String(text || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
    throw new Error(`${what}: unexpected answer${code ? ` (HTTP ${code})` : ""}${snippet ? `: ${snippet}` : ""}`);
  }
}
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
  const saltData = await loadJson(new Request(`https://api.sorare.com/api/v1/users/${encodeURIComponent(email)}`), "Sorare account lookup");
  if (!saltData?.salt) throw new Error("Sorare doesn't know the saved email");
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
  const res = await loadJson(req, "Sorare sign-in");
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
  const res = await loadJson(req, "Sorare");
  if (res.errors) throw new Error(JSON.stringify(res.errors));
  return res.data;
}

// ---------- Sorare: cards and board ----------
const GALLERY_QUERY = `
query MyFootballCards($after: String) {
  currentUser {
    cards(first: 100, after: $after, sport: FOOTBALL) {
      nodes {
        ... on Card {
          slug positionTyped gameplayTierStars
          anyPlayer { slug displayName ... on Player { position averageScore(type: LAST_FIFTEEN_SO5_AVERAGE_SCORE) } }
          skinEdition { bonus variantName }
          PICTURE
        }
      }
      pageInfo { endCursor hasNextPage }
    }
  }
}`;
const BOARD_QUERY = `
query { currentUser { setBoard(mode: CAREER, sport: FOOTBALL) {
  title steps { id target }
  myCurrentStep { id level target state ... on CareerStep { remainingLineupsCount maxLineupsCount } }
} } }`;
async function fetchCards() {
  try { return await fetchCardsWith(GALLERY_QUERY.replace("PICTURE", "pictureUrl")); }
  catch (e) { return await fetchCardsWith(GALLERY_QUERY.replace("PICTURE", "")); }
}
async function fetchCardsWith(query) {
  const cards = [];
  let cursor = null;
  while (true) {
    const conn = (await gql(query, { after: cursor })).currentUser.cards;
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
  } catch (e) { console.log("Board not readable: " + e.message); return null; }
}
async function fetchBackground() {
  try {
    const b = (await gql(`query { currentUser { setBoard(mode: CAREER, sport: FOOTBALL) { backgroundUrl(variant: MOBILE) } } }`)).currentUser.setBoard;
    if (!b?.backgroundUrl) return null;
    let fm = null, file = null;
    try {
      fm = FileManager.local();
      let h = 0; for (const ch of b.backgroundUrl) h = (h * 31 + ch.charCodeAt(0)) | 0;
      file = fm.joinPath(fm.cacheDirectory(), `football_arcade_bg_${(h >>> 0).toString(16)}_${b.backgroundUrl.length}.txt`);
      if (fm.fileExists(file)) { const c = fm.readString(file); if (c && c.startsWith("data:image/")) return c; }
    } catch (e) { fm = null; }
    const req = new Request(b.backgroundUrl);
    req.timeoutInterval = 10;
    const data = await req.load();
    const ok = req.response?.statusCode === 200 && /^image\//.test(req.response?.mimeType || req.response?.headers?.["Content-Type"] || "");
    if (!ok) return null;
    const url = `data:${req.response.mimeType || "image/jpeg"};base64,${data.toBase64String()}`;
    try { if (fm && file) fm.writeString(file, url); } catch (e) {}
    return url;
  } catch (e) { return null; }
}

// ---------- Live scores (Sorare) ----------
// the minute and period only exist on a football game, not on every game type, so they are asked for "on Game"
const LIVE_FIELDS = `score scoreStatus game { id date statusTyped homeScore awayScore homeTeam { slug code name } awayTeam { slug code name }
  ... on Game { minute periodType } }`;
const BASIC_FIELDS = `score scoreStatus game { id date statusTyped }`;
async function gqlLive(withLive, withoutLive, label) {
  try { return await gql(withLive); } catch (e) {
    console.log(`${label}: live fields refused, reading without them (${e.message.slice(0, 120)})`);
    return await gql(withoutLive);
  }
}
// a player's state now: pre (not started), live, final or dnp, with his score so far (edition bonus included)
function parseLive(a) {
  if (!a || a.score === undefined) return null;
  const g = a.game || {}, gs = g.statusTyped || null, ss = a.scoreStatus || null;
  let state = "pre";
  if (gs === "playing" || gs === "suspended") state = "live";
  else if (gs === "played") state = ss === "DID_NOT_PLAY" ? "dnp" : "final";
  else if (!gs && (ss === "FINAL" || ss === "REVIEWING")) state = "final";
  return { state, score: a.score || 0, minute: g.minute || 0, half: g.periodType === "HALF_TIME" || g.periodType === "HALFTIME",
    homeScore: g.homeScore ?? null, awayScore: g.awayScore ?? null,
    home: g.homeTeam?.code || g.homeTeam?.name?.slice(0, 3).toUpperCase() || null, away: g.awayTeam?.code || g.awayTeam?.name?.slice(0, 3).toUpperCase() || null,
    homeSlug: g.homeTeam?.slug || null, awaySlug: g.awayTeam?.slug || null };
}
// share of the game still to play, from the minute
function shareLeft(lv) {
  if (!lv || lv.state === "pre") return 1;
  if (lv.state !== "live") return 0;
  if (lv.half) return 0.5;
  return Math.max(0.02, 1 - Math.min(lv.minute || 0, 94) / 95);
}
const isLiveOn = (players) => !!players && players.some((p) => p.live && p.live.state !== "pre");

async function fetchSubmitted() {
  try {
    const q = (live) => `query { currentUser { setBoard(mode: CAREER, sport: FOOTBALL) { myCurrentStep { myLineups {
      ... on TaskLineupInterface { id hasLiveGames taskAppearances { index bonus captain ${live ? LIVE_FIELDS : BASIC_FIELDS}
        anyPlayer { slug displayName ... on Player { position averageScore(type: LAST_FIFTEEN_SO5_AVERAGE_SCORE) } } pictureUrl } } } } } } }`;
    const lineups = (await gqlLive(q(true), q(false), "Arcade lineup")).currentUser.setBoard?.myCurrentStep?.myLineups || [];
    const l = lineups.find((x) => x?.taskAppearances?.length);
    if (!l) return [];
    const players = [...l.taskAppearances].sort((a, b) => a.index - b.index).map((a) => ({
      slug: a.anyPlayer?.slug, name: a.anyPlayer?.displayName, bonus: a.bonus ?? 1, captain: !!a.captain, picture: a.pictureUrl || null, live: parseLive(a),
      pos: POS_OF[a.anyPlayer?.position] || null }));
    players.live = !!l.hasLiveGames;
    players.lineupId = l.id || null;
    return players;
  } catch (e) { console.log("Couldn't read your submitted lineup: " + e.message); return null; }
}

// the same Sorare call submits an Arcade lineup (career step) or a Team lineup (squad step)
// the slots in Sorare's order: goalkeeper, defender, midfielder, forward, then the extra outfield player
function slotOrdered(players) {
  const left = [...players], out = [];
  for (const pos of POS_ORDER) {
    const k = left.findIndex((p) => (p.pos || p.position) === pos);
    if (k >= 0) out.push(left.splice(k, 1)[0]);
  }
  return [...out, ...left];
}
// the captain's extra share of his score in this step (e.g. 0.5 = +50%), from the step's rules; null if none found
async function fetchCaptainBonus(mode) {
  try {
    const d = await gql(`query { currentUser { setBoard(mode: ${mode}, sport: FOOTBALL) { myCurrentStep {
      displayedTypedRules { __typename ... on So5CaptainRule { bonus } ... on So5CaptainScarcityRule { bonus } } } } } }`);
    const rules = d?.currentUser?.setBoard?.myCurrentStep?.displayedTypedRules || [];
    const r = rules.find((x) => x && /Captain/.test(x.__typename) && x.bonus != null);
    if (!r) return null;
    const b = Number(r.bonus);
    return b > 3 ? b / 100 : b >= 1 && b <= 3 ? b - 1 : b;   // 50 or 1.5 or 0.5 all mean +50%
  } catch (e) { console.log(`Captain rule (${mode}) not readable: ${e.message.slice(0, 120)}`); return null; }
}

// the step's bench: your cards Sorare lets you use in this step, each with its bench id and the games it can score in
async function fetchBench(mode, lineupId = null) {
  // lineupId: the lineup being edited, so its own cards count as available
  const q = (withGames) => `query B($after: String${lineupId ? ", $lineup: String" : ""}) { currentUser { setBoard(mode: ${mode}, sport: FOOTBALL) { myCurrentStep {
    myFilteredBench(filters: { includeUsed: true${lineupId ? ", lineupId: $lineup" : ""} }, first: 100, after: $after) { pageInfo { hasNextPage endCursor }
      nodes { anyPlayer { slug } bonus ... on ComposeTeamBenchCard { id position anyCard { slug } }
        ${withGames ? "eligiblePlayerGameScores { anyGame { id date } }" : ""} } } } } } }`;
  for (const withGames of [true, false]) {
    try {
      const map = new Map();
      let after = null;
      for (let page = 0; page < 10; page++) {
        const conn = (await gql(q(withGames), lineupId ? { after, lineup: lineupId } : { after })).currentUser?.setBoard?.myCurrentStep?.myFilteredBench;
        if (!conn) break;
        for (const n of conn.nodes || []) {
          const slug = n?.anyPlayer?.slug;
          if (!slug || !n.id) continue;
          const row = { benchId: n.id, cardSlug: n.anyCard?.slug || null, bonus: n.bonus ?? null,
            games: (n.eligiblePlayerGameScores || []).map((x) => x?.anyGame).filter((g) => g?.id) };
          const cur = map.get(slug);
          if (!cur || (row.bonus ?? 1) > (cur.bonus ?? 1)) map.set(slug, row);
        }
        if (!conn.pageInfo?.hasNextPage) break;
        after = conn.pageInfo.endCursor;
      }
      if (map.size) { map.withGames = withGames; return map; }
      if (withGames) continue;
      return map;
    } catch (e) { console.log(`Bench (${mode}) not readable${withGames ? " with games" : ""}: ${e.message.slice(0, 160)}`); }
  }
  return null;
}

// the game each card counts in for this step, as Sorare has it (its own id, the one the lineup must name)
async function stepGames(stepId, players) {
  const plain = (id) => String(id).split(":").pop();
  const q = `query E($step: String!) { ${players.map((p, i) => `c${i}: anyCard(slug: ${JSON.stringify(p.card_slug)}) {
    eligiblePlayerGameScores(stepId: $step) { anyGame { id date } } }`).join("\n")} }`;
  let d = null, lastErr = "";
  for (const sid of [...new Set([stepId, plain(stepId)])]) {
    try { d = await gql(q, { step: sid }); break; } catch (e) { lastErr = e.message; }
  }
  if (!d) { console.log("Eligible games not readable: " + lastErr.slice(0, 200)); return null; }
  const now = Date.now();
  return players.map((p, i) => {
    const gs = (d[`c${i}`]?.eligiblePlayerGameScores || []).map((x) => x?.anyGame).filter((g) => g?.id);
    if (!gs.length) return { none: true };
    const mine = gs.find((g) => plain(g.id) === plain(p.game_id || ""));
    const next = [...gs].filter((g) => !g.date || new Date(g.date).getTime() > now).sort((a, b) => new Date(a.date) - new Date(b.date))[0];
    return { id: (mine || next || gs[0]).id };
  });
}
async function submitStepLineup(stepId, lineupId, players, bench = null) {
  if (!stepId) throw new Error("no step found");
  const capSlug = players.find((p) => p.captain)?.player_slug || null;
  players = slotOrdered(players);
  const plain = (id) => String(id).split(":").pop();
  const now = Date.now();
  // the bench's card, bench id and game when Sorare listed them; else ask each card for its eligible game
  const fromBench = players.map((p) => bench?.get(p.player_slug) || null);
  if (bench?.size) {
    const out = players.filter((p, i) => !fromBench[i]).map((p) => p.name);
    if (out.length) throw new Error(`Sorare doesn't list ${out.join(", ")} for this step`);
  }
  const elig = fromBench.every((b) => b?.games?.length) ? null : await stepGames(stepId, players);
  if (elig) {
    const out = players.filter((p, i) => elig[i].none && !fromBench[i]?.games?.length).map((p) => p.name);
    if (out.length) throw new Error(`Sorare says ${out.join(", ")} can't score in this step`);
  }
  const pickGame = (b, p) => {
    if (!b?.games?.length) return null;
    const mine = b.games.find((g) => plain(g.id) === plain(p.game_id || ""));
    const next = [...b.games].filter((g) => !g.date || new Date(g.date).getTime() > now).sort((x, y) => new Date(x.date) - new Date(y.date))[0];
    return (mine || next || b.games[0]).id;
  };
  const games = players.map((p, i) => pickGame(fromBench[i], p) || elig?.[i]?.id || p.game_id || null);
  players = players.map((p, i) => ({ ...p, card_slug: fromBench[i]?.cardSlug || p.card_slug, benchId: fromBench[i]?.benchId || null }));
  if (players.some((p) => !p.card_slug)) throw new Error("card ids missing");
  const m = `mutation M($input: upsertStepLineupInput!) { upsertStepLineup(input: $input) {
    errors { message } lineup { ... on TaskLineupInterface { id taskAppearances { anyPlayer { slug } } } } } }`;
  const want = players.map((p) => p.player_slug).sort().join(",");
  let lastErr = "";
  const errs = [];
  const withBench = players.every((p) => p.benchId);
  for (const sid of [...new Set([stepId, plain(stepId)])]) for (const bv of withBench ? [true, false] : [false]) for (const gv of ["full", "none", "plain"]) {
    const appearances = players.map((p, i) => {
      const a = { index: i, cardSlug: p.card_slug, captain: capSlug ? p.player_slug === capSlug : i === 0 };
      if (bv) a.composeTeamBenchObjectId = p.benchId;
      if (gv !== "none" && games[i]) a.gameId = gv === "plain" ? plain(games[i]) : games[i];
      return a;
    });
    const input = { stepId: sid, appearances };
    if (lineupId) input.lineupId = lineupId;
    try {
      const r = (await gql(m, { input })).upsertStepLineup;
      if (r?.errors?.length) { errs.push(r.errors.map((e) => e.message).join("; ")); continue; }
      const got = (r?.lineup?.taskAppearances || []).map((a) => a.anyPlayer?.slug).sort().join(",");
      if (got === want) return r.lineup.id;
      errs.push("Sorare didn't confirm the lineup");
    } catch (e) {
      let msg = e.message;
      try { msg = JSON.parse(e.message).map((x) => x.message).join("; "); } catch (_) {}
      errs.push(msg);
    }
  }
  console.log("Lineup refused:\n" + errs.join("\n"));
  // the first answer (full ids) says most; "Invalid ID" ones come from the shortened ids
  const best = errs.find((x) => !/invalid id/i.test(x)) || errs[0];
  throw new Error(best || "lineup refused");
}

// ---------- Daily pick (Sorare: DecisivePlayerPickerTask) ----------
let DAILY_TASK_ID = null, DAILY_INFO = null;
async function fetchDailyPick() {
  try {
    const q = (live) => `query { currentUser { setPlayTasks(sport: FOOTBALL) { __typename ... on DecisivePlayerPickerTask { id title mode decisiveActions decisiveStats
      taskAppearances { locked status anyPlayer { slug displayName } card { pictureUrl }
        ${live ? LIVE_FIELDS : BASIC_FIELDS} } } } } }`;
    const tasks = (await gqlLive(q(true), q(false), "Daily pick")).currentUser.setPlayTasks || [];
    const t = tasks.find((x) => x?.id);
    DAILY_TASK_ID = t?.id || null;
    DAILY_INFO = t ? null : `Sorare lists no decisive picker task for football${tasks.length ? ` (tasks: ${[...new Set(tasks.map((x) => x?.__typename))].join(", ")})` : ""}`;
    const a = t?.taskAppearances?.[0];
    return { task: t ? { mode: t.mode, actions: t.decisiveActions || [], stats: t.decisiveStats || [], title: t.title } : null,
      pick: a?.anyPlayer?.slug ? { slug: a.anyPlayer.slug, name: a.anyPlayer.displayName, locked: !!a.locked, status: a.status || null,
        gameStatus: a.game?.statusTyped || null, picture: a.card?.pictureUrl || null, live: parseLive(a) } : null };
  } catch (e) { console.log("Couldn't read your daily pick: " + e.message); DAILY_INFO = `Couldn't read your daily pick: ${e.message.slice(0, 140)}`; return { task: null, pick: null }; }
}
async function changeDailyPick(playerSlug, gameId) {
  if (!DAILY_TASK_ID) throw new Error("no daily pick task found");
  const plain = (id) => String(id).split(":").pop();
  if (!gameId) {
    const g = await gql(`query G($s: String!) { anyPlayer(slug: $s) { anyFutureGames(first: 1) { nodes { id } } } }`, { s: playerSlug });
    gameId = g?.anyPlayer?.anyFutureGames?.nodes?.[0]?.id;
  }
  if (!gameId) throw new Error("no upcoming game found for this player");
  const c = await gql(`query C($id: ID!, $game: ID!, $s: String!) { currentUser { task(id: $id) { ... on DecisivePlayerPickerTask {
    pickableCards(gameId: $game, playerSlugs: [$s], first: 5) { nodes { slug } } } } } }`,
    { id: plain(DAILY_TASK_ID), game: plain(gameId), s: playerSlug });
  const cardSlug = c?.currentUser?.task?.pickableCards?.nodes?.[0]?.slug;
  if (!cardSlug) throw new Error("Sorare offered no card for this player");
  const m = `mutation M($input: upsertTaskAppearancesInput!) { upsertTaskAppearances(input: $input) {
    errors { message } task { ... on DecisivePlayerPickerTask { taskAppearances { anyPlayer { slug displayName } } } } } }`;
  let lastErr = "";
  for (const [taskId, gid] of [[plain(DAILY_TASK_ID), plain(gameId)], [DAILY_TASK_ID, gameId]]) {
    try {
      const r = (await gql(m, { input: { taskId, taskAppearances: [{ index: 0, cardSlug, gameId: gid }] } })).upsertTaskAppearances;
      if (r?.errors?.length) { lastErr = r.errors.map((e) => e.message).join("; "); continue; }
      const now = r?.task?.taskAppearances?.[0]?.anyPlayer;
      if (now?.slug === playerSlug) return now.displayName;
      lastErr = "Sorare didn't confirm the change";
    } catch (e) { lastErr = e.message; }
  }
  throw new Error(lastErr || "change refused");
}

// ---------- Team mode (Sorare "squad"): the squad's top 3 lineups count ----------
async function fetchSquad() {
  try {
    const q = (live) => `query { currentUser { slug nickname squad(sport: FOOTBALL) { playsCurrentMatchday captain { slug nickname } }
      setBoard(mode: SQUAD, sport: FOOTBALL) { title myCurrentStep { id level target state
      myLineups { ... on TaskLineupInterface { id hasLiveGames taskAppearances { index bonus captain ${live ? LIVE_FIELDS : BASIC_FIELDS}
        anyPlayer { slug displayName } pictureUrl } } }
      ... on SquadStep { acknowledged squadLeaderboardLineups(top: 10) { lineup { ... on TaskLineup { id
        user { slug nickname } taskAppearances { index bonus captain ${live ? LIVE_FIELDS : BASIC_FIELDS}
          anyPlayer { slug displayName } pictureUrl } } } } } } } } }`;
    const d = (await gqlLive(q(true), q(false), "Squad")).currentUser;
    const st = d?.setBoard?.myCurrentStep;
    if (!st) return null;
    const rowsOf = (aps) => [...aps].sort((a, b) => a.index - b.index).map((a) => ({ slug: a.anyPlayer?.slug, name: a.anyPlayer?.displayName,
      bonus: a.bonus ?? 1, captain: !!a.captain, picture: a.pictureUrl || null, live: parseLive(a) }));
    const lineups = (st.squadLeaderboardLineups || []).map((e) => e.lineup).filter((l) => l?.taskAppearances?.length)
      .map((l) => ({ user: l.user?.nickname || "?", mine: l.user?.slug === d.slug, players: rowsOf(l.taskAppearances) }));
    const mine = (st.myLineups || []).find((x) => x?.taskAppearances?.length);
    const mySub = mine ? Object.assign(rowsOf(mine.taskAppearances), { live: !!mine.hasLiveGames }) : null;
    return { title: d.setBoard.title || "Squad", target: st.target, level: st.level, state: st.state, acknowledged: st.acknowledged ?? null, lineups,
      stepId: st.id, myLineupId: (st.myLineups || []).find((l) => l?.id)?.id || null, me: d.nickname || "You", mySub,
      play: d.squad?.playsCurrentMatchday ?? null, captain: d.squad?.captain?.nickname || null };
  } catch (e) { console.log("Squad not available: " + e.message); return null; }
}
async function retrySquadStep(stepId) {
  const plain = (id) => String(id).split(":").pop();
  let lastErr = "";
  for (const sid of [...new Set([stepId, plain(stepId)])]) {
    try {
      const r = (await gql(`mutation M($input: acknowledgeStepInput!) { acknowledgeStep(input: $input) { errors { message } step { id state } } }`,
        { input: { stepId: sid } })).acknowledgeStep;
      if (r?.errors?.length) { lastErr = r.errors.map((e) => e.message).join("; "); continue; }
      return true;
    } catch (e) { lastErr = e.message; }
  }
  throw new Error(lastErr || "retry refused");
}

// the official lineups of games kicking off soon (announced about an hour before): {game id: {slug: "start"|"bench"}, with the sides out}
async function fetchLineups(gameIds) {
  const out = new Map();
  const plain = (id) => String(id).split(":").pop();
  const F = "startingLineupAvailable startingLineup { slug } bench { slug }";
  await Promise.all([...gameIds].slice(0, 20).map(async (gid) => {
    try {
      const g = (await gql(`query F($id: ID!) { anyGame(id: $id) { ... on Game { homeTeam { slug } awayTeam { slug }
        homeFormation { ${F} } awayFormation { ${F} } } } }`, { id: gid })).anyGame;
      if (!g) return;
      const roles = new Map(), teams = new Set();
      for (const [side, team] of [["homeFormation", g.homeTeam?.slug], ["awayFormation", g.awayTeam?.slug]]) {
        const f = g[side];
        if (!f?.startingLineupAvailable) continue;
        teams.add(team);
        for (const row of f.startingLineup || []) for (const pl of row || []) if (pl?.slug) roles.set(pl.slug, "start");
        for (const pl of f.bench || []) if (pl?.slug && !roles.has(pl.slug)) roles.set(pl.slug, "bench");
      }
      if (teams.size) out.set(plain(gid), { roles, teams });
    } catch (e) { console.log(`Lineups of ${gid} not readable: ${e.message.slice(0, 120)}`); }
  }));
  return out;
}
// Sorare's start odds (SorareInside, read with your login) for the players of these games: {slug: {s, b, o, rel}}
async function fetchOdds(gameIds, wanted) {
  const out = new Map();
  await Promise.all([...gameIds].slice(0, 25).map(async (gid) => {
    try {
      const g = (await gql(`query O($id: ID!) { anyGame(id: $id) { ... on Game { playerGameScores { ... on PlayerGameScore {
        anyPlayer { slug } footballPlayerGameStats { footballPlayingStatusOdds { starterOddsBasisPoints substituteOddsBasisPoints nonPlayingOddsBasisPoints reliability } } } } } } }`, { id: gid })).anyGame;
      for (const sc of g?.playerGameScores || []) {
        const slug = sc?.anyPlayer?.slug, o = sc?.footballPlayerGameStats?.footballPlayingStatusOdds;
        if (!slug || !o || (wanted && !wanted.has(slug))) continue;
        const tot = (o.starterOddsBasisPoints || 0) + (o.substituteOddsBasisPoints || 0) + (o.nonPlayingOddsBasisPoints || 0);
        if (tot > 0) out.set(slug, { s: o.starterOddsBasisPoints / tot, b: o.substituteOddsBasisPoints / tot, rel: o.reliability || null });
      }
    } catch (e) { console.log(`Start odds of ${gid} not readable: ${e.message.slice(0, 120)}`); }
  }));
  return out;
}
// his score if he plays, mixing his start range (share w) and his sub range: the five points of the mix
function mixRange(qs, qb, w) {
  if (w >= 0.995 || !qb) return qs;
  if (w <= 0.005) return qb;
  const n = 3000, k = Math.round(n * w);
  const a = simulatePlayer({ q10: qs[0], q25: qs[1], q50: qs[2], q75: qs[3], q90: qs[4], p_play: 1, bonus: 1 }, k);
  const b = simulatePlayer({ q10: qb[0], q25: qb[1], q50: qb[2], q75: qb[3], q90: qb[4], p_play: 1, bonus: 1 }, n - k);
  const v = Float64Array.from([...a, ...b]).sort();
  return QS.map((q) => v[Math.min(n - 1, Math.floor(q * n))]);
}
// Sorare's odds decide most of his start and bench chances (80%, the model the rest): he may know of a
// rotation, a knock or a coach's hint the model can't see
function applyOdds(p, o) {
  if (!p.qs || p.lineup) return;
  const W = 0.8;
  const mBench = p.p_subplay > 0 ? Math.max(0, (p.p_play - p.p_start) / p.p_subplay) : 1 - p.p_start;
  const pS = W * o.s + (1 - W) * p.p_start, pB = W * o.b + (1 - W) * mBench;
  const pSub = pB * (p.p_subplay ?? 0.4), pPlay = Math.min(1, pS + pSub);
  p.odds_start = o.s; p.p_start = pS; p.p_play = pPlay;
  if (pPlay > 0.005) [p.q10, p.q25, p.q50, p.q75, p.q90] = mixRange(p.qs, p.qb, pS / pPlay);
  if (p.dec_s != null) p.p_decisive = pS * p.dec_s + pSub * (p.dec_b ?? 0);
  if (p.ga_s != null) p.p_goal_assist = pS * p.ga_s + pSub * (p.ga_b ?? 0);
  p.oddsUsed = true;
}

// a player's numbers once his team's lineup is out: starter -> his "if he starts" range, bench -> his
// "if he comes on" range with his chance of coming on, not in the squad -> out
function applyLineup(p, role) {
  p.lineup = role;
  if (role === "start" && p.qs) {
    [p.q10, p.q25, p.q50, p.q75, p.q90] = p.qs;
    p.p_start = 0.98; p.p_play = 0.99;
    if (p.dec_s != null) p.p_decisive = 0.98 * p.dec_s;
    if (p.ga_s != null) p.p_goal_assist = 0.98 * p.ga_s;
  } else if (role === "bench" && p.qb) {
    [p.q10, p.q25, p.q50, p.q75, p.q90] = p.qb;
    p.p_start = 0; p.p_play = p.p_subplay ?? 0.4;
    if (p.dec_b != null) p.p_decisive = p.p_play * p.dec_b;
    if (p.ga_b != null) p.p_goal_assist = p.p_play * p.ga_b;
  } else if (role === "out") {
    p.p_start = 0; p.p_play = 0; p.p_decisive = 0; p.p_goal_assist = 0; p.out = true;
  }
}

// the games the current Arcade set counts, today's and tomorrow's matchdays (ids without the "Game:" prefix)
async function fetchSetGames(fromIso) {
  try {
    const to = new Date(new Date(fromIso).getTime() + 2 * 86400e3).toISOString();
    const d = await gql(`query S($from: ISO8601DateTime!, $to: ISO8601DateTime!) { cardSet { currentSet(sport: FOOTBALL) {
      competitionGames(fromDate: $from, toDate: $to) { games { id } } } } }`, { from: fromIso, to });
    const ids = new Set();
    for (const cg of d?.cardSet?.currentSet?.competitionGames || []) for (const g of cg?.games || []) if (g?.id) ids.add(String(g.id).split(":").pop());
    return ids.size ? ids : null;
  } catch (e) { console.log("Set games not readable: " + e.message.slice(0, 160)); return null; }
}

// ---------- The model's numbers (GitHub) ----------
async function fetchData() {
  const tries = [() => new Request(DATA_URL), () => new Request(DATA_URL),
    () => { const r = new Request(DATA_API); r.headers = { "Accept": "application/vnd.github.raw+json" }; return r; }];
  let last = "";
  for (let i = 0; i < tries.length; i++) {
    if (i === 1) await new Promise((res) => { const t = new Timer(); t.timeInterval = 1500; t.schedule(res); });
    const req = tries[i]();
    req.timeoutInterval = 15;
    try {
      const text = await req.loadString();
      const code = req.response?.statusCode;
      if (code && code !== 200) { last = `HTTP ${code}`; continue; }
      // NaN isn't valid JSON: read it as null
      const d = JSON.parse(String(text).replace(/([:\[,])\s*(NaN|-?Infinity)\b/g, "$1null"));
      if (d && Array.isArray(d.players)) {
        d.matchdays = (d.matchdays || []).map((x) => String(x).replace(" ", "T"));
        return d;
      }
      last = "the ranges file isn't in the expected shape";
    } catch (e) { last = `the ranges file couldn't be read (${e.message.slice(0, 60)})`; console.log(last); }
  }
  return { ok: false, note: `Football ranges: ${last}`.slice(0, 160), players: [] };
}

// ---------- Simulation ----------
// A player's score: 0 if he doesn't play (chance 1 - p_play); if he plays, drawn from his 10/25/50/75/90%
// values (straight lines between them, an exponential tail above 90%), then his card's edition bonus.
const QS = [0.1, 0.25, 0.5, 0.75, 0.9];
function simulatePlayer(p, n) {
  const q = [p.q10, p.q25, p.q50, p.q75, p.q90];
  const xs = [q[0] - 1.5 * (q[1] - q[0]), ...q], ps = [0, ...QS];
  const tail = Math.max(0.5, q[4] - q[3]), play = p.p_play ?? 1, b = p.bonus ?? 1;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    if (Math.random() >= play) { out[i] = 0; continue; }
    const u = Math.random();
    let v;
    if (u > 0.9) v = q[4] - 1.07 * Math.log(1 - Math.random()) * tail;
    else { let k = 0; while (k < ps.length - 2 && u > ps[k + 1]) k++; v = xs[k] + (u - ps[k]) / (ps[k + 1] - ps[k]) * (xs[k + 1] - xs[k]); }
    out[i] = Math.max(0, v) * b;
  }
  return out;
}
// exact chance his score (no bonus) reaches T, from the same shape
function chanceAtLeast(p, T) {
  if (T <= 0) return 1;
  const q = [p.q10, p.q25, p.q50, p.q75, p.q90];
  const xs = [q[0] - 1.5 * (q[1] - q[0]), ...q], ps = [0, ...QS];
  const tail = Math.max(0.5, q[4] - q[3]), play = p.p_play ?? 1;
  let c;
  if (T > q[4]) c = 0.1 * Math.exp(-(T - q[4]) / (1.07 * tail));
  else if (T <= xs[0]) c = 1;
  else { c = 0.1; for (let k = 0; k < 5; k++) if (T <= xs[k + 1]) { const w = xs[k + 1] - xs[k]; c = 1 - (w > 0 ? ps[k] + (T - xs[k]) / w * (ps[k + 1] - ps[k]) : ps[k + 1]); break; } }
  return play * c;
}
// his average score (no bonus): the number the simulated matchdays average to
function condMean(p) {
  const q = [p.q10, p.q25, p.q50, p.q75, p.q90];
  const xs = [q[0] - 1.5 * (q[1] - q[0]), ...q], ps = [0, ...QS];
  let m = 0;
  for (let k = 0; k < 5; k++) m += (ps[k + 1] - ps[k]) * (xs[k] + xs[k + 1]) / 2;
  return m + 0.1 * (q[4] + 1.07 * Math.max(0.5, q[4] - q[3]));
}
const rangeMean = (p) => (p.p_play ?? 1) * condMean(p);
function roundToTotal(vals) {
  const total = Math.round(vals.reduce((a, v) => a + v, 0));
  const fl = vals.map(Math.floor);
  let left = total - fl.reduce((a, v) => a + v, 0);
  vals.map((v, i) => [v - fl[i], i]).sort((a, b) => b[0] - a[0]).forEach(([, i]) => { if (left > 0) { fl[i]++; left--; } });
  return { ints: fl, total };
}

// ---------- Optimiser: 1 GK, 1 DEF, 1 MID, 1 FWD + 1 extra outfield player ----------
function validTeam(pool, team) {
  if (team.length !== TEAM_SIZE || new Set(team.map((i) => pool[i].player_slug)).size !== TEAM_SIZE) return false;
  const c = { GK: 0, DEF: 0, MID: 0, FWD: 0 };
  for (const i of team) c[pool[i].pos]++;
  return c.GK === 1 && c.DEF >= 1 && c.MID >= 1 && c.FWD >= 1;
}
// best lineup for additive values: the best of each position, then the best outfield player left
function bestByValue(pool, vals, banned) {
  const pick = [], used = new Set();
  const top = (ok) => {
    let b = -1;
    pool.forEach((p, i) => { if (!(banned && banned.has(i)) && !used.has(p.player_slug) && ok(p) && (b < 0 || vals[i] > vals[b])) b = i; });
    return b;
  };
  for (const pos of POS_ORDER) { const i = top((p) => p.pos === pos); if (i < 0) return null; pick.push(i); used.add(pool[i].player_slug); }
  const x = top((p) => p.pos !== "GK");
  if (x < 0) return null;
  pick.push(x);
  return pick.sort((a, b) => a - b);
}
function candidates(pool, extraBans = null) {
  const found = new Map();
  const add = (t) => { if (t) found.set(t.join(","), t); };
  for (const ban of [null, extraBans]) {
    for (let j = 0; j < 12; j++) {
      const w = -0.6 + (2.6 * j) / 11;
      const vals = pool.map((p) => (p.bonus ?? 1) * (rangeMean(p) + w * (p.q90 - p.q50) * (p.p_play ?? 1)));
      const best = bestByValue(pool, vals, ban);
      add(best);
      if (best) for (const i of best) add(bestByValue(pool, vals, new Set([...(ban || []), i])));
    }
    if (!extraBans) break;
  }
  return [...found.values()];
}
// a card's bonus in a lineup: Sorare adds the captain's bonus to the card's own (+5% card, captain +50% -> +55%)
const effB = (p, capB) => (p.bonus ?? 1) + (p.captain ? capB || 0 : 0);

// chance and average of a lineup, with its best captain (his score counts capB more); returns the captain's index
function evalTeam(sims, team, target, capB, onlyCaps = null, bon = null) {
  let best = null;
  for (const c of capB > 0 ? (onlyCaps || team) : [null]) {
    let hits = 0, sum = 0;
    for (let i = 0; i < N_SIMS; i++) {
      let tot = 0; for (const j of team) tot += sims[j][i];
      if (c != null) tot += capB * sims[c][i] / (bon?.[c] || 1);   // the captain's bonus on his score before his card bonus
      sum += tot; if (tot >= target) hits++;
    }
    const p = hits / N_SIMS, mean = sum / N_SIMS;
    if (!best || p > best.p || (p === best.p && mean > best.mean)) best = { p, mean, cap: c };
  }
  return best;
}
function bestLineup(pool, target, shared = null, capB = 0) {
  if (pool.length < TEAM_SIZE) return null;
  const sims = pool.map((p, i) => shared?.[i] || simulatePlayer(p, N_SIMS));
  const bon = pool.map((p) => p.bonus || 1);
  let best = null;
  for (const team of candidates(pool)) {
    const e = evalTeam(sims, team, target, capB, null, bon);
    if (!best || e.p > best.p || (e.p === best.p && e.mean > best.mean)) best = { team, ...e };
  }
  if (!best) return null;
  // single swaps on the same simulated matchdays, keeping the positions valid (captain: the current one or the newcomer)
  const restSum = new Float64Array(N_SIMS);
  for (let round = 0; round < 8; round++) {
    let improved = false;
    for (const out of [...best.team]) {
      const rest = best.team.filter((i) => i !== out);
      restSum.fill(0);
      for (const j of rest) { const s = sims[j]; for (let i = 0; i < N_SIMS; i++) restSum[i] += s[i]; }
      for (let k = 0; k < pool.length; k++) {
        if (best.team.includes(k)) continue;
        const team = [...rest, k].sort((a, b) => a - b);
        if (!validTeam(pool, team)) continue;
        const s = sims[k];
        for (const c of capB > 0 ? [...new Set([best.cap !== out ? best.cap : null, k].filter((x) => x != null))] : [null]) {
          const cs = c != null ? sims[c] : null, cf = c != null ? capB / bon[c] : 0;
          let hits = 0, sum = 0;
          for (let i = 0; i < N_SIMS; i++) { const tot = restSum[i] + s[i] + (cs ? cf * cs[i] : 0); sum += tot; if (tot >= target) hits++; }
          const p = hits / N_SIMS, mean = sum / N_SIMS;
          if (p > best.p || (p === best.p && mean > best.mean + 0.5)) { best = { team, p, mean, cap: c }; improved = true; break; }
        }
        if (improved) break;
      }
      if (improved) break;
    }
    if (!improved) break;
  }
  Object.assign(best, evalTeam(sims, best.team, target, capB, null, bon));   // the best captain of the final five
  best.sims = sims;
  return best;
}
function lineupChance(team, target, capB = 0) {
  const sims = team.map((p) => simulatePlayer(p, N_SIMS));
  const capIdx = team.findIndex((p) => p.captain);
  const e = evalTeam(sims, team.map((_, i) => i), target, capB, capIdx >= 0 ? [capIdx] : null, team.map((p) => p.bonus || 1));
  return { p: e.p, mean: e.mean, cap: e.cap };
}
function correctedChance(p, target, cal) {
  if (!cal) return p;
  const c = Math.min(Math.max(p, 1e-3), 1 - 1e-3);
  const z = cal.a * Math.log(c / (1 - c)) + cal.b * target / 100 + cal.c;
  return 1 / (1 + Math.exp(-z));
}

// Team: highest chance that the squad's top 3 lineups reach the step target; each player simulated once
function teamPlan(pool, squad, bySlug, fixed = null, capB = 0, current = null) {
  const T = squad.target, N = N_SIMS;
  const raw = new Map(), zeros = new Float64Array(N);
  const rawSim = (slug) => {
    if (!raw.has(slug)) { const t = bySlug.get(slug); raw.set(slug, t ? simulatePlayer({ ...t, bonus: 1 }, N) : zeros); }
    return raw.get(slug);
  };
  for (const r of pool) raw.set(r.player_slug, simulatePlayer({ ...r, bonus: 1 }, N));
  const lineupTotal = (players) => {
    const tot = new Float64Array(N);
    for (const pl of players) { const s = rawSim(pl.slug), b = effB(pl, capB); for (let i = 0; i < N; i++) tot[i] += s[i] * b; }
    return tot;
  };
  const others = squad.lineups.filter((l) => !l.mine).map((l) => ({ ...l, tot: lineupTotal(l.players) }));
  const a1 = new Float64Array(N), a2 = new Float64Array(N), a3 = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    let x = 0, y = 0, z = 0;
    for (const o of others) { const v = o.tot[i]; if (v > x) { z = y; y = x; x = v; } else if (v > y) { z = y; y = v; } else if (v > z) z = v; }
    a1[i] = x; a2[i] = y; a3[i] = z;
  }
  const chanceWith = (M) => { let h = 0; for (let i = 0; i < N; i++) if (a1[i] + a2[i] + a3[i] >= T || (M[i] > a3[i] && a1[i] + a2[i] + M[i] >= T)) h++; return h / N; };
  const theirs = new Set(others.flatMap((o) => o.players.map((p) => p.slug)));
  const banTheirs = new Set(pool.map((p, i) => (theirs.has(p.player_slug) ? i : -1)).filter((i) => i >= 0));
  let best = null;
  // my lineup's total; captain: the card with the highest average
  const capOf = (team) => (capB > 0 ? team.reduce((b, j) => (rangeMean(pool[j]) * pool[j].bonus > rangeMean(pool[b]) * pool[b].bonus ? j : b), team[0]) : null);
  const sumOf = (team) => { const M = new Float64Array(N), c = capOf(team);
    for (const j of team) { const s = raw.get(pool[j].player_slug), b = pool[j].bonus + (j === c ? capB : 0); for (let i = 0; i < N; i++) M[i] += s[i] * b; } return M; };
  if (fixed) {
    const M = new Float64Array(N);
    for (const r of fixed) { if (r.missing) continue; const s = simulatePlayer({ ...r, bonus: 1 }, N), b = effB(r, capB); for (let i = 0; i < N; i++) M[i] += s[i] * b; }
    best = { team: null, p: chanceWith(M), mean: M.reduce((a, b) => a + b, 0) / N, M };
  } else {
    for (const team of candidates(pool, banTheirs)) {
      const M = sumOf(team), p = chanceWith(M), mean = M.reduce((a, b) => a + b, 0) / N;
      if (!best || p > best.p || (p === best.p && mean > best.mean)) best = { team, p, mean, M, cap: capOf(team) };
    }
    // your submitted lineup stays the suggestion unless another is clearly better (over 1 point of chance)
    if (current && current.length === TEAM_SIZE && validTeam(pool, current)) {
      const M = sumOf(current), p = chanceWith(M), mean = M.reduce((a, b) => a + b, 0) / N;
      if (!best || best.p - p <= 0.01) best = { team: [...current].sort((a, b) => a - b), p, mean, M, cap: capOf(current) };
    }
  }
  if (best) {
    let sum = 0;
    for (let i = 0; i < N; i++) sum += a1[i] + a2[i] + a3[i] + Math.max(0, best.M[i] - a3[i]);
    best.teamMean = sum / N;
    for (const o of others) o.mean = o.tot.reduce((a, b) => a + b, 0) / N;
  }
  return { best, others: others.sort((x, y) => (y.mean ?? 0) - (x.mean ?? 0)) };
}

// ---------- Your pool: your cards with a game in the window ----------
function buildPool(cards, bySlug, maxDay) {
  const best = new Map(), notes = [];
  for (const c of cards) {
    const a = c?.anyPlayer, bonus = c?.skinEdition?.bonus;
    if (!a?.slug || bonus == null) continue;   // only cards with an Arcade edition bonus
    const t = bySlug.get(a.slug);
    if (!t || t.day > maxDay || t.started || t.out || t.lineup === "out") continue;
    if (MANUAL_OUT.includes(a.displayName)) continue;
    if (t.suspended) { notes.push(`${a.displayName}: suspended`); continue; }
    const pos = POS_OF[c.positionTyped] || t.position;
    if (!POS_ORDER.includes(pos)) continue;
    const row = { ...t, pos, name: a.displayName, card_slug: c.slug || null, picture: c.pictureUrl || null,
      avg15: a.averageScore ?? null, stars: c.gameplayTierStars ?? null, bonus, edition: c.skinEdition.variantName || "" };
    const cur = best.get(a.slug);
    if (!cur || bonus > cur.bonus) best.set(a.slug, row);
  }
  return { pool: [...best.values()], notes };
}

// ---------- Main ----------
const t0 = Date.now();
const missingKeys = ["sorare_email", "sorare_password", "sorare_api_key"].filter((k) => !Keychain.contains(k));
let token = null;
try {
  if (missingKeys.length) throw new Error(`missing in Keychain: ${missingKeys.join(", ")} (run the NBA setup script first)`);
  token = await getToken();
} catch (e) {
  const a = new Alert();
  a.title = "Football Arcade: can't sign in";
  a.message = e.message;
  a.addAction("OK");
  await a.presentAlert();
  Script.complete();
  return;
}
HEADERS = { "Content-Type": "application/json", "APIKEY": Keychain.get("sorare_api_key"), "Authorization": `Bearer ${token}`, "JWT-AUD": AUD };

const lisbon = (d, opts) => new Date(d).toLocaleString("pt-PT", { timeZone: "Europe/Lisbon", ...opts });
const kickLabel = (p) => {
  if (!p.kickoff) return "";
  const hm = lisbon(p.kickoff, { hour: "2-digit", minute: "2-digit" });
  return p.day === 0 ? hm : `tmrw ${hm}`;
};
let RUN_LINES = [];

async function run(startPage, existingWv) {
  const t0 = Date.now();
  let [cards, board, data, background, squad, submitted, daily, updated] = await Promise.all(
    [fetchCards(), fetchBoard(), fetchData(), fetchBackground(), fetchSquad(), fetchSubmitted(), fetchDailyPick(), existingWv ? null : UPDATE]);
  const [arcBench, squadBench] = await Promise.all([fetchBench("CAREER", submitted?.lineupId || null), fetchBench("SQUAD", squad?.myLineupId || null)]);
  // the cards already in your lineups can always go back in
  for (const [bench, rows] of [[arcBench, submitted || []], [squadBench, squad?.mySub || []]]) {
    if (!bench?.size) continue;
    for (const r of rows) if (r.slug && !bench.has(r.slug)) bench.set(r.slug, { benchId: null, cardSlug: null, bonus: r.bonus, games: [] });
  }
  const [capArc, capSq] = await Promise.all([fetchCaptainBonus("CAREER"), fetchCaptainBonus("SQUAD")]);
  const CAP_A = capArc ?? 0, CAP_S = capSq ?? 0;
  const cardBonus = (rows, cap) => { for (const r of rows || []) if (r.captain && cap > 0 && r.bonus - cap >= 0.999) r.bonus = Math.round((r.bonus - cap) * 1000) / 1000; };
  cardBonus(submitted, CAP_A);
  if (squad) { cardBonus(squad.mySub, CAP_S); for (const l of squad.lineups) cardBonus(l.players, CAP_S); }
  if (updated === "installed" && (await offerRestart()) === "restart") return "restart";
  const dailyPick = daily?.pick || null, dailyTask = daily?.task || null;

  // last matchday's Squad step: missed -> retry (back to step 1); cleared -> claim the pack in the app
  if (squad?.state === "FAILED" && squad.acknowledged !== true && squad.stepId) {
    try { await retrySquadStep(squad.stepId); squad = (await fetchSquad()) || squad; if (squad.state === "FAILED") squad.retryNote = "Missed last matchday: tap Retry in the Sorare app"; }
    catch (e) { squad.retryNote = "Missed last matchday: tap Retry in the Sorare app"; }
  }
  const squadClaim = squad?.state === "CLAIMABLE";

  // lineups announced for games kicking off in the next 90 minutes (the file may be up to 30 minutes behind)
  {
    const soon = new Set((data.players || []).filter((p) => { const ko = new Date(p.kickoff).getTime();
      return ko > Date.now() && ko - Date.now() < 90 * 60e3 && p.lineup == null; }).map((p) => p.game_id));
    const lu = soon.size ? await fetchLineups(soon) : new Map();
    for (const p of data.players || []) {
      const l = lu.get(String(p.game_id).split(":").pop());
      if (l && l.teams.has(p.team)) applyLineup(p, l.roles.get(p.player_slug) || "out");
    }
    data.lineupsLive = lu.size;
    // Sorare's start odds for your own players' games (today and tomorrow, not started, lineup not out yet)
    const mine = new Set(cards.map((c) => c?.anyPlayer?.slug).filter(Boolean));
    const oddsGames = new Set((data.players || []).filter((p) => mine.has(p.player_slug) && !p.lineup && new Date(p.kickoff).getTime() > Date.now()).map((p) => p.game_id));
    const odds = oddsGames.size ? await fetchOdds(oddsGames, mine) : new Map();
    for (const p of data.players || []) { const o = odds.get(p.player_slug); if (o && mine.has(p.player_slug)) applyOdds(p, o); }
    data.oddsRead = odds.size;
  }
  // every player in the window, with the matchday he plays on (0 = today's, 1 = tomorrow's; 07:00 to 07:00 UTC)
  const md0 = data.matchdays?.[0] ? new Date(data.matchdays[0]).getTime() : Date.now();
  const bySlug = new Map();
  for (const p of data.players || []) {
    const ko = new Date(p.kickoff).getTime();
    const row = { ...p, day: ko < md0 + 86400e3 ? 0 : 1, started: p.started || Date.now() >= ko, pos: p.position };
    const cur = bySlug.get(p.player_slug);
    // a player in two games of the window: the first one not yet started
    if (!cur || (cur.started && !row.started) || (!cur.started === !row.started && ko < new Date(cur.kickoff).getTime())) bySlug.set(p.player_slug, row);
  }
  const allBySlug = new Map(bySlug);
  // only the games the current set counts (asked of Sorare with your login; else the file's own flags)
  const setGames = await fetchSetGames(new Date(md0).toISOString());
  const anySet = (data.players || []).some((p) => p.in_set);
  if (setGames) { for (const [k, v] of bySlug) if (!setGames.has(String(v.game_id).split(":").pop())) bySlug.delete(k); }
  else if (anySet) for (const [k, v] of bySlug) if (!v.in_set) bySlug.delete(k);

  const ageMin = data.generated ? Math.round((Date.now() - new Date(data.generated).getTime()) / 60000) : null;
  let warn = !data.ok ? (data.note || "No ranges yet") : ageMin > STALE_AFTER_MIN ? `football.json is ${ageMin} min old` : "";

  // which step
  let step, target, boardLine;
  const nSteps = board?.steps?.length || null;
  if (board) {
    const st = board.myCurrentStep;
    step = (st.level ?? 0) + 1; target = FORCE_STEP && board.steps?.[FORCE_STEP - 1] ? board.steps[FORCE_STEP - 1].target : st.target;
    if (FORCE_STEP) step = FORCE_STEP;
    boardLine = `Step ${step}${nSteps ? ` of ${nSteps}` : ""} · ${target} pts · ${st.remainingLineupsCount ?? "?"} of ${st.maxLineupsCount ?? 4} lives`;
    if (st.state === "LINEUP_SET" || st.state === "LIVE") boardLine += " · lineup already set";
  } else {
    step = null; target = null; boardLine = "No Arcade board open right now";
  }

  const rowOf = (a) => {
    const t = bySlug.get(a.slug) || (data.players || []).find((p) => p.player_slug === a.slug);
    return t ? { ...t, pos: t.pos || t.position, name: a.name, bonus: a.bonus, captain: !!a.captain, picture: a.picture, lv: a.live, day: t.day ?? 0 }
      : { player_slug: a.slug, name: a.name, bonus: a.bonus, picture: a.picture, lv: a.live, missing: true, captain: !!a.captain,
          pos: a.pos || POS_OF[cards.find((c) => c?.anyPlayer?.slug === a.slug)?.positionTyped] || null,
          // a game outside the file's window (e.g. yesterday's): its teams come from Sorare's live data
          team_code: a.live?.home || null, opp_code: a.live?.away || null, is_home: true };
  };
  const subRows = (submitted || []).map(rowOf);
  const subLocked = subRows.length > 0 && (!!submitted?.live || board?.myCurrentStep?.state === "LIVE" ||
    subRows.some((r) => (!r.missing && r.started) || (r.lv && r.lv.state !== "pre")));

  // the step's bench is Sorare's own list of usable cards and the games they'd score in: when it has the games,
  // it decides who plays today or tomorrow (the range comes from football.json for that game, or his next one)
  const plainId = (id) => String(id || "").split(":").pop();
  const benchMap = (bench) => {
    if (!bench?.size || !bench.withGames) return null;
    const m = new Map();
    for (const [slug, b] of bench) {
      const g = [...b.games].filter((x) => x.date).sort((x, y) => new Date(x.date) - new Date(y.date))
        .find((x) => new Date(x.date).getTime() > Date.now() - 3 * 3600e3) || b.games[0];
      if (!g) continue;
      const rows = (data.players || []).filter((p) => p.player_slug === slug);
      const row = rows.find((p) => plainId(p.game_id) === plainId(g.id)) || allBySlug.get(slug);
      if (!row) continue;
      const ko = g.date ? new Date(g.date).getTime() : new Date(row.kickoff).getTime();
      m.set(slug, { ...row, pos: row.pos || row.position, game_id: g.id, kickoff: new Date(ko).toISOString(),
        day: ko < md0 + 86400e3 ? 0 : ko < md0 + 2 * 86400e3 ? 1 : 2, started: Date.now() >= ko });
    }
    return m.size ? m : null;
  };
  const arcMap = benchMap(arcBench), sqMap = benchMap(squadBench);
  const onBench = (bench) => (r) => !bench?.size || bench.has(r.player_slug);
  const today = buildPool(cards, arcMap || bySlug, 0), both = buildPool(cards, arcMap || bySlug, 1);
  const pool = today.pool.filter(onBench(arcBench));
  both.pool = both.pool.filter(onBench(arcBench));
  const teamPool = buildPool(cards, sqMap || bySlug, 0).pool.filter(onBench(squadBench));
  const pool2 = [...pool, ...both.pool.filter((r) => r.day === 1 && !pool.some((x) => x.player_slug === r.player_slug))];
  let result = null, chance = null, result2 = null, chance2 = null, submittedTeam = null;
  const cal = data.calibration || null;
  if (target != null) {
    if (subLocked) {
      submittedTeam = subRows;
      const known = subRows.filter((r) => !r.missing);
      const r = lineupChance(known, target, CAP_A);
      result = { team: known.map((_, i) => i), p: r.p, mean: r.mean, cap: r.cap };
      chance = correctedChance(r.p, target, cal);
      boardLine += " · games under way";
    } else {
      result = bestLineup(pool, target, null, CAP_A);
      if (result) chance = correctedChance(result.p, target, cal);
    }
    if (pool2.length > pool.length) {
      const shared = !subLocked ? result?.sims : null;
      result2 = bestLineup(pool2, target, shared, CAP_A);
      if (result2) chance2 = correctedChance(result2.p, target, cal);
    }
  }
  let resultFree = null, chanceFree = null;
  if (subLocked && target != null) { resultFree = bestLineup(pool, target, null, CAP_A); if (resultFree) chanceFree = correctedChance(resultFree.p, target, cal); }

  // ---------- Daily pick: the player most likely to make a decisive action, among today's matchday ----------
  // which chance to use: the task's actions if they're only goals and assists, else any decisive action Sorare counts
  const taskStats = (dailyTask?.stats || []).map(String);
  const gaOnly = taskStats.length > 0 && taskStats.every((s) => /goal|assist/i.test(s) && !/conceded|own/i.test(s));
  const pickChanceOf = (r) => (r ? (gaOnly ? r.p_goal_assist : r.p_decisive) ?? null : null);
  // the football picker only takes players whose card you own
  const ownedSlugs = new Set(cards.map((c) => c?.anyPlayer?.slug).filter(Boolean));
  const pickPool = [...bySlug.values()].filter((r) => r.day === 0 && !r.started && !r.suspended && !r.out && r.lineup !== "out" &&
    pickChanceOf(r) != null && ownedSlugs.has(r.player_slug));
  const cardPic = new Map(cards.filter((c) => c?.anyPlayer?.slug && c.pictureUrl).map((c) => [c.anyPlayer.slug, c.pictureUrl]));
  let picker = [...pickPool].sort((a, b) => pickChanceOf(b) - pickChanceOf(a) || b.p_start - a.p_start)[0] || null;
  if (picker) picker = { ...picker, picture: cardPic.get(picker.player_slug) || null };
  let pickLocked = false;
  if (dailyPick) {
    const t = bySlug.get(dailyPick.slug) || (data.players || []).find((p) => p.player_slug === dailyPick.slug);
    pickLocked = dailyPick.locked || (dailyPick.gameStatus && dailyPick.gameStatus !== "scheduled") || !!t?.started;
    if (pickLocked) picker = { ...(t || {}), player_slug: dailyPick.slug, name: dailyPick.name, picture: dailyPick.picture || cardPic.get(dailyPick.slug) || null };
  }
  const pickChance = pickChanceOf(picker);
  const altBest = picker ? [...pickPool].filter((r) => r.player_slug !== picker.player_slug).sort((a, b) => pickChanceOf(b) - pickChanceOf(a))[0] : null;

  // ---------- Team ----------
  const myTeamRows = (squad?.mySub || []).map(rowOf);
  const myTeamStarted = myTeamRows.some((r) => (!r.missing && r.started) || (r.lv && r.lv.state !== "pre")) || !!squad?.mySub?.live;
  const plan = squad && !squadClaim && !squad.retryNote && squad.play !== false && (myTeamStarted || teamPool.length >= TEAM_SIZE)
    ? teamPlan(teamPool, squad, bySlug, myTeamStarted ? myTeamRows : null, CAP_S,
        (squad?.mySub || []).map((r) => teamPool.findIndex((x) => x.player_slug === r.slug)).filter((i) => i >= 0)) : null;
  const teamCards = slotOrdered(myTeamStarted ? myTeamRows : plan?.best?.team
    ? plan.best.team.map((i) => ({ ...teamPool[i], captain: i === plan.best.cap || (plan.best.cap == null && i === plan.best.team[0]), capB: CAP_S })) : []);
  const arcKey = (rows) => rows.map((r) => `${r.player_slug || r.slug}${r.captain ? "*" : ""}`).sort().join(",");
  const teamSame = !!squad?.mySub && !!plan?.best?.team && arcKey(squad.mySub) === arcKey(teamCards);
  const showTeamSubmit = squad?.play === true && !!plan?.best?.team && !myTeamStarted && !teamSame && !!squad.stepId;

  // ---------- Live ----------
  const LIVE_N = 4000;
  const baseCache = new Map();
  const baseSim = (slug) => {
    if (!baseCache.has(slug)) { const t = bySlug.get(slug) || (data.players || []).find((p) => p.player_slug === slug); baseCache.set(slug, t ? simulatePlayer({ ...t, bonus: 1, p_play: 1 }, LIVE_N) : null); }
    return baseCache.get(slug);
  };
  // his final score: not started -> his whole range (with the chance he doesn't play); live -> the score so
  // far moving toward a draw from his range as the game runs out; final -> fixed
  const lineupLive = (players, capB = 0) => {
    const sims = new Float64Array(LIVE_N);
    let now = 0;
    for (const pl of players || []) {
      const lv = pl.live, sc = lv ? lv.score : 0;
      now += sc;
      if (!lv || lv.state === "pre") {
        const t = bySlug.get(pl.slug);
        const s = t ? simulatePlayer({ ...t, bonus: effB(pl, capB) }, LIVE_N) : null;
        if (s) for (let i = 0; i < LIVE_N; i++) sims[i] += s[i];
        continue;
      }
      const share = shareLeft(lv), base = baseSim(pl.slug);
      const eb = effB(pl, capB);
      for (let i = 0; i < LIVE_N; i++) sims[i] += share > 0 && base && sc > 0 ? (1 - share) * sc + share * Math.max(sc * 0.6, base[i] * eb) : sc;
    }
    let m = 0; for (let i = 0; i < LIVE_N; i++) m += sims[i];
    return { now, sims, mean: m / LIVE_N };
  };
  const shareAbove = (sims, need) => { let h = 0; for (let i = 0; i < sims.length; i++) if (sims[i] >= need) h++; return h / sims.length; };
  const arcadeLive = subLocked && target != null ? lineupLive(submitted, CAP_A) : null;
  if (arcadeLive) arcadeLive.p = shareAbove(arcadeLive.sims, target);

  // ---------- Output ----------
  const pct = (x) => `${Math.round(x * 100)}%`;
  const slotOrder = (rows) => {   // FWD + extra on top, then MID, DEF, GK
    const byPos = (pos) => rows.filter((r) => (r.pos || r.position) === pos).sort((a, b) => rangeMean(b) * b.bonus - rangeMean(a) * a.bonus);
    const g = byPos("GK"), d = byPos("DEF"), m = byPos("MID"), f = byPos("FWD");
    const main = [g[0], d[0], m[0], f[0]].filter(Boolean);
    const extra = rows.filter((r) => !main.includes(r));
    return [[f[0], ...extra].filter(Boolean), [d[0], g[0], m[0]].filter(Boolean)];
  };
  const team = submittedTeam ? submittedTeam.filter((r) => arcadeLive || !r.missing).map((r) => ({ ...r, capB: CAP_A }))
    : result ? result.team.map((i) => ({ ...pool[i], captain: CAP_A > 0 && i === result.cap, capB: CAP_A })) : [];
  const shownAvg = new Map();
  let expected = result ? Math.round(result.mean) : null;
  const avgRows = team.filter((p) => !p.missing && p.q10 != null);
  if (result && avgRows.length) {
    const r = roundToTotal(avgRows.map((p) => rangeMean(p) * effB(p, CAP_A)));
    avgRows.forEach((p, i) => shownAvg.set(p, r.ints[i]));
    if (avgRows.length === team.length) expected = r.total;
  }
  const sign = (e, t) => (e > t ? ">" : e < t ? "<" : "=");
  const lines = [boardLine];
  if (result) {
    lines.push(`Chance of clearing ${target}: ${pct(chance)} · expected ${expected}`);
    for (const p of team) lines.push(`${p.pos || p.position} ${p.name} (${p.team_code || ""} v ${p.opp_code || ""}) · avg ${shownAvg.get(p) ?? Math.round(rangeMean(p) * p.bonus)} · plays ${pct(p.p_play ?? 1)}`);
  } else if (target != null) lines.push(`No valid lineup (${pool.length} of your players in today's matchday)`);
  if (picker) lines.push(`Daily pick: ${picker.name}${pickChance != null ? ` · ${pct(pickChance)} decisive` : ""}`);
  if (warn) lines.push("⚠ " + warn);
  const games0 = new Set([...bySlug.values()].filter((p) => p.day === 0).map((p) => p.game_id)).size;
  const games1 = new Set([...bySlug.values()].filter((p) => p.day === 1).map((p) => p.game_id)).size;
  const started0 = new Set([...bySlug.values()].filter((p) => p.day === 0 && p.started).map((p) => p.game_id)).size;
  const info = `${games0} games today${started0 ? ` (${started0 >= games0 ? "all" : started0} started)` : ""} · ${games1} tomorrow · ranges ${ageMin ?? "?"} min old · captain ${capArc != null ? `+${Math.round(capArc * 100)}%` : "bonus not found"}${(() => { const n = new Set((data.players || []).filter((p) => p.lineup).map((p) => p.game_id)).size; return n ? ` · lineups out for ${n} game${n > 1 ? "s" : ""}` : ""; })()} · Sorare start odds for ${data.oddsRead || 0} of your players · ${((Date.now() - t0) / 1000).toFixed(1)}s · v${SCRIPT_VERSION.slice(4, 8)}.${SCRIPT_VERSION.slice(9)}`;
  console.log(lines.join("\n") + "\n" + info);
  RUN_LINES = lines;
  if (!config.runsInApp) return;

  const esc = (x) => String(x ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const gameState = (lv) => lv.state === "dnp" ? "DNP" : lv.state === "final" ? "FT" : lv.half ? "HT" : `${lv.minute || 0}'`;
  const liveBits = (p) => {
    const lv = p.lv;
    if (!lv || lv.state === "pre") return "";
    const pace = p.missing ? null : condMean(p) * p.bonus;
    const cls = pace == null || lv.state === "dnp" ? "" : lv.score >= pace * (lv.state === "final" ? 1 : 0.85) ? " up" : " down";
    return `<div class="mid${cls}">${Math.round(lv.score)}</div><div class="range"><span class="gs${lv.state === "live" ? " on" : ""}">${gameState(lv)}</span></div>`;
  };
  const REG = [];
  const card = (p, ctx = "mate") => {
    const id = REG.push({ p, ctx }) - 1;
    const isHome = p.is_home !== false;
    const [first, second] = isHome ? [p.team_code, p.opp_code] : [p.opp_code, p.team_code];
    const tm = (code, own) => `<span class="${own ? "own" : "opp"}">${esc(code || "?")}</span>`;
    const pic = p.picture ? `<img src="${esc(p.picture)}" alt="">` : `<div class="noimg">${esc(p.name)}</div>`;
    const playLine = p.missing ? "" : p.lineup === "start" ? `<div class="xi">in the XI ✓</div>`
      : p.lineup === "bench" ? `<div class="inj">bench · on ${pct(p.p_play ?? 0)}</div>`
      : p.injury ? `<div class="inj">${esc(p.injury)}</div>`
      : (p.p_play ?? 1) < 0.85 ? `<div class="inj">plays ${pct(p.p_play)}</div>` : "";
    return `<div class="card" onclick="pp(${id})">${pic}
      <div class="badge">
        <div class="top">${p.captain ? `<span class="cap">C</span>` : ""}<span class="pos">${esc(p.pos || p.position || "")}</span>${p.bonus > 1 ? `<span class="bonus">+${Math.round((p.bonus - 1) * 100)}%</span>` : ""}</div>
        <div class="teams">${tm(first, isHome)}<span class="v">v</span>${tm(second, !isHome)}</div>
        ${liveBits(p) || `<div class="mid">${p.missing ? "–" : p.avgShow ?? (ctx === "arcade" ? shownAvg.get(p) : null) ?? Math.round(rangeMean(p) * effB(p, p.capB))}</div>
        <div class="range">${p.missing ? "no range" : `${Math.round(p.q10 * effB(p, p.capB))}–${Math.round(p.q90 * effB(p, p.capB))}`}</div>
        ${(!p.lv || p.lv.state === "pre") && p.kickoff ? `<div class="tip">${esc(kickLabel(p))}</div>` : ""}${playLine}`}
      </div></div>`;
  };
  const box = (inner, style = "") => `<div class="pbox" style="${style}">${inner}</div>`;
  const stat = (n, l, color = "") => `<div><div class="pn"${color ? ` style="color:${color}"` : ""}>${n}</div><div class="pl">${esc(l)}</div></div>`;
  const bar = (lo, hi, mid, scaleMax) => {
    const pc = (x) => Math.max(0, Math.min(100, (100 * x) / scaleMax)), w = (x) => `${pc(x).toFixed(1)}%`, at = (x) => `${Math.max(7, Math.min(93, pc(x))).toFixed(1)}%`;
    return `<div class="pbar"><span class="plab" style="top:0;left:${at(mid)}"><b>${Math.round(mid)}</b> mid</span>
      <div class="pbar-track"></div><div class="pbar-band" style="left:${w(lo)};width:calc(${w(hi)} - ${w(lo)})"></div>
      <div class="pbar-mid" style="left:${w(mid)}"></div>
      <span class="plab" style="top:42px;left:${at(lo)}">${Math.round(lo)} low</span><span class="plab" style="top:42px;left:${at(hi)}">${Math.round(hi)} high</span></div>`;
  };
  // his value to the Arcade lineup: chance with him vs the best card that could take his place
  function bestSwap(e) {
    const v = arcViews[e.p.view || 0];
    const res = v?.res, pl = v?.pool;
    if (!res?.team || !pl) return null;
    const j = res.team.find((i) => pl[i].player_slug === e.p.player_slug);
    if (j == null) return null;
    const rest = res.team.filter((i) => i !== j);
    const sim = (i) => res.sims?.[i] || simulatePlayer(pl[i], N_SIMS);
    const base = new Float64Array(N_SIMS);
    for (const i of rest) { const s = sim(i); for (let k = 0; k < N_SIMS; k++) base[k] += s[k]; }
    const chanceWith = (i) => { const s = sim(i); let h = 0; for (let k = 0; k < N_SIMS; k++) if (base[k] + s[k] >= target) h++; return correctedChance(h / N_SIMS, target, cal); };
    const withHim = chanceWith(j);
    let best = null;
    pl.forEach((r, i) => { if (res.team.includes(i) || !validTeam(pl, [...rest, i])) return; const c = chanceWith(i); if (!best || c > best.c) best = { name: r.name, c }; });
    return { withHim, swap: best };
  }
  function panelHtml(e) {
    const p = e.p, b = p.bonus ?? 1, lv = p.lv, live = lv && lv.state !== "pre";
    const isHome = p.is_home !== false;
    let h = `<div class="phead">${p.picture ? `<img src="${esc(p.picture)}" alt="">` : `<div class="pimg">${esc((p.name || "?").split(" ").map((w) => w[0]).join("").slice(0, 2))}</div>`}
      <div class="pwho"><h2>${esc(p.name || "")}</h2>
        <div class="psub">${esc(p.pos || p.position || "")} · <b>${esc(p.team_name || p.team_code || "")}</b> ${isHome ? "v" : "at"} ${esc(p.opp_name || p.opp_code || "")}</div>
        <div class="psub">${live ? `<span class="gs on">${gameState(lv)}</span>${lv.homeScore != null ? ` · ${lv.homeScore}–${lv.awayScore}` : ""}` : p.kickoff ? `${p.day === 0 ? "Today" : "Tomorrow"} ${lisbon(p.kickoff, { hour: "2-digit", minute: "2-digit" })} · ${esc(p.competition || "")}` : ""}</div>
        <div class="psub" style="color:#ffd54a;font-weight:700">${b > 1 ? `+${Math.round((b - 1) * 100)}% card` : ""}${p.injury ? ` <span style="color:#ffb84a">· ${esc(p.injury)}</span>` : ""}</div></div></div>`;
    if (p.q50 == null) return h + box(`<div class="pl">No range for him in this matchday</div>`);
    if (!live) {
      const top = p.q90 * b * 1.15;
      h += box(`<div class="prow"><span>His score if he plays</span><span>average ${Math.round(condMean(p) * b)}</span></div>${bar(p.q10 * b, p.q90 * b, p.q50 * b, top)}
        <div class="pl" style="margin-top:4px;font-size:11px">${p.model === "full" ? "Our model (top-4 leagues history + Sorare's projection)" : "From Sorare's projection (no history for his league here)"}${b > 1 ? `, with your +${Math.round((b - 1) * 100)}% card` : ""}</div>`);
      h += box(`${p.lineup ? `<div class="pl" style="margin-bottom:6px;color:${p.lineup === "start" ? "#7CFC9A" : "#ffb84a"}">${p.lineup === "start" ? "In the announced starting XI" : p.lineup === "bench" ? "On the bench in the announced lineup" : "Not in the announced squad"}</div>` : ""}
        <div class="pgrid c3">${stat(pct(p.p_start ?? 0), "starts")}${stat(pct(p.p_play ?? 0), "plays")}${stat(Math.round(rangeMean(p) * b), "expected")}</div>
        ${p.odds_start != null ? `<div class="pl" style="margin-top:6px">Sorare's start odds: ${pct(p.odds_start)}</div>` : ""}`);
      h += box(`<div class="pl" style="margin-bottom:6px">Who expects what</div>
        <div class="pgrid c3">${stat(p.sorare_proj != null ? Math.round(p.sorare_proj) : "–", "Sorare")}${stat(p.l5 != null ? Math.round(p.l5) : "–", "last 5 played")}${stat(p.l15 != null ? Math.round(p.l15) : p.avg15 != null ? Math.round(p.avg15) : "–", "last 15 played")}</div>`);
      h += box(`<div class="pgrid c2">${stat(pct(p.p_decisive ?? 0), "decisive action")}${stat(pct(p.p_goal_assist ?? 0), "goal or assist")}</div>`);
      if (e.ctx === "arcade" && !subLocked) h += box(`<div class="pl">His value to your Arcade lineup</div><div id="pv" class="pv">Working out the best swap…</div>`, "border:1px solid rgba(124,252,154,.35);background:rgba(124,252,154,.08)");
      if (e.ctx === "pick" && !pickLocked) h += box(`<div class="pl">Daily pick</div><div class="pv">${pct(pickChanceOf(p) ?? 0)}${altBest && altBest.player_slug !== p.player_slug ? ` · best alternative ${esc(altBest.name)} ${pct(pickChanceOf(altBest))}` : ""}</div>`, "border:1px solid rgba(124,252,154,.35);background:rgba(124,252,154,.08)");
      return h;
    }
    h += `<div class="pgrid c3">${box(stat(Math.round(lv.score), "now"), "text-align:center;padding:10px 4px")}${box(stat(gameState(lv), "minute"), "text-align:center;padding:10px 4px")}${box(stat(Math.round(condMean(p) * b), "average if he plays"), "text-align:center;padding:10px 4px")}</div>`;
    return h;
  }

  // ---------- Arcade views: Live (when your lineup is locked) / Today / + Tomorrow ----------
  const cwFor = (extra) => (extra ? `min(31vw, 124px, calc((100vh - ${(warn ? 416 : 388) + extra}px) * 0.31))` : "");
  const arcViews = [];
  const mkView = (kind, res, pl, ch) => {
    const key = arcViews.length;
    let rows, sugg = null, exp = null, same = false, showSub = false;
    if (kind === "live") rows = slotOrder(team);
    else if (res) {
      sugg = res.team.map((i) => ({ ...pl[i], captain: CAP_A > 0 ? i === res.cap : false }));
      if (!sugg.some((p) => p.captain)) sugg[sugg.map((p) => rangeMean(p) * p.bonus).reduce((b, v, i, a) => (v > a[b] ? i : b), 0)].captain = true;
      const r = roundToTotal(sugg.map((p) => rangeMean(p) * effB(p, CAP_A)));
      const t2 = sugg.map((p, i) => ({ ...p, view: key, avgShow: r.ints[i], capB: CAP_A }));
      rows = slotOrder(t2); exp = r.total;
      same = !!submitted?.length && arcKey(sugg) === arcKey(submitted);
      showSub = !subLocked && !same && !!board?.myCurrentStep?.id && sugg.every((p) => p.card_slug) &&
        !/^(LIVE|DONE|COMPLETED|FAILED|LOST|WON)$/.test(board.myCurrentStep.state || "");
    } else rows = [];
    arcViews.push({ key, kind, res, pool: pl, chance: ch, expected: exp, rows, sugg, same, showSub });
  };
  if (arcadeLive) { mkView("live", result, null, arcadeLive.p); if (resultFree) mkView("today", resultFree, pool, chanceFree); }
  else mkView("today", result, pool, chance);
  if (result2) mkView("tomorrow", result2, pool2, chance2);
  const viewLabel = (w) => (w.kind === "live" ? "Live" : w.kind === "today" ? "Today" : "+ Tomorrow") + (w.chance != null ? ` · ${pct(w.chance)}` : "");
  const tallRows = [0, 1].map((r) => arcViews.some((v) => (v.rows[r] || []).some((p) => p.injury || p.lineup || (p.p_play ?? 1) < 0.85)));
  const viewExtra = (v) => 22 * tallRows.filter(Boolean).length + (arcViews.some((x) => x.kind === "live") ? 30 : 0) +
    (v.sugg && !subLocked ? 26 : 0) + (v.showSub ? 48 : 0) + (arcViews.length > 1 ? 40 : 0) - 18;
  const arcCw = () => cwFor(Math.max(0, ...arcViews.map(viewExtra)));
  const liveHead = (now, proj, tgt, label) => {
    const scale = Math.max(tgt, proj, now) * 1.08, w = (x) => `${Math.min(100, (100 * x) / scale).toFixed(1)}%`;
    return `<div class="cmp live"><div><div class="n">${Math.round(now)}</div><div class="l">${label}</div></div>
      <div><div class="n" style="color:${proj >= tgt ? "#7CFC9A" : "#ff8a8a"}">${Math.round(proj)}</div><div class="l">projected</div></div>
      <div><div class="n">${tgt}</div><div class="l">target</div></div></div>
      <div class="bar"><div class="ghost" style="width:${w(proj)}"></div><div class="fill" style="width:${w(now)}"></div><div class="tick" style="left:${w(tgt)}"></div></div>`;
  };
  const arcBody = (v) => `<div class="chance lineup">${target == null ? "Arcade" : v.kind === "live" ? `Live · chance ${pct(arcadeLive.p)}` : v.res ? `Chance of clearing: ${pct(v.chance)}` : "No lineup"}</div>
    <div class="board">${esc(boardLine).replace(" · lineup already set", "<br>lineup already set")}</div>
    ${arcViews.length > 1 ? `<div class="seg">${arcViews.map((w) => `<button type="button" class="${w.key === v.key ? "on" : ""}" onclick="av(${w.key})">${viewLabel(w)}</button>`).join("")}</div>` : ""}
    ${v.kind === "live" ? liveHead(arcadeLive.now, arcadeLive.mean, target, "now") : v.res ? `<div class="cmp">
      <div><div class="n">${v.expected}</div><div class="l">expected</div></div><div class="s" style="color:${v.expected > target ? "#7CFC9A" : "#ff8a8a"}">${sign(v.expected, target)}</div>
      <div><div class="n">${target}</div><div class="l">target</div></div></div>` : ""}
    ${v.rows.map((r, i) => `<div class="row${tallRows[i] ? " tallrow" : ""}">${r.map((c) => card(c, "arcade")).join("")}</div>`).join("")}
    ${!v.rows.length && target != null ? `<div class="crit">${v.kind === "today" ? (() => {
      const miss = POS_ORDER.filter((x) => !pool.some((r) => r.pos === x));
      const bt = arcMap ? [...arcMap.values()].filter((r) => r.day === 0 && !r.started).length : null;
      const cut = today.pool.length - pool.length;
      return `Today's matchday: ${pool.length} of your players${miss.length ? `, no ${miss.join(", no ")}` : ""}. Try + Tomorrow` +
        `<br><span style="font-size:11px">Sorare's bench: ${arcBench?.size ?? "not readable"}${arcBench?.size ? ` cards${bt != null ? `, ${bt} with a game still to play today` : ""}${cut > 0 ? ` · it leaves out ${today.pool.filter((r) => !pool.includes(r)).map((r) => esc(r.name)).join(", ")}` : ""}` : ""}</span>`; })() : "No lineup"}</div>` : ""}
    ${target == null ? `<div class="crit">The next Arcade board isn't open yet</div>` : ""}
    ${v.sugg && !subLocked ? `<div class="crit" id="curarc${v.key}">${v.same ? "This is your current lineup ✓" : submitted?.length ? "Your current lineup is different" : "No lineup submitted yet"}</div>` : ""}
    ${v.showSub ? `<a class="swap" id="arcsub${v.key}" href="sorare-action://arcade?v=${v.key}">${submitted?.length ? "Replace my lineup with this one" : "Submit this lineup"}</a>` : ""}
    ${warn ? `<div class="warn">⚠ ${esc(warn)}</div>` : ""}
    <div class="foot">${esc(info)}</div>`;

  const mateRow = (o, k, num) => `<div class="mate${o.me ? " me" : ""}" onclick="tog(${k})"><span class="who">${esc(o.user)}</span><span class="num">${num}</span></div>
    <div class="mate-team" id="mt${k}"><div class="row sm">${(o.players || []).map((pl) => card({ ...rowOf(pl), capB: CAP_S }, "mate")).join("")}</div></div>`;
  const matesList = (mine) => [...(plan?.others || []), ...(mine?.length ? [{ user: squad.me, me: true, players: mine,
      mean: mine.reduce((a, pl) => { const r = rowOf(pl); return a + (r.missing ? 0 : rangeMean(r) * effB(r, CAP_S)); }, 0) }] : [])]
    .sort((x, y) => (y.mean ?? 0) - (x.mean ?? 0)).map((o, k) => mateRow(o, k, `expected ${Math.round(o.mean ?? 0)}`)).join("");
  const teamPage = !squad ? "" : `<div class="page">
    <div class="chance">${squadClaim || squad.retryNote || squad.play === false ? "Team" : `Team: ${plan?.best ? pct(plan.best.p) : "–"}`}</div>
    <div class="board">${esc(squad.title)} · Step ${squad.level + 1} · ${squad.target} pts${squadClaim || squad.retryNote ? "" : ` · ${squad.lineups.length} lineups in`}</div>
    ${squad.play == null || squadClaim || squad.retryNote ? "" : `<div class="call ${squad.play ? "play" : "skip"}">${squad.play ? "PLAY" : "SKIP"}</div>`}
    ${squadClaim ? `<div class="claimbox"><div class="claim-t">Claim your pack!</div><div class="claim-s">The squad cleared step ${squad.level + 1} (${squad.target} pts). Claim it in the Sorare app.</div></div>`
    : squad.retryNote ? `<div class="claimbox miss"><div class="claim-t">${esc(squad.retryNote)}</div></div>`
    : plan?.best ? `<div class="cmp"><div><div class="n">${Math.round(plan.best.teamMean)}</div><div class="l">expected (top 3)</div></div>
        <div class="s" style="color:${plan.best.teamMean > squad.target ? "#7CFC9A" : "#ff8a8a"}">${sign(Math.round(plan.best.teamMean), squad.target)}</div>
        <div><div class="n">${squad.target}</div><div class="l">target</div></div></div>
      <div class="row sm">${(() => { const r = roundToTotal(teamCards.map((c) => (c.missing ? 0 : rangeMean(c) * effB(c, CAP_S)))); return teamCards.map((c, i) => card({ ...c, capB: CAP_S, avgShow: r.ints[i] }, "team")).join(""); })()}</div>
      ${squad.play === true ? `<div class="crit" id="curteam">${teamSame ? "This is your current lineup ✓" : squad.mySub ? (myTeamStarted ? "Your submitted lineup · games under way" : "Your current lineup is different") : "No lineup submitted yet"}</div>` : ""}
      ${showTeamSubmit ? `<a class="swap" id="teamsub" href="sorare-action://team">${squad.mySub ? "Replace my lineup with this one" : "Submit this lineup"}</a>` : ""}
      <div class="mates" id="tmates">${matesList(squad.mySub)}</div>
      ${showTeamSubmit ? `<template id="tmatesAfter">${matesList(teamCards.map((c) => ({ slug: c.player_slug, name: c.name, bonus: c.bonus, captain: !!c.captain, picture: c.picture })))}</template>` : ""}`
    : squad.play === false ? "" : `<div class="crit">Not enough of your players in today's matchday</div>`}
    <div class="foot">tap a name to see the lineup · simulated chance (no correction yet) · v${SCRIPT_VERSION.slice(4, 8)}.${SCRIPT_VERSION.slice(9)}</div></div>`;

  const pickId = picker ? REG.push({ p: { ...picker, bonus: 1, lv: pickLocked ? dailyPick?.live : null }, ctx: "pick" }) - 1 : null;
  const actionsTxt = dailyTask?.actions?.length ? dailyTask.actions.join(", ") : gaOnly ? "goals and assists" : "any decisive action";
  const pickStatus = dailyPick?.status === "SUCCESS" ? `<div class="crit" style="color:#7CFC9A;font-weight:800">Decisive action ✓</div>`
    : dailyPick?.status === "FAILURE" ? `<div class="crit" style="color:#ff8a8a">No decisive action</div>` : "";
  const pickPage = `<div class="page">
    <div class="chance">Daily pick${pickChance != null ? `: ${pct(pickChance)}` : ""}</div>
    <div class="board">${pickLocked ? (dailyPick?.live && dailyPick.live.state !== "pre" ? `Live · ${gameState(dailyPick.live)}` : "Your pick · game under way") : `Most likely to make a decisive action (${esc(actionsTxt)})`}</div>
    ${picker ? `<div class="pick" onclick="pp(${pickId})">${picker.picture ? `<img src="${esc(picker.picture)}" alt="" style="width:100%;border-radius:10px;display:block">` : `<div class="noimg">${esc(picker.name)}</div>`}</div>
      <div class="pname">${esc(picker.name)}</div>
      <div class="teams" style="text-align:center;font-size:15px;margin-top:3px">${esc(picker.position || "")} · <span class="own">${esc(picker.team_code || "")}</span><span class="v">v</span><span class="opp">${esc(picker.opp_code || "")}</span>${picker.kickoff && !pickLocked ? ` · ${esc(kickLabel(picker))}` : ""}</div>
      <div class="pstats"><div><div class="n edge">${pickChance != null ? pct(pickChance) : "–"}</div><div class="l">${gaOnly ? "goal or assist" : "decisive action"}</div></div>
        <div><div class="n">${picker.p_start != null ? pct(picker.p_start) : "–"}</div><div class="l">starts</div></div>
        <div><div class="n">${picker.sorare_proj != null ? Math.round(picker.sorare_proj) : "–"}</div><div class="l">Sorare proj.</div></div></div>
      ${pickStatus}
      ${altBest && !pickLocked ? `<div class="crit">Next best: ${esc(altBest.name)} ${pct(pickChanceOf(altBest))}</div>` : ""}
      ${dailyPick && !pickLocked ? `<div class="crit" id="curpick">${dailyPick.slug === picker.player_slug ? "This is your current pick ✓" : `Your current pick: ${esc(dailyPick.name)}`}</div>` : ""}
      ${DAILY_TASK_ID && !pickLocked && dailyPick?.slug !== picker.player_slug ? `<a class="swap" id="swap" href="sorare-action://swap">${dailyPick ? "Change pick to" : "Pick"} ${esc(picker.name)}</a>` : ""}
      ${DAILY_INFO ? `<div class="crit" style="font-size:11px;color:#ffb84a">${esc(DAILY_INFO)}</div>` : ""}`
    : `<div class="crit">${DAILY_TASK_ID ? "No player left to play in today's matchday" : "No daily pick today"}</div>`}
  </div>`;

  const html = `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
  <style>
    html { background:#0f3b2a; }
    :root { --cw: min(31vw, 124px, calc((100vh - 388px) * 0.31)); }
    body { margin:0; padding:10px 8px 24px; box-sizing:border-box; font-family:-apple-system,system-ui; color:#fff;
           background:radial-gradient(circle at 50% 0%, #1f6b4a 0%, #0f3b2a 45%, #071c14 100%); min-height:100vh; }
    ${background ? `body { background:linear-gradient(rgba(6,20,14,.45), rgba(6,20,14,.55)), url("${esc(background)}") center top / cover no-repeat, #0f3b2a; text-shadow:0 1px 4px rgba(0,0,0,.7); }` : ""}
    .chance { font-size:26px; font-weight:800; text-align:center; margin-top:2px; padding:0 50px; }
    .chance.lineup { font-size:20px; line-height:30px; white-space:nowrap; }
    .board { font-size:13px; color:#cfe8dc; text-align:center; margin:2px 0 6px; padding:0 50px; }
    .cmp { display:flex; justify-content:center; align-items:center; gap:22px; margin:2px 0 8px; }
    .cmp .n { font-size:38px; font-weight:800; line-height:1; text-align:center; } .cmp .l { font-size:12px; color:#cfe8dc; text-align:center; margin-top:3px; }
    .cmp .s { font-size:38px; font-weight:800; }
    .row { display:flex; justify-content:center; gap:8px; margin-bottom:8px; }
    .card { width:var(--cw); display:flex; flex-direction:column; align-items:center; cursor:pointer; }
    .card img { width:100%; border-radius:8px; display:block; }
    .noimg { width:100%; aspect-ratio:0.62; border-radius:8px; background:#1d4a38; display:flex; align-items:center; justify-content:center; text-align:center; font-weight:700; padding:6px; box-sizing:border-box; }
    .badge { width:100%; margin-top:5px; background:rgba(6,20,14,.85); border-radius:10px; padding:3px 3px 4px; box-sizing:border-box; text-align:center; }
    .tallrow .badge { min-height:93px; }
    .top { display:flex; justify-content:center; align-items:center; gap:6px; font-size:13px; font-weight:700; }
    .cap { background:#ffd54a; color:#071c14; border-radius:50%; width:16px; height:16px; line-height:16px; font-size:11px; font-weight:900; text-shadow:none; } .pos { color:#9fe7c4; } .bonus { color:#ffb84a; }
    .teams { font-size:13px; margin-top:2px; } .own { font-weight:800; color:#fff; } .opp { color:#8fab9f; } .v { color:#8fab9f; margin:0 5px; font-size:11px; }
    .mid { font-size:20px; font-weight:800; margin-top:1px; line-height:1.1; } .range { font-size:12px; color:#cfe8dc; }
    .inj { font-size:11px; color:#ffb84a; margin-top:2px; } .xi { font-size:11px; color:#7CFC9A; margin-top:2px; } .tip { font-size:11px; color:#8fab9f; white-space:nowrap; }
    .warn { color:#ffb84a; text-align:center; font-size:13px; margin:6px 0; } .foot { color:#8fab9f; font-size:10px; text-align:center; margin-top:4px; }
    .pages { display:flex; overflow-x:auto; scroll-snap-type:x mandatory; margin:0 -10px; scrollbar-width:none; } .pages::-webkit-scrollbar { display:none; }
    .page { flex:0 0 100%; min-width:0; max-width:100%; overflow-x:hidden; scroll-snap-align:start; padding:0 10px; box-sizing:border-box; }
    .dots { position:fixed; bottom:10px; left:0; right:0; text-align:center; font-size:9px; letter-spacing:6px; color:#8fab9f; } .dots b { color:#fff; }
    .pick { width:min(56vw, 220px, calc((100vh - 330px) * 0.62)); margin:10px auto 0; cursor:pointer; }
    .pstats { display:flex; justify-content:center; gap:22px; margin-top:12px; } .pstats .n { font-size:30px; font-weight:800; line-height:1; text-align:center; }
    .pstats .l { font-size:12px; color:#cfe8dc; text-align:center; margin-top:3px; } .edge { color:#7CFC9A; }
    .pname { text-align:center; font-size:18px; font-weight:800; margin-top:10px; }
    .row.sm { gap:5px; } .row.sm .card { width:calc((100vw - 40px) / 5); } .row.sm .top, .row.sm .teams, .row.sm .range { font-size:10px; }
    .row.sm .v { margin:0 2px; font-size:9px; } .row.sm .mid { font-size:16px; } .row.sm .tip, .row.sm .inj { font-size:9px; }
    .mates { margin:6px 4px 0; font-size:12px; }
    .mate { display:flex; justify-content:space-between; align-items:center; padding:0 10px; border-radius:8px; background:rgba(6,20,14,.6); margin-bottom:3px; min-height:30px; cursor:pointer; }
    .mate .who { font-weight:700; } .mate .num { color:#cfe8dc; } .mate.me { box-shadow: inset 0 0 0 1.5px #7CFC9A; }
    .mate-team { display:none; margin:2px 0 8px; } .mate-team.open { display:block; }
    .call { text-align:center; margin:2px auto 4px; font-size:14px; font-weight:800; padding:4px 12px; border-radius:14px; width:max-content; }
    .call.play { background:rgba(124,252,154,.18); color:#7CFC9A; } .call.skip { background:rgba(255,138,138,.18); color:#ff8a8a; }
    .swap { display:block; width:max-content; max-width:calc(100% - 24px); box-sizing:border-box; text-align:center; white-space:normal; overflow-wrap:anywhere; margin:10px auto 0; padding:9px 18px; border-radius:20px; background:#7CFC9A; color:#071c14; font-weight:800; font-size:15px; text-decoration:none; text-shadow:none; }
    .swap.busy { background:#cfe8dc; } .swap.err { background:#ff8a8a; }
    .crit { text-align:center; font-size:13px; color:#cfe8dc; margin-top:10px; }
    .seg { display:flex; gap:6px; justify-content:center; margin:8px auto 2px; position:relative; z-index:3; }
    .seg button { -webkit-appearance:none; appearance:none; border:0; padding:7px 13px; border-radius:16px; font:inherit; font-size:13px; font-weight:700; color:#cfe8dc; background:rgba(255,255,255,.08); touch-action:manipulation; }
    .seg button.on { background:#7CFC9A; color:#071c14; }
    .claimbox { margin:22px 8px 0; padding:18px 14px; border-radius:16px; text-align:center; background:rgba(124,252,154,.10); border:1px solid rgba(124,252,154,.45); }
    .claimbox.miss { background:rgba(255,138,138,.10); border-color:rgba(255,138,138,.45); }
    .claim-t { font-size:22px; font-weight:800; color:#7CFC9A; } .claimbox.miss .claim-t { font-size:17px; color:#ff8a8a; } .claim-s { font-size:13px; color:#cfe8dc; margin-top:6px; }
    .mid.up { color:#7CFC9A; } .mid.down { color:#ff8a8a; } .gs { font-weight:700; } .gs.on { color:#ffd54a; }
    .cmp.live { gap:26px; } .cmp.live .n { font-size:34px; }
    .bar { position:relative; height:8px; margin:0 26px 10px; border-radius:4px; background:rgba(255,255,255,.12); }
    .bar .ghost, .bar .fill { position:absolute; left:0; top:0; bottom:0; border-radius:4px; } .bar .ghost { background:rgba(124,252,154,.28); } .bar .fill { background:#7CFC9A; }
    .bar .tick { position:absolute; top:-4px; bottom:-4px; width:2px; margin-left:-1px; background:#fff; }
    .ptr { position:fixed; top:0; left:0; right:0; text-align:center; font-size:13px; color:#cfe8dc; padding:6px 0; transform:translateY(-40px); transition:transform .15s; z-index:5; text-shadow:none; }
    .ptr.show { transform:translateY(0); background:rgba(7,28,20,.85); }
    .pov { position:fixed; inset:0; background:rgba(3,12,8,.6); z-index:20; display:none; } .pov.open { display:block; }
    .psheet { position:absolute; left:0; right:0; bottom:0; max-height:calc(100vh - 40px); overflow-y:auto; background:#0c2a1f; border-radius:20px 20px 0 0; padding:12px 16px 28px; box-sizing:border-box; display:flex; flex-direction:column; gap:10px; text-shadow:none; }
    .psheet .grab { width:40px; height:5px; border-radius:3px; background:rgba(255,255,255,.25); align-self:center; flex-shrink:0; }
    .phead { display:flex; gap:12px; align-items:center; } .phead img, .pimg { width:54px; border-radius:7px; flex-shrink:0; }
    .pimg { height:74px; background:linear-gradient(160deg,#cfe8dc,#6fa98e); color:#0c2a1f; font-weight:800; display:flex; align-items:center; justify-content:center; }
    .pwho { flex:1; min-width:0; } .pwho h2 { margin:0 0 3px; font-size:20px; } .psub { font-size:13px; color:#cfe8dc; margin-top:2px; } .psub b { color:#fff; }
    .pbox { background:rgba(255,255,255,.06); border-radius:13px; padding:11px 13px; }
    .prow { display:flex; justify-content:space-between; align-items:center; gap:8px; font-size:12px; color:#cfe8dc; }
    .pgrid { display:grid; gap:8px; text-align:center; } .pgrid.c2 { grid-template-columns:repeat(2,minmax(0,1fr)); } .pgrid.c3 { grid-template-columns:repeat(3,minmax(0,1fr)); }
    .pn { font-size:20px; font-weight:800; color:#fff; } .pl { font-size:11px; color:#cfe8dc; } .pv { font-size:15px; font-weight:700; margin-top:4px; }
    .pbar { position:relative; height:58px; margin:2px 0 0; }
    .pbar-track { position:absolute; left:0; right:0; top:27px; height:4px; border-radius:2px; background:rgba(255,255,255,.12); }
    .pbar-band { position:absolute; top:24px; height:10px; border-radius:5px; background:rgba(124,252,154,.45); }
    .pbar-mid { position:absolute; top:19px; width:3px; height:20px; margin-left:-1px; border-radius:2px; background:#fff; }
    .plab { position:absolute; transform:translateX(-50%); white-space:nowrap; font-size:12px; color:#cfe8dc; } .plab b { color:#fff; font-size:14px; }
  </style></head><body${(() => { const cw = arcCw(); return cw ? ` style="--cw: ${cw}"` : ""; })()}>
  <div class="ptr" id="ptr">Pull to refresh</div>
  <div class="pov" id="pov" onclick="if (event.target === this) closePanel()"><div class="psheet" id="psheet"></div></div>
  <div class="pages" id="pages">${teamPage}<div class="page">
    ${(() => { const first = (arcViews.find((v) => v.kind === "live" || v.rows.length) || arcViews[0])?.key ?? 0;
      return arcViews.map((v) => `<div class="arcv" id="arcv${v.key}"${v.key !== first ? ` style="display:none"` : ""}>${arcBody(v)}</div>`).join(""); })()}
  </div>${pickPage}</div>
  <div class="dots" id="dots"></div>
  <script>
    const pg = document.getElementById("pages"), dots = document.getElementById("dots");
    const n = pg.children.length, home = Math.min(n - 1, ${startPage ?? (squad ? 1 : 0)});
    const draw = (k) => { dots.innerHTML = Array.from({ length: n }, (_, j) => j === k ? "<b>●</b>" : "●").join(" "); };
    const goHome = () => { pg.style.scrollSnapType = "none"; pg.scrollLeft = home * pg.clientWidth; pg.style.scrollSnapType = ""; draw(home); };
    goHome(); window.addEventListener("load", goHome);
    pg.addEventListener("scroll", () => draw(Math.round(pg.scrollLeft / pg.clientWidth)));
    function tog(k) { const e = document.getElementById("mt" + k); if (e) e.classList.toggle("open"); }
    function av(k) { document.querySelectorAll(".arcv").forEach((v) => { v.style.display = v.id === "arcv" + k ? "" : "none"; }); }
    function pp(i) { location.href = "sorare-action://player?i=" + i; }
    function showPanel(html) {
      const s = document.getElementById("psheet"), o = document.getElementById("pov");
      s.innerHTML = '<div class="grab"></div>' + html; s.scrollTop = 0;
      if (o.classList.contains("open")) return;
      s.style.transition = "none"; s.style.transform = "translateY(100%)"; o.style.opacity = "0"; o.classList.add("open");
      void s.offsetHeight;
      s.style.transition = "transform .28s cubic-bezier(.2,.8,.2,1)"; s.style.transform = "translateY(0)"; o.style.transition = "opacity .2s"; o.style.opacity = "1";
      setTimeout(() => { s.style.transition = ""; }, 300);
    }
    function setPv(html) { const e = document.getElementById("pv"); if (e) e.innerHTML = html; }
    function closePanel() {
      const s = document.getElementById("psheet"), o = document.getElementById("pov");
      s.style.transition = "transform .2s ease-in"; s.style.transform = "translateY(100%)"; o.style.transition = "opacity .2s"; o.style.opacity = "0";
      setTimeout(() => { o.classList.remove("open"); s.style.transition = ""; s.style.transform = ""; o.style.opacity = ""; }, 200);
    }
    (() => {
      const s = document.getElementById("psheet"); let y0 = null, dy = 0;
      s.addEventListener("touchstart", (e) => { y0 = s.scrollTop <= 0 ? e.touches[0].clientY : null; dy = 0; s.style.transition = ""; }, { passive: true });
      s.addEventListener("touchmove", (e) => { if (y0 == null) return; dy = e.touches[0].clientY - y0; if (dy > 0) { s.style.transform = "translateY(" + dy + "px)"; if (e.cancelable) e.preventDefault(); } else s.style.transform = ""; }, { passive: false });
      s.addEventListener("touchend", () => { if (y0 == null) return; y0 = null; if (dy > 90) closePanel(); else { s.style.transition = "transform .15s ease-out"; s.style.transform = ""; } });
    })();
    const ptr = document.getElementById("ptr"); let y0 = null, pulled = false, busy = false;
    document.addEventListener("touchstart", (e) => { y0 = window.scrollY <= 0 && !busy && !document.getElementById("pov").classList.contains("open") ? e.touches[0].clientY : null; pulled = false; }, { passive: true });
    document.addEventListener("touchmove", (e) => { if (y0 == null) return; const dy = e.touches[0].clientY - y0;
      if (dy > 20) { ptr.classList.add("show"); pulled = dy > 90; ptr.textContent = pulled ? "Release to refresh" : "Pull to refresh"; } else { ptr.classList.remove("show"); pulled = false; } }, { passive: true });
    document.addEventListener("touchend", () => { if (y0 == null) return; y0 = null; if (!pulled) { ptr.classList.remove("show"); return; }
      busy = true; ptr.textContent = "Refreshing…"; location.href = "sorare-action://refresh?p=" + Math.round(pg.scrollLeft / pg.clientWidth); });
  </script></body></html>`;

  const wv = existingWv || new WebView();
  let swapping = false, submittingTeam = false, submittingArc = false, refreshing = false;
  const setBtn = (id, txt, cls) => wv.evaluateJavaScript(`(() => { const b = document.getElementById("${id}"); if (b) { b.textContent = ${JSON.stringify(txt)}; b.className = "swap ${cls}"; } return 1; })()`).catch(() => {});
  wv.shouldAllowRequest = (req) => {
    const u = String(req.url);
    if (u.startsWith("sorare-action://player")) {
      const e = REG[parseInt((u.match(/i=(\d+)/) || [])[1] ?? "-1", 10)];
      if (e) (async () => {
        let html;
        try { html = panelHtml(e); } catch (err) { html = `<div class="pbox pl">Couldn't work out this player: ${esc(err.message)}</div>`; }
        await wv.evaluateJavaScript(`showPanel(${JSON.stringify(html)}); 1`).catch(() => {});
        if (html.includes('id="pv"')) {
          const v = (() => { try { return bestSwap(e); } catch (err) { return null; } })();
          const txt = !v ? "Couldn't work it out" : v.swap
            ? `With him <span style="color:#7CFC9A">${pct(v.withHim)}</span> · best swap ${esc(v.swap.name)} <span style="color:${v.swap.c > v.withHim ? "#7CFC9A" : "#ff8a8a"}">${pct(v.swap.c)}</span>`
            : `With him <span style="color:#7CFC9A">${pct(v.withHim)}</span> · no other card fits his place`;
          await wv.evaluateJavaScript(`setPv(${JSON.stringify(txt)}); 1`).catch(() => {});
        }
      })();
      return false;
    }
    if (u.startsWith("sorare-action://refresh")) {
      if (!refreshing) {
        refreshing = true;
        const page = parseInt((u.match(/p=(\d+)/) || [])[1] ?? "0", 10);
        (async () => { try { await run(page, wv); } catch (e) {
          await wv.evaluateJavaScript(`(() => { const p = document.getElementById("ptr"); if (p) p.textContent = ${JSON.stringify("Couldn't refresh: " + e.message.slice(0, 60))}; return 1; })()`).catch(() => {});
          refreshing = false; } })();
      }
      return false;
    }
    if (u.startsWith("sorare-action://arcade")) {
      const k = Number((/[?&]v=(\d)/.exec(u) || [])[1] || 0), v = arcViews[k];
      if (!submittingArc && v?.showSub) {
        submittingArc = true;
        (async () => {
          await setBtn(`arcsub${k}`, "Submitting…", "busy");
          try {
            await submitStepLineup(board.myCurrentStep.id, submitted?.lineupId || null, v.sugg, arcBench);
            v.showSub = false;
            const others = arcViews.filter((o) => o.key !== k && o.sugg);
            await wv.evaluateJavaScript(`(() => { const b = document.getElementById("arcsub${k}"); if (b) b.remove();
              const c = document.getElementById("curarc${k}"); if (c) c.textContent = "This is your current lineup ✓";
              ${others.map((o) => `{ const e = document.getElementById("curarc${o.key}"); if (e) e.textContent = ${JSON.stringify(arcKey(o.sugg) === arcKey(v.sugg) ? "This is your current lineup ✓" : "Your current lineup is different")}; }`).join("\n")}
              return 1; })()`).catch(() => {});
          } catch (e) { await setBtn(`arcsub${k}`, `Couldn't submit: ${e.message}`.slice(0, 140), "err"); submittingArc = false; }
        })();
      }
      return false;
    }
    if (u.startsWith("sorare-action://team")) {
      if (!submittingTeam && showTeamSubmit) {
        submittingTeam = true;
        (async () => {
          await setBtn("teamsub", "Submitting…", "busy");
          try {
            await submitStepLineup(squad.stepId, squad.myLineupId, teamCards, squadBench);
            await wv.evaluateJavaScript(`(() => { const b = document.getElementById("teamsub"); if (b) b.remove();
              const c = document.getElementById("curteam"); if (c) c.textContent = "This is your current lineup ✓";
              const m = document.getElementById("tmates"), a = document.getElementById("tmatesAfter"); if (m && a) { m.innerHTML = a.innerHTML; a.remove(); }
              return 1; })()`).catch(() => {});
          } catch (e) { await setBtn("teamsub", `Couldn't submit: ${e.message}`.slice(0, 140), "err"); submittingTeam = false; }
        })();
      }
      return false;
    }
    if (u.startsWith("sorare-action://swap")) {
      if (!swapping && picker) {
        swapping = true;
        (async () => {
          await setBtn("swap", "Changing pick…", "busy");
          try {
            const name = await changeDailyPick(picker.player_slug, picker.game_id);
            await wv.evaluateJavaScript(`(() => { const b = document.getElementById("swap"); if (b) b.remove();
              const c = document.getElementById("curpick"); if (c) c.textContent = "This is your current pick ✓"; return 1; })()`).catch(() => {});
            console.log(`Daily pick changed to ${name}`);
          } catch (e) { await setBtn("swap", `Couldn't change: ${e.message}`.slice(0, 80), "err"); swapping = false; }
        })();
      }
      return false;
    }
    return true;
  };
  await wv.loadHTML(html);
  if (!existingWv) await wv.present(false);
}
if ((await run(null, null)) === "restart") { Script.complete(); return; }
Script.setShortcutOutput(RUN_LINES.join("\n"));
Script.complete();
