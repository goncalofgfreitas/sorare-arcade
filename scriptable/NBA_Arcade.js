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

// ---------- Updates ----------
// This copy's version. On each run the script reads scriptable/version.txt on GitHub; if it names a
// newer version, it downloads the new script, saves it over this one and offers to restart.
// If GitHub can't be reached, it just runs this copy.
const SCRIPT_VERSION = "20270101.1614";
const REPO_RAW = "https://raw.githubusercontent.com/goncalofgfreitas/sorare-arcade/main/scriptable";
async function selfUpdate() {
  try {
    // a new address each minute, so neither the phone nor GitHub's cache hands back an old version number
    const vr = new Request(`${REPO_RAW}/version.txt?t=${Math.floor(Date.now() / 60000)}`);
    vr.timeoutInterval = 5;
    const latest = (await vr.loadString()).trim();
    if (vr.response?.statusCode !== 200 || !/^\d{8}\.\d{4}$/.test(latest) || latest <= SCRIPT_VERSION) return;
    const sr = new Request(`${REPO_RAW}/NBA_Arcade.js?v=${latest}`);
    sr.timeoutInterval = 15;
    const code = await sr.loadString();
    // only a complete copy of the same script, of exactly that version, replaces this one
    if (sr.response?.statusCode !== 200 || code.length < 50000 || !code.includes(`const SCRIPT_VERSION = "${latest}";`)) return;
    const path = module.filename;
    const fm = path.includes("/Mobile Documents/") ? FileManager.iCloud() : FileManager.local();
    fm.writeString(path, code);
    console.log(`Updated ${SCRIPT_VERSION} -> ${latest}`);
    return "installed";
  } catch (e) { console.log("Update check skipped: " + e.message); }
}
// asked once the data has arrived, before the page is shown (same moment the user saw it before)
async function offerRestart() {
  try {
    if (!config.runsInApp) return;   // from Shortcuts or a widget: the new version runs next time
    const a = new Alert();
    a.title = "NBA Arcade updated";
    a.message = "A new version was installed. Restart to use it.";
    a.addAction("Restart");
    a.addCancelAction("Not now");
    if ((await a.presentAlert()) === 0) {
      Safari.open(`scriptable:///run/${encodeURIComponent(Script.name())}`);
      return "restart";
    }
  } catch (e) { console.log("Update check skipped: " + e.message); }
}
// the update check runs alongside the first data download instead of before it
const UPDATE = selfUpdate();

// ---------- Settings ----------
const API_URL = "https://api.sorare.com/graphql";
const AUD = "luka_magic";
const TONIGHT_URL = "https://raw.githubusercontent.com/goncalofgfreitas/sorare-arcade/data/tonight.json";

const TEAM_SIZE = 5;
const MAX_HALF_STARS = 32;     // 16 stars
const N_SIMS = 8000;           // simulated nights per lineup (more = steadier, slower)
const USABLE = ["None", "Available", "Probable"];  // NBA report statuses that count as playing
const MANUAL_OUT = [];         // names to leave out by hand, e.g. ["Jayson Tatum"]
const TWO_DAY_FROM_STEP = 1;   // the Arcade's "today + tomorrow" view from this step up
const FORCE_STEP = null;       // e.g. 5 to look at step 5 whatever your board says
const STALE_AFTER_MIN = 90;    // warn if tonight.json is older than this
const MIN_DAILY_PICKER = 7;     // daily pick: projection must beat the last-10 average by more than this
const MIN_PROJECTED = 20;       // ... and the projection must be above this
const INJURY_URL = "https://raw.githubusercontent.com/goncalofgfreitas/nba-injuries/main/injuries.json";

// ---------- Auth (same as NBA2) ----------
// Read a JSON answer; if the server sends something else (a web page, a block), say which step and what came back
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
query MyNBACards($after: String) {
  currentUser {
    cards(first: 100, after: $after, sport: NBA) {
      nodes {
        ... on NBACard {
          slug
          anyPlayer {
            slug
            displayName
            activeInjuries { status }
            gameplayTierStars(gameMode: SET)
            averageScore(type: LAST_TEN_PLAYED_SO5_AVERAGE_SCORE)
          }
          skinEdition { bonus variantName }
          PICTURE
        }
      }
      pageInfo { endCursor hasNextPage }
    }
  }
}`;

const BOARD_QUERY = `
query { currentUser { setBoard(mode: CAREER, sport: NBA) {
  title
  myCurrentStep { id level target state ... on CareerStep { remainingLineupsCount maxLineupsCount } }
} } }`;

async function fetchCards() {
  try { return await fetchCardsWith(GALLERY_QUERY.replace("PICTURE", "pictureUrl")); }
  catch (e) { return await fetchCardsWith(GALLERY_QUERY.replace("PICTURE", "")); }  // no pictures, still works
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

// The Arcade board's own artwork (phone version); separate so a failure never blocks the board
async function fetchBackground() {
  try {
    const b = (await gql(`query { currentUser { setBoard(mode: CAREER, sport: NBA) { backgroundUrl(variant: MOBILE) } } }`)).currentUser.setBoard;
    if (!b?.backgroundUrl) return null;
    // a copy is kept on the phone per picture address, so the same picture isn't downloaded every run
    let fm = null, file = null;
    try {
      fm = FileManager.local();
      let h = 0; for (const ch of b.backgroundUrl) h = (h * 31 + ch.charCodeAt(0)) | 0;
      file = fm.joinPath(fm.cacheDirectory(), `nba_arcade_bg_${(h >>> 0).toString(16)}_${b.backgroundUrl.length}.txt`);
      if (fm.fileExists(file)) { const c = fm.readString(file); if (c && c.startsWith("data:image/")) return c; }
    } catch (e) { fm = null; }
    const req = new Request(b.backgroundUrl);
    req.timeoutInterval = 10;
    const data = await req.load();
    const ok = req.response?.statusCode === 200 && /^image\//.test(req.response?.mimeType || req.response?.headers?.["Content-Type"] || "");
    if (!ok) { console.log(`Background not available (HTTP ${req.response?.statusCode}): ${b.backgroundUrl}`); return null; }
    const url = `data:${req.response.mimeType || "image/jpeg"};base64,${data.toBase64String()}`;
    try { if (fm && file) fm.writeString(file, url); } catch (e) {}
    return url;
  } catch (e) { return null; }
}

// ---------- Live scores (Sorare) ----------
// Extra fields asked for each lineup player; if Sorare refuses them, the query is retried without them.
const LIVE_FIELDS = `score scoreStatus
  game { id statusTyped homeScore awayScore ... on GameOfBasketball { quarter isHalftime } }
  playerGameScore { anyPlayerGameStats { ... on PlayerGameStatsBasketball { points rebounds assists minsPlayed } } }`;
async function gqlLive(withLive, withoutLive, label) {
  try { return await gql(withLive); } catch (e) {
    console.log(`${label}: live fields refused, reading without them (${e.message.slice(0, 120)})`);
    return await gql(withoutLive);
  }
}
// a player's state tonight: pre (not started), live, final or dnp, with his score so far (edition bonus included)
function parseLive(a) {
  if (!a || a.score === undefined) return null;
  const g = a.game || {}, st = a.playerGameScore?.anyPlayerGameStats || {};
  const gs = g.statusTyped || null, ss = a.scoreStatus || null;
  // the game's own status decides (a player's scoreStatus can read FINAL while his game is still on)
  let state = "pre";
  if (gs === "playing" || gs === "suspended") state = "live";
  else if (gs === "played") state = ss === "DID_NOT_PLAY" ? "dnp" : "final";
  else if (!gs && (ss === "FINAL" || ss === "REVIEWING")) state = "final";
  if (a.anyPlayer?.displayName) console.log(`live: ${a.anyPlayer.displayName} game=${gs} q=${g.quarter ?? "?"} score=${ss} -> ${state}`);
  const diff = g.homeScore != null && g.awayScore != null ? Math.abs(g.homeScore - g.awayScore) : null;
  return { state, score: a.score || 0, quarter: g.quarter || 0, half: !!g.isHalftime, diff,
    homeScore: g.homeScore ?? null, awayScore: g.awayScore ?? null,
    pts: st.points, reb: st.rebounds, ast: st.assists, min: st.minsPlayed };
}
// share of the game still to play, from the quarter (no clock in the API): Q1 ≈ 0.875 … Q4 ≈ 0.125
// a blowout late on: starters usually sit the rest of the way (20+ points in the 3rd, 15+ in the 4th)
const isBlowout = (lv) => !!lv && lv.state === "live" && lv.diff != null && !lv.half &&
  ((lv.quarter === 3 && lv.diff >= 20) || (lv.quarter >= 4 && lv.diff >= 15));
function shareLeft(lv) {
  if (!lv || lv.state === "pre") return 1;
  if (lv.state !== "live") return 0;
  if (lv.half) return 0.5;
  const q = lv.quarter || 1;
  const s = q > 4 ? 0.03 : Math.max(0.03, 1 - (q - 0.5) / 4);
  return isBlowout(lv) ? s * 0.6 : s;   // fewer minutes left for him in a blowout
}
const isLiveOn = (players) => !!players && players.some((p) => p.live && p.live.state !== "pre");

async function fetchSubmitted() {
  try {
    // shared lineup/appearance fields: Arcade players come back as threshold-picker appearances
    const q = (live) => `query { currentUser { setBoard(mode: CAREER, sport: NBA) { myCurrentStep { myLineups {
      ... on TaskLineupInterface { id hasLiveGames taskAppearances { index bonus ${live ? LIVE_FIELDS : ""}
        anyPlayer { slug displayName gameplayTierStars(gameMode: SET) averageScore(type: LAST_TEN_PLAYED_SO5_AVERAGE_SCORE) } pictureUrl } } } } } } }`;
    const lineups = (await gqlLive(q(true), q(false), "Arcade lineup")).currentUser.setBoard?.myCurrentStep?.myLineups || [];
    const l = lineups.find((x) => x?.taskAppearances?.length);
    if (!l) return [];
    const players = [...l.taskAppearances].sort((a, b) => a.index - b.index).map((a) => ({
      slug: a.anyPlayer?.slug, name: a.anyPlayer?.displayName, stars: a.anyPlayer?.gameplayTierStars,
      bonus: a.bonus ?? 1, picture: a.pictureUrl || null, live: parseLive(a) }));
    players.live = !!l.hasLiveGames;
    players.lineupId = l.id || null;
    return players;
  } catch (e) { console.log("Couldn't read your submitted lineup: " + e.message); return null; }
}

// New York clock time ("2026-12-21T19:00:00", any trailing Z ignored) -> the real moment
let NY_FMT = null;
const NY_CACHE = new Map();
function nyTime(s) {
  const key = String(s).slice(0, 19);
  if (NY_CACHE.has(key)) return new Date(NY_CACHE.get(key));
  const wall = Date.parse(key + "Z");
  NY_FMT = NY_FMT || new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  const f = NY_FMT.formatToParts(new Date(wall));
  const g = (t) => Number(f.find((x) => x.type === t).value);
  const shown = Date.UTC(g("year"), g("month") - 1, g("day"), g("hour") % 24, g("minute"));
  NY_CACHE.set(key, wall + (wall - shown));
  return new Date(wall + (wall - shown));
}

// Chance and expected total of one fixed lineup (same simulation as the optimiser)
function lineupChance(team, target) {
  const sims = team.map((p) => simulatePlayer(p, N_SIMS));
  let hits = 0, sum = 0;
  for (let i = 0; i < N_SIMS; i++) {
    let tot = 0;
    for (const s of sims) tot += s[i];
    sum += tot;
    if (tot >= target) hits++;
  }
  return { p: hits / N_SIMS, mean: sum / N_SIMS };
}

let DAILY_TASK_ID = null;

// Change your Daily Picker to another player: his game tonight, a card Sorare accepts for the pick
// (the free common card), then upsertTaskAppearances. Ids are tried without and with their type prefix.
// Submit (or replace) your Team-mode lineup: one appearance per card, each with the player's next game
// the same Sorare call submits an Arcade lineup (Hot Streaks step) or a Team lineup (Squad step)
async function submitSquadLineup(stepId, lineupId, players) {
  if (!stepId) throw new Error("no step found");
  const plain = (id) => String(id).split(":").pop();
  const games = await Promise.all(players.map(async (p) => {
    const g = await gql(`query G($s: String!) { anyPlayer(slug: $s) { anyFutureGames(first: 1) { nodes { id } } } }`, { s: p.player_slug });
    return g?.anyPlayer?.anyFutureGames?.nodes?.[0]?.id || null;
  }));
  if (players.some((p) => !p.card_slug)) throw new Error("card ids missing");
  const m = `mutation M($input: upsertStepLineupInput!) { upsertStepLineup(input: $input) {
    errors { message } lineup { ... on TaskLineupInterface { id taskAppearances { anyPlayer { slug } } } } } }`;
  const want = players.map((p) => p.player_slug).sort().join(",");
  let lastErr = "";
  const stepIds = [...new Set([stepId, plain(stepId)])];
  for (const sid of stepIds) for (const gv of ["plain", "full", "none"]) {
    const appearances = players.map((p, i) => {
      const a = { index: i, cardSlug: p.card_slug };
      if (gv !== "none" && games[i]) a.gameId = gv === "plain" ? plain(games[i]) : games[i];
      return a;
    });
    const input = { stepId: sid, appearances };
    if (lineupId) input.lineupId = lineupId;
    try {
      const r = (await gql(m, { input })).upsertStepLineup;
      if (r?.errors?.length) { lastErr = r.errors.map((e) => e.message).join("; "); continue; }
      const got = (r?.lineup?.taskAppearances || []).map((a) => a.anyPlayer?.slug).sort().join(",");
      if (got === want) return r.lineup.id;
      lastErr = "Sorare didn't confirm the lineup";
    } catch (e) { lastErr = e.message; }
  }
  throw new Error(lastErr || "lineup refused");
}

async function changeDailyPick(playerSlug) {
  if (!DAILY_TASK_ID) throw new Error("no Daily Picker task found");
  const plain = (id) => String(id).split(":").pop();
  const g = await gql(`query G($s: String!) { anyPlayer(slug: $s) { anyFutureGames(first: 1) { nodes { id } } } }`, { s: playerSlug });
  const gameId = g?.anyPlayer?.anyFutureGames?.nodes?.[0]?.id;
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

// Your submitted Daily Picker player (Sorare: DecisivePlayerPickerTask), with Sorare's own lock flag
async function fetchDailyPick() {
  try {
    const q = (live) => `query { currentUser { setPlayTasks(sport: NBA) { ... on DecisivePlayerPickerTask { id title
      taskAppearances { locked status anyPlayer { slug displayName } averageScore(type: LAST_TEN_PLAYED_SO5_AVERAGE_SCORE)
        card { pictureUrl } ${live ? LIVE_FIELDS.replace("game { id statusTyped", "game { id date statusTyped") : "game { date statusTyped }"} } } } } }`;
    const tasks = (await gqlLive(q(true), q(false), "Daily pick")).currentUser.setPlayTasks || [];
    DAILY_TASK_ID = tasks.find((t) => t?.id)?.id || null;
    const a = tasks.map((t) => t?.taskAppearances?.[0]).find(Boolean);
    if (!a?.anyPlayer?.slug) return null;
    return { slug: a.anyPlayer.slug, name: a.anyPlayer.displayName, locked: !!a.locked,
      gameStatus: a.game?.statusTyped || null, avg10: a.averageScore ?? null, picture: a.card?.pictureUrl || null,
      live: parseLive(a) };
  } catch (e) { console.log("Couldn't read your daily pick: " + e.message); return null; }
}

// A player is locked once his own game has started (GitHub marks him started and keeps his pre-game numbers)
const hasStarted = (t) => !!t && (t.started || (t.tip_et && Date.now() >= nyTime(t.tip_et).getTime()));

async function fetchBoard() {
  try {
    const b = (await gql(BOARD_QUERY)).currentUser.setBoard;
    return b && b.myCurrentStep ? b : null;
  } catch (e) {
    console.log("Board not readable: " + e.message);
    return null;
  }
}

// tonight.json from GitHub. raw.githubusercontent.com can answer "429 too many requests" for a while
// (busy shared networks): try it, wait and try once more, then GitHub's file API, then give up softly.
const TONIGHT_API = "https://api.github.com/repos/goncalofgfreitas/sorare-arcade/contents/tonight.json?ref=data";
async function fetchTonight() {
  const tries = [
    () => new Request(TONIGHT_URL),
    () => new Request(TONIGHT_URL),
    () => { const r = new Request(TONIGHT_API); r.headers = { "Accept": "application/vnd.github.raw+json" }; return r; },
  ];
  let last = "";
  for (let i = 0; i < tries.length; i++) {
    if (i === 1) await new Promise((res) => { const t = new Timer(); t.timeInterval = 1500; t.schedule(res); });
    const req = tries[i]();
    req.timeoutInterval = 15;
    try {
      const d = await loadJson(req, "Tonight's ranges (GitHub)");
      if (d && Array.isArray(d.players)) return d;
      last = "Tonight's ranges (GitHub): file not in the expected shape";
    } catch (e) { last = e.message; console.log(last); }
  }
  return { ok: false, note: `GitHub is not answering right now, try again in a few minutes: ${last.replace(/^Tonight's ranges \(GitHub\): /, "")}`.slice(0, 160),
    players: [], targets: [150, 180, 210, 230, 260, 290], calibration: null };
}

// Tomorrow's games (the Arcade's "today + tomorrow" view): same fields as tonight.json; null if missing
const TOMORROW_URL = "https://raw.githubusercontent.com/goncalofgfreitas/sorare-arcade/data/tomorrow.json";
async function fetchTomorrow() {
  try {
    const req = new Request(TOMORROW_URL);
    req.timeoutInterval = 12;
    const d = await loadJson(req, "Tomorrow's ranges (GitHub)");
    return d && d.ok && Array.isArray(d.players) ? d : null;
  } catch (e) { console.log("Tomorrow's ranges: " + e.message); return null; }
}

// Shown on days with no games: one at random
const PLAYER_FACTS = [
  "Immanuel Quickley is passionate about drumming.",
  "Nikola Jokić once quit a basketball game at halftime to attend a horse race.",
  "Klay Thompson collects robes.",
  "Jared McCain took up learning Spanish on Duolingo and started piano lessons while recovering from an injury.",
  "Stephen Curry shattered a hotel glass table while practising his golf swing indoors.",
  "Keldon Johnson owns a donkey named El Chapo and two llamas named Bonnie and Clyde.",
  "Kenneth Lofton Jr. owns more than 30 pairs of Crocs.",
  "Jordan Goodwin owns over 100 fishing poles.",
  "Peyton Watson used to play the violin.",
  "Paolo Banchero played the drums growing up.",
  "Anthony Edwards owns an English bulldog named Ant Jr.",
  "Luka Dončić's favourite Britney Spears song is Oops!... I Did It Again.",
  "Evan Mobley played the saxophone in his elementary school band.",
  "Rudy Gobert keeps bees and gives their honey to his teammates.",
  "Jarrett Allen visits rare-book rooms to look at books from the 1400s.",
  "Damian Lillard releases rap music under the name Dame D.O.L.L.A.",
  "Giannis Antetokounmpo still flies commercial despite earning hundreds of millions of dollars.",
  "CJ McCollum bought his own vineyard in Oregon.",
  "Tyrese Haliburton learned to DJ and livestreamed himself mixing Drake with Tay-K.",
  "Kelly Oubre Jr. releases rap music under the name t$unami.",
  "Myles Turner spends hours building Lego structures.",
  "Xavier Tillman owns an English bulldog named Fat Mama.",
  "Ochai Agbaji produces music on his laptop.",
  "Dyson Daniels DJs in his free time.",
  "Deandre Ayton has reportedly spent entire nights playing video games.",
  "Grant Williams enjoys bowling.",
  "Duncan Robinson hosts a podcast called The Long Shot.",
  "Marvin Bagley III released a mixtape called Don’t Blink.",
  "Walker Kessler has discussed his love of Waffle House.",
  "Max Christie is interested in aviation.",
  "Zeke Nnaji has played the piano since he was in first grade.",
  "Jeremy Lin founded his own esports organization called J.Storm.",
  "Serge Ibaka reportedly has 17 siblings.",
  "Steven Adams is the half-brother of Olympic shot-put champion Valerie Adams.",
  "Jaylen Brown learned to play the piano as an adult.",
  "Ben Simmons streams himself playing Call of Duty.",
  "Devin Booker plays League of Legends.",
  "LeBron James writes and eats left-handed.",
  "Matisse Thybulle learned photography from his father.",
  "Kawhi Leonard once starred in a Wingstop commercial as a pilot.",
  "Josh Hart is a passionate fan of Arsenal Football Club.",
  "Zion Williamson grew up watching anime.",
  "Kyrie Irving has appeared in music videos.",
  "Ja Morant taught himself how to backflip.",
  "Brandon Clarke has a recording studio in his house and says making music is his favourite hobby outside basketball.",
  "Victor Wembanyama visited Shaolin monks in China.",
  "Russell Westbrook has his own fashion label.",
  "Jimmy Butler starred in a Fall Out Boy music video.",
  "DeAndre Jordan adopted a plant-based diet.",
  "Moses Moody is an avid chess player."
  ];

// Number of NBA games today (US date), from ESPN's public schedule; null if it can't be read
async function fetchGamesToday(todayET) {
  try {
    const req = new Request(`https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=${todayET.replace(/-/g, "")}`);
    req.timeoutInterval = 10;
    const d = await loadJson(req, "Live data");
    return Array.isArray(d.events) ? d.events.length : null;
  } catch (e) {
    console.log("Schedule not readable: " + e.message);
    return null;
  }
}

// ---------- Simulation and optimiser (same method as lineup.py) ----------
// ---------- Live data: NBA injury report and Sorare's projected scores ----------
// Your nba-injuries feed (updated every 15 min) -> {normalised name: status}
const STATUS_CASE = { OUT: "Out", DOUBTFUL: "Doubtful", QUESTIONABLE: "Questionable", PROBABLE: "Probable", AVAILABLE: "Available" };
async function fetchInjuries(todayET) {
  try {
    const req = new Request(INJURY_URL);
    req.timeoutInterval = 10;
    const d = await loadJson(req, "Live data");
    if (!d?.ok || d.date_et !== todayET || !d.players) return null;
    const map = new Map();
    for (const [name, st] of Object.entries(d.players)) map.set(normName(name), STATUS_CASE[String(st).toUpperCase()] || String(st));
    map.reportTime = reportTimeLisbon(d.report_url);
    map.pending = d.not_submitted || [];   // teams playing today that haven't filed their report yet
    // tomorrow's part of the same report (teams file by 5 pm New York the day before)
    if (d.players_tomorrow && d.date_tomorrow) {
      const t = new Map();
      for (const [name, st] of Object.entries(d.players_tomorrow)) t.set(normName(name), STATUS_CASE[String(st).toUpperCase()] || String(st));
      t.date = d.date_tomorrow;
      t.pending = d.tomorrow_not_submitted || [];
      map.tomorrow = t;
    }
    return map;
  } catch (e) { return null; }
}

// The report's own time (in its file name, New York time) shown in Lisbon time, e.g. "17:30"
function reportTimeLisbon(url) {
  const m = /Injury-Report_(\d{4})-(\d{2})-(\d{2})_(\d{2})_?(\d{2})?(AM|PM)/.exec(url || "");
  if (!m) return null;
  let h = Number(m[4]) % 12 + (m[6] === "PM" ? 12 : 0);
  const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], h, Number(m[5] || 0));
  // New York's offset from UTC at that moment (handles summer time)
  const ny = new Date(new Date(wall).toLocaleString("en-US", { timeZone: "America/New_York" }));
  const utc = new Date(new Date(wall).toLocaleString("en-US", { timeZone: "UTC" }));
  const instant = new Date(wall + (utc - ny));
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Lisbon", hour: "2-digit", minute: "2-digit" }).format(instant);
}

const CHAR_MAP = { "ø": "o", "đ": "d", "ł": "l", "ß": "ss", "æ": "ae", "œ": "oe", "ı": "i" };
function normName(name) {
  let s = String(name || "").toLowerCase().replace(/[øđłßæœı]/g, (c) => CHAR_MAP[c]);
  s = s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[.'’`]/g, "").replace(/-/g, " ");
  const parts = s.split(/\s+/).filter(Boolean);
  while (parts.length > 1 && ["jr", "sr", "ii", "iii", "iv", "v"].includes(parts[parts.length - 1])) parts.pop();
  return parts.join(" ");
}

// Sorare's current projected score for tonight's games -> {player slug: projection}
const GAMES_QUERY = `query G($from: ISO8601DateTime!, $to: ISO8601DateTime!) {
  competitionGames(sport: NBA, fromDate: $from, toDate: $to) { games { id } } }`;
const PROJ_QUERY = `query P($id: ID!) { anyGame(id: $id) { ... on GameOfBasketball {
  playerGameScores { ... on BasketballPlayerGameScore { projectedScore basketballPlayer { slug } } } } } }`;
async function fetchProjections(todayET) {
  try {
    const from = new Date(`${todayET}T12:00:00Z`);
    const to = new Date(from.getTime() + 86400000);
    const d = await gql(GAMES_QUERY, { from: from.toISOString(), to: to.toISOString() });
    const ids = d.competitionGames.flatMap((cg) => cg.games.map((g) => g.id));
    const parts = await Promise.all(ids.map((id) => gql(PROJ_QUERY, { id }).catch(() => null)));
    const map = new Map();
    for (const g of parts) for (const x of g?.anyGame?.playerGameScores || [])
      if (x?.basketballPlayer?.slug && x.projectedScore) map.set(x.basketballPlayer.slug, x.projectedScore);
    return map.size ? map : null;
  } catch (e) { return null; }
}

// when both projections sit far from his last-10 average, say so and why (teammates out, his minutes)
function formNote(t, slug, mm, proj, avg10, players) {
  let note = "", why = "";
  const outMates = players.filter((r) => r.team === t.team && r.player_slug !== slug &&
    /^(Out|Doubtful)$/.test(r.injury || "") && (r.min_l10 ?? r.usual_min ?? 0) >= 12)
    .map((r) => ({ ...r, role: r.min_l10 ?? r.usual_min }))   // minutes in the games he played lately
    .sort((a, c) => c.role - a.role);
  if (mm != null && proj != null && avg10 != null) {
    if (mm > avg10 + 6 && proj > avg10 + 6) {
      note = "Both projections are well above his recent form";
      const parts = [];
      if (outMates.length) parts.push(`out tonight: ${outMates.slice(0, 3).map((r) => `${r.name} (${Math.round(r.role)} min)`).join(", ")}`);
      why = parts.length ? parts.join(" · ") : "no teammate listed out: his last 10 may include short or off nights";
    } else if (mm < avg10 - 6 && proj < avg10 - 6) {
      note = "Both projections are well below his recent form";
      why = "his last 10 may include unusually big nights";
    } else if (Math.abs(mm - proj) > 6) note = "Our model and Rotowire disagree: the range is less certain";
  }
  return { note, why };
}

// ---------- Profile page (right-most): your packs, collection and best lineup ----------
// Loaded only when you swipe to it, so the main run stays as fast. Everything comes from Sorare's API with
// your login; nothing leaves the phone.
const pesc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const TIER_STARS = { DNP: 1, DNP_PLUS: 1.5, ROSTER: 2, ROSTER_PLUS: 2.5, IMPACT: 3, IMPACT_PLUS: 3.5, STAR: 4, STAR_PLUS: 4.5, GOAT: 5 };

async function pagedNodes(q, path, maxPages) {
  const out = [];
  let after = null;
  for (let i = 0; i < maxPages; i++) {
    const d = await gql(q, { after });
    const conn = path(d);
    if (!conn) break;
    out.push(...(conn.nodes || []));
    if (!conn.pageInfo?.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
  return out;
}

const CARD_FIELDS = `slug pictureUrl gameplayTier gameplayTierStars anyPlayer { slug displayName }`;

// ---------- Pack check: would the bundle's packs finish your collection milestones? ----------
// Milestones: the Arcade board's collection tasks (progress / target, which players or teams count).
// Pack: the set's Platinum pack (Sorare's per-player draw odds for each slot). Simulated PACK_N packs at a time.
const PACK_N = 10, PACK_SIMS = 4000;
const REWARD_FIELDS = `__typename ... on InGameCurrencyRewardConfig { amount currency } ... on CoinRewardConfig { amount currency }
  ... on MonetaryRewardConfig { amount { eurCents } } ... on CardPacksRewardConfig { cardPack { title } }
  ... on CardShardRewardConfig { quantity } ... on CardRewardConfig { quality rarity }`;
const TASK_FIELDS = `__typename
  ... on CardsCountTargetTask { id title description progress target completedAt players { slug } specifiedTeams { slug name } rewardConfigs { ${REWARD_FIELDS} }
    relatedPackConfigs { slug title quality cardsCount } }
  ... on CompleteCollectionsCountTargetTask { id title description progress target completedAt rewardConfigs { ${REWARD_FIELDS} } }
  ... on CardsCountTask { id description progress completedAt rewardConfigs { ${REWARD_FIELDS} } }`;
async function fetchPackCheck(ownedSlugs) {
  const r = { errors: [] };
  const step = async (name, fn) => { try { return await fn(); } catch (e) { r.errors.push(`${name}: ${e.message.slice(0, 160)}`); return null; } };
  const [tasksData, stepPacks] = await Promise.all([
    step("milestones", async () => (await gql(`query { currentUser { setBoard(mode: CAREER, sport: NBA) { myCollectionTasks { ${TASK_FIELDS} } } } }`)).currentUser?.setBoard?.myCollectionTasks || []),
    step("packs on sale", async () => (await gql(`query { currentUser { setBoard(mode: CAREER, sport: NBA) { myCurrentStep {
      ... on CareerStep { cardPacks { slug title quality cardsCount } } } } } }`)).currentUser?.setBoard?.myCurrentStep?.cardPacks || []),
  ]);
  r.tasks = (tasksData || []).filter((t) => t?.id);
  const packs = [...(stepPacks || []), ...r.tasks.flatMap((t) => t.relatedPackConfigs || [])];
  const pk = packs.find((x) => x?.quality === "PLATINUM") || packs.find((x) => /platinum/i.test(x?.title || ""));
  r.packsSeen = [...new Set(packs.map((x) => x?.title).filter(Boolean))];
  if (!pk) return r;
  r.pack = { slug: pk.slug, title: pk.title, cardsCount: pk.cardsCount || 5 };
  const slotsQ = Array.from({ length: r.pack.cardsCount }, (_, i) => `s${i}: slotGameplayTierOdds(slotIndex: ${i}) { probabilityBasisPoint
    playerOdds { probabilityBasisPoint player { slug displayName } team { slug } } }`).join("\n");
  const od = await step("pack odds", async () => (await gql(`query O($s: String!) { market { cardPack(slug: $s) { ${slotsQ} } } }`, { s: pk.slug })).market?.cardPack);
  if (!od) return r;
  // each slot: players and their draw chance (basis points -> share; the rest of the slot is "nobody new to count")
  r.slots = Array.from({ length: r.pack.cardsCount }, (_, i) => {
    const m = new Map();
    for (const tier of od[`s${i}`] || []) for (const po of tier.playerOdds || []) {
      const slug = po.player?.slug; if (!slug) continue;
      const cur = m.get(slug) || { slug, name: po.player.displayName, team: po.team?.slug, p: 0 };
      cur.p += (po.probabilityBasisPoint || 0) / 10000;
      m.set(slug, cur);
    }
    return [...m.values()];
  });
  // which players move each milestone: its players, else its teams' players, else any new player of the set
  const inPack = new Map(r.slots.flat().map((x) => [x.slug, x]));
  r.results = [];
  for (const t of r.tasks) {
    if (t.completedAt || t.target == null || t.progress >= t.target) continue;
    const teams = new Set((t.specifiedTeams || []).map((x) => x.slug));
    const listed = new Set((t.players || []).map((x) => x.slug));
    const counts = (slug) => !ownedSlugs.has(slug) && (listed.size ? listed.has(slug) : teams.size ? teams.has(inPack.get(slug)?.team) : true);
    const need = t.target - t.progress;
    const cum = r.slots.map((sl) => { const e = sl.filter((x) => counts(x.slug)); let c = 0; return e.map((x) => ({ slug: x.slug, c: (c += x.p) })); });
    let hit = 0, newSum = 0;
    for (let k = 0; k < PACK_SIMS; k++) {
      const got = new Set();
      for (let n = 0; n < PACK_N; n++) for (const sl of cum) {
        const u = Math.random();
        if (!sl.length || u >= sl[sl.length - 1].c) continue;
        let lo = 0, hi = sl.length - 1;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (sl[mid].c > u) hi = mid; else lo = mid + 1; }
        got.add(sl[lo].slug);
      }
      newSum += got.size;
      if (got.size >= need) hit++;
    }
    const eligible = new Set(cum.flat().map((x) => x.slug)).size;
    r.results.push({ title: t.title || t.description || "Milestone", progress: t.progress, target: t.target, need,
      chance: hit / PACK_SIMS, expNew: newSum / PACK_SIMS, eligible, rewards: t.rewardConfigs || [],
      basis: listed.size ? "its players" : teams.size ? "its teams" : "any player you don't own" });
  }
  r.results.sort((a, b) => b.chance - a.chance || a.need - b.need);
  return r;
}
function rewardText(rc) {
  return (rc || []).map((x) => x.__typename === "InGameCurrencyRewardConfig" || x.__typename === "CoinRewardConfig"
    ? `${x.amount} ${String(x.currency || "").toLowerCase().replace(/_/g, " ")}`
    : x.__typename === "MonetaryRewardConfig" && x.amount?.eurCents != null ? `€${(x.amount.eurCents / 100).toFixed(0)}`
    : x.__typename === "CardPacksRewardConfig" ? (x.cardPack?.title || "pack")
    : x.__typename === "CardShardRewardConfig" ? `${x.quantity} essence`
    : x.__typename === "CardRewardConfig" ? `${String(x.quality || x.rarity || "").toLowerCase()} card`
    : x.__typename.replace("RewardConfig", "")).join(" + ") || "–";
}

async function fetchProfile() {
  const res = { errors: [] };
  const step = async (name, fn) => { try { return await fn(); } catch (e) { res.errors.push(`${name}: ${e.message}`); console.log(`Profile ${name}: ${e.message}`); return null; } };
  const [ny, nm] = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date()).split("-").map(Number);
  const season = nm >= 10 ? ny : ny - 1;   // NBA season start year (2026 = 2026-27)
  const revealed = (yr) => step(`revealed ${yr}`, async () => {
    let total = null;
    const cards = await pagedNodes(`query R($after: String) { currentUser { revealedCardsSummary(seasonStartYear: ${yr}, sport: NBA) { totalCards
      cards(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${CARD_FIELDS} } } } } }`,
      (d) => { total = d.currentUser?.revealedCardsSummary?.totalCards ?? total; return d.currentUser?.revealedCardsSummary?.cards; }, 80);
    return { cards, total };
  });
  const [me, packs, bundles, pulled, rev0, rev1] = await Promise.all([
    step("profile", async () => (await gql(`query { currentUser { nickname pictureUrl
      setManagerProfileStats(sport: NBA) { label
        ... on CollectionCompletionManagerProfileStat { percentage }
        ... on BestScoreManagerProfileStat { taskLineup { score
          taskAppearances { score bonus anyPlayer { slug displayName } card { pictureUrl gameplayTierStars } } } } } } }`)).currentUser),
    step("packs", () => pagedNodes(`query P($after: String) { currentUser { packs(sport: NBA, first: 50, after: $after) {
      pageInfo { hasNextPage endCursor } nodes { id claimed cards { ${CARD_FIELDS} }
        commonPlayers { pictureUrl anyPlayer { slug displayName } } } } } }`, (d) => d.currentUser?.packs, 60)),
    // reward boxes: a slot can hold a card or a whole pack
    step("reward boxes", () => pagedNodes(`query B($after: String) { currentUser { probabilisticBundles(sport: NBA, first: 50, after: $after) {
      pageInfo { hasNextPage endCursor } nodes { id opened
        items { ... on ProbabilisticBundleSlotCardItem { anyCard { ${CARD_FIELDS} } }
                ... on ProbabilisticBundleSlotPackItem { pack { id cards { ${CARD_FIELDS} } } } } } } } }`, (d) => d.currentUser?.probabilisticBundles, 60)),
    step("pulled cards", () => pagedNodes(`query C($after: String) { currentUser { pulledCards(sport: NBA, first: 100, after: $after) {
      pageInfo { hasNextPage endCursor } nodes { ${CARD_FIELDS} } } } }`, (d) => d.currentUser?.pulledCards, 60)),
    revealed(season), revealed(season - 1),
  ]);
  // essence you got from scrapping (only needed when the packs don't list their common players)
  const essence = await step("essence history", () => pagedNodes(`query E($after: String) { currentUser {
    cardShardsHistoryTransactions(rarity: common, sport: NBA, filterBy: CREDIT, first: 100, after: $after) {
      pageInfo { hasNextPage endCursor } nodes { __typename date label description totalQuantity quantityByFlavour { count displayName slug } } } } }`,
    (d) => d.currentUser?.cardShardsHistoryTransactions, 60)) || [];
  const owned = await step("your cards", async () => new Set((await fetchCards()).map((c) => c?.anyPlayer?.slug).filter(Boolean)));
  const packCheck = await step("pack check", () => fetchPackCheck(owned || new Set()));
  return Object.assign(res, { me, packs: packs || [], bundles: bundles || [], pulled: pulled || [], revealed: [rev0, rev1].filter(Boolean), essence, season, packCheck });
}

function profileHtml(P) {
  const me = P.me || {};
  const opened = P.packs.filter((pk) => pk.claimed !== false);
  // every card you got, from every list Sorare keeps (packs, reward boxes, card pulls, cards revealed per
  // season), each card counted once even when two lists hold it; then players ranked by how many
  const seen = new Map(), from = { packs: 0, boxes: 0, pulls: 0, revealed: 0, scrapped: 0 };
  const add = (c, src) => { if (c?.slug && c.anyPlayer?.slug && !seen.has(c.slug)) { seen.set(c.slug, c); from[src]++; } };
  const packIds = new Set();
  for (const pk of opened) { packIds.add(pk.id); for (const c of pk.cards) add(c, "packs"); }
  for (const b of P.bundles) if (b.opened !== false) for (const it of b.items || []) {
    if (it.anyCard) add(it.anyCard, "boxes");
    if (it.pack && !packIds.has(it.pack.id)) for (const c of it.pack.cards || []) add(c, "boxes");
  }
  for (const c of P.pulled) add(c, "pulls");
  for (const r of P.revealed) for (const c of r.cards || []) add(c, "revealed");
  // players you scrapped for essence: no card is left, so they come from each pack's list of common players
  // (kept and scrapped); a pack's player counts as many times as the more complete of its two lists says
  const scrapped = [];
  for (const pk of opened) {
    const kept = new Map(), drawn = new Map();
    for (const c of pk.cards) if (c.anyPlayer?.slug) kept.set(c.anyPlayer.slug, (kept.get(c.anyPlayer.slug) || 0) + 1);
    for (const cp of pk.commonPlayers || []) if (cp.anyPlayer?.slug) drawn.set(cp.anyPlayer.slug, { n: (drawn.get(cp.anyPlayer.slug)?.n || 0) + 1, cp });
    for (const [slug, d] of drawn) for (let i = kept.get(slug) || 0; i < d.n; i++)
      scrapped.push({ anyPlayer: d.cp.anyPlayer, pictureUrl: d.cp.pictureUrl });
  }
  // no lists in the packs: essence entries that name a player you've had
  if (!scrapped.length && P.essence?.length) {
    const names = new Map();
    for (const c of seen.values()) names.set(c.anyPlayer.displayName, c);
    for (const e of P.essence) {
      const text = `${e.label || ""} ${e.description || ""} ${(e.quantityByFlavour || []).map((q) => `${q.displayName} ${q.slug}`).join(" ")}`;
      for (const [nm, c] of names) if (nm && text.includes(nm)) { scrapped.push({ anyPlayer: c.anyPlayer, pictureUrl: c.pictureUrl }); break; }
    }
  }
  from.scrapped = scrapped.length;
  const byPlayer = new Map();
  for (const c of [...seen.values(), ...scrapped]) {
    const k = c.anyPlayer?.slug; if (!k) continue;
    const e = byPlayer.get(k) || { name: c.anyPlayer.displayName, n: 0, picture: c.pictureUrl, stars: c.gameplayTierStars ?? TIER_STARS[c.gameplayTier] };
    e.n++; if (c.pictureUrl) e.picture = c.pictureUrl;
    byPlayer.set(k, e);
  }
  const top = [...byPlayer.values()].sort((a, b) => b.n - a.n).slice(0, 5);
  const stats = me.setManagerProfileStats || [];
  const done = stats.find((x) => typeof x.percentage === "number");
  const box = (inner) => `<div class="pbox">${inner}</div>`;
  let h = `<div class="phead" style="justify-content:center">${me.pictureUrl ? `<img class="pcard" style="width:64px;border-radius:50%" src="${pesc(me.pictureUrl)}" alt="">` : ""}
    <div><div class="ptitle">${pesc(me.nickname || "You")}</div><div class="psub">NBA · Sorare profile</div></div></div>`;
  h += box(`<div class="pgrid c2" style="text-align:center">
    <div><div class="n">${opened.length}</div><div class="l">packs opened</div></div>
    <div><div class="n">${done ? `${Math.round(done.percentage * 100)}%` : "–"}</div><div class="l">collection completed</div></div></div>`);
  const revTotal = P.revealed.reduce((t, r) => t + (r.total || 0), 0);
  const srcLine = `${seen.size + from.scrapped} players unpacked: ${from.packs} kept from packs, ${from.scrapped} scrapped for essence, ${from.boxes} from reward boxes, ${from.pulls} from card pulls, ${from.revealed} more from cards revealed${revTotal ? ` (Sorare says ${revTotal} cards revealed in the last two seasons)` : ""}${!from.scrapped ? " · Sorare didn't list the scrapped ones" : ""}`;
  if (top.length) h += box(`<div class="pl" style="margin-bottom:6px">Most pulled players (kept or scrapped)</div><div class="row sm">${top.map((t) =>
    `<div class="card"><div class="cimg">${t.picture ? `<img src="${pesc(t.picture)}" alt="">` : `<div class="noimg">${pesc(t.name)}</div>`}</div>
      <div class="badge"><div class="top">${t.stars ? `${t.stars}★` : ""}</div><div class="mid">${t.n}</div><div class="range">${t.n === 1 ? "pull" : "pulls"}</div></div></div>`).join("")}</div>
    <div class="pl" style="margin-top:6px;font-size:11px">${pesc(srcLine)}</div>`);
  const bs = stats.find((x) => x.taskLineup);
  if (bs) h += box(`<div class="prow"><span>${pesc(bs.label || "Best lineup")}</span><b>${Math.round(bs.taskLineup.score)} pts</b></div>
    <div class="row sm">${bs.taskLineup.taskAppearances.map((a) => `<div class="card"><div class="cimg">${a.card?.pictureUrl ? `<img src="${pesc(a.card.pictureUrl)}" alt="">` : `<div class="noimg">${pesc(a.anyPlayer?.displayName || "")}</div>`}</div>
      <div class="badge"><div class="mid">${a.score != null ? Math.round(a.score) : "–"}</div></div></div>`).join("")}</div>`);
  const pc = P.packCheck;
  if (pc) {
    const pct = (x) => `${Math.round(x * 100)}%`;
    h += `<div class="box"><div class="pl" style="margin-bottom:6px">Pack check: ${PACK_N} × ${pesc(pc.pack?.title || "Platinum pack")}</div>`;
    if (!pc.pack) h += `<div class="pl">No Platinum pack found on sale${pc.packsSeen?.length ? ` (seen: ${pesc(pc.packsSeen.join(", "))})` : ""}</div>`;
    else if (!pc.results?.length) h += `<div class="pl">${pc.tasks?.length ? "All your collection milestones are done, or none can move with new cards" : "No collection milestones found"}</div>`;
    else h += pc.results.slice(0, 10).map((x) => `<div style="display:flex;justify-content:space-between;gap:8px;padding:5px 0;border-top:1px solid rgba(255,255,255,.08)">
        <div style="min-width:0"><div style="font-size:13px;font-weight:700">${pesc(x.title)}</div>
          <div class="pl">${x.progress}/${x.target} · needs ${x.need} new · reward ${pesc(rewardText(x.rewards))}</div>
          <div class="pl">expect ${x.expNew.toFixed(1)} new from the packs (counting ${pesc(x.basis)}; ${x.eligible} in the pack)</div></div>
        <div style="font-size:20px;font-weight:800;color:${x.chance >= 0.5 ? "#7CFC9A" : x.chance >= 0.15 ? "#ffd54a" : "#ff8a8a"}">${pct(x.chance)}</div></div>`).join("") +
      `<div class="pl" style="margin-top:6px;font-size:11px">Chance the ${PACK_N} packs alone finish each milestone, from Sorare's per-player odds; a player counts once, only if you don't own him now.</div>`;
    if (pc.errors?.length) h += `<div class="pl" style="font-size:11px;color:#ffb84a">${pesc(pc.errors.join(" · ")).slice(0, 240)}</div>`;
    h += `</div>`;
  }
  if (P.errors.length) h += `<div class="crit" style="font-size:11px">Couldn't read: ${pesc(P.errors.join(" · ")).slice(0, 300)}</div>`;
  return h;
}

// ---------- Simulation and optimiser ----------
const QS = [0.1, 0.25, 0.5, 0.75, 0.9];

// One player's simulated scores (edition bonus applied), from his 10/25/50/75/90% values.
function simulatePlayer(p, n) {
  const q = [p.q10, p.q25, p.q50, p.q75, p.q90];
  const lo = q[0] - 1.5 * (q[1] - q[0]);
  const xs = [lo, ...q];
  const ps = [0, ...QS];
  const tail = q[4] - q[3];
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const u = Math.random();
    let v;
    if (u > 0.9) {
      v = q[4] - 1.07 * Math.log(1 - Math.random()) * tail;  // exponential tail above 90%
    } else {
      let k = 0;
      while (k < ps.length - 2 && u > ps[k + 1]) k++;
      v = xs[k] + (u - ps[k]) / (ps[k + 1] - ps[k]) * (xs[k + 1] - xs[k]);
    }
    out[i] = v * p.bonus;
  }
  return out;
}

// Best total of `values` with exactly TEAM_SIZE players and <= MAX_HALF_STARS (banned skipped).
// exact chance a player's score reaches T, from the same range shape simulatePlayer draws from
// (straight lines between the range points, exponential tail above the 90% point), no bonus
function chanceAtLeast(p, T) {
  const q = [p.q10, p.q25, p.q50, p.q75, p.q90];
  const xs = [q[0] - 1.5 * (q[1] - q[0]), ...q], ps = [0, ...QS];
  const tail = q[4] - q[3];
  if (T > q[4]) return tail > 0 ? 0.1 * Math.exp(-(T - q[4]) / (1.07 * tail)) : 0;
  if (T <= xs[0]) return 1;
  for (let k = 0; k < 5; k++) {
    if (T <= xs[k + 1]) {
      const w = xs[k + 1] - xs[k];
      return 1 - (w > 0 ? ps[k] + (T - xs[k]) / w * (ps[k + 1] - ps[k]) : ps[k + 1]);
    }
  }
  return 0.1;
}

// exact average of the same range shape (no bonus): the number the simulated nights average to
function rangeMean(p) {
  const q = [p.q10, p.q25, p.q50, p.q75, p.q90];
  const xs = [q[0] - 1.5 * (q[1] - q[0]), ...q], ps = [0, ...QS];
  let m = 0;
  for (let k = 0; k < 5; k++) m += (ps[k + 1] - ps[k]) * (xs[k] + xs[k + 1]) / 2;
  return m + 0.1 * (q[4] + 1.07 * Math.max(0, q[4] - q[3]));
}

// whole numbers that add up to the rounded total (largest remainders get the extra points)
function roundToTotal(vals) {
  const total = Math.round(vals.reduce((a, v) => a + v, 0));
  const fl = vals.map(Math.floor);
  let left = total - fl.reduce((a, v) => a + v, 0);
  vals.map((v, i) => [v - fl[i], i]).sort((a, b) => b[0] - a[0]).forEach(([, i]) => { if (left > 0) { fl[i]++; left--; } });
  return { ints: fl, total };
}

function knapsack(values, halfStars, banned) {
  const n = values.length, K = TEAM_SIZE, S = MAX_HALF_STARS, NEG = -1e18, W = S + 1, L = (K + 1) * W;
  let dp = new Float64Array(L).fill(NEG), nd = new Float64Array(L);
  dp[0] = 0;
  const take = new Uint8Array(n * L);   // take[i*L + k*W + s]: player i taken at k players, s half-stars
  for (let i = 0; i < n; i++) {
    if (banned && banned.has(i)) continue;
    const st = halfStars[i], v = values[i], base = i * L;
    nd.set(dp);
    for (let k = K; k >= 1; k--) {
      for (let s = st; s <= S; s++) {
        const c = dp[(k - 1) * W + s - st];
        if (c > NEG / 2 && c + v > nd[k * W + s]) { nd[k * W + s] = c + v; take[base + k * W + s] = 1; }
      }
    }
    const t = dp; dp = nd; nd = t;
  }
  let bestS = -1, best = NEG / 2;
  for (let s = 0; s <= S; s++) if (dp[K * W + s] > best) { best = dp[K * W + s]; bestS = s; }
  if (bestS < 0) return null;
  const team = [];
  let k = K, s = bestS;
  for (let i = n - 1; i >= 0 && k > 0; i--) {
    if (take[i * L + k * W + s]) { team.push(i); s -= halfStars[i]; k--; }
  }
  return team.sort((a, b) => a - b);
}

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

function bestLineup(pool, target, shared = null) {
  if (pool.length < TEAM_SIZE) return null;
  // shared: simulated nights already drawn for the first players of this pool (the Today view's), reused so
  // the same lineup gets exactly the same chance in both views
  const sims = pool.map((p, i) => shared?.[i] || simulatePlayer(p, N_SIMS));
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
  if (!best) return null;
  // finish with single swaps on the same simulated nights: keep any swap that raises the chance,
  // so no one-card change can beat the suggestion (the player panel checks swaps on these nights too)
  const half = pool.map((r) => Math.round(r.stars * 2));

  const restSum = new Float64Array(N_SIMS);
  const scoreWith = (k) => {
    const s = sims[k];
    let hits = 0, sum = 0;
    for (let i = 0; i < N_SIMS; i++) { const tot = restSum[i] + s[i]; sum += tot; if (tot >= target) hits++; }
    return { p: hits / N_SIMS, mean: sum / N_SIMS };
  };
  for (let round = 0; round < 6; round++) {
    let improved = false;
    for (const out of [...best.team]) {
      const rest = best.team.filter((i) => i !== out);
      const used = rest.reduce((a, i) => a + half[i], 0);
      restSum.fill(0);
      for (const j of rest) { const s = sims[j]; for (let i = 0; i < N_SIMS; i++) restSum[i] += s[i]; }
      for (let k = 0; k < pool.length; k++) {
        if (best.team.includes(k) || used + half[k] > MAX_HALF_STARS) continue;
        const team = [...rest, k].sort((a, b) => a - b);
        const r = scoreWith(k);
        if (r.p > best.p || (r.p === best.p && r.mean > best.mean + 0.5)) { best = { team, ...r }; improved = true; break; }
      }
      if (improved) break;
    }
    if (!improved) break;
  }
  best.sims = sims;
  return best;
}

function correctedChance(p, target, cal) {
  const c = Math.min(Math.max(p, 1e-3), 1 - 1e-3);
  const z = cal.a * Math.log(c / (1 - c)) + cal.b * target / 100 + cal.c;
  return 1 / (1 + Math.exp(-z));
}

// Team chance shown before games: the simulated chance corrected on past nights replayed with made-up
// squads (step 15 on GitHub), like the Arcade's; the raw one runs high. The lineup choice is unchanged:
// the correction keeps the order of chances.
let TEAM_CAL = null;
const teamChance = (p) => (TEAM_CAL && SQUAD_TARGET ? correctedChance(p, SQUAD_TARGET, TEAM_CAL) : p);
let SQUAD_TARGET = null;

// ---------- Team mode (Sorare "squad"): the top 3 lineups of the squad count ----------
async function fetchSquad() {
  try {
    const q = (live) => `query { currentUser { slug nickname squad(sport: NBA) { playsCurrentMatchday captain { slug nickname } }
      setBoard(mode: SQUAD, sport: NBA) { title myCurrentStep { id level target state
      myLineups { ... on TaskLineupInterface { id hasLiveGames taskAppearances { index bonus ${live ? LIVE_FIELDS : ""}
        anyPlayer { slug displayName gameplayTierStars(gameMode: SET) averageScore(type: LAST_TEN_PLAYED_SO5_AVERAGE_SCORE) } pictureUrl } } }
      ... on SquadStep { acknowledged squadLeaderboardLineups(top: 10) { lineup { ... on TaskLineup { id
        user { slug nickname } taskAppearances { index bonus ${live ? LIVE_FIELDS : ""}
          anyPlayer { slug displayName gameplayTierStars(gameMode: SET) averageScore(type: LAST_TEN_PLAYED_SO5_AVERAGE_SCORE) } pictureUrl } } } } } } } } }`;
    const d = (await gqlLive(q(true), q(false), "Squad")).currentUser;
    const st = d?.setBoard?.myCurrentStep;
    if (!st) return null;
    const lineups = (st.squadLeaderboardLineups || []).map((e) => e.lineup).filter((l) => l?.taskAppearances?.length)
      .map((l) => ({ user: l.user?.nickname || "?", mine: l.user?.slug === d.slug,
        players: [...l.taskAppearances].sort((a, b) => a.index - b.index).map((a) => ({ slug: a.anyPlayer?.slug, name: a.anyPlayer?.displayName,
          bonus: a.bonus ?? 1, stars: a.anyPlayer?.gameplayTierStars, avg10: a.anyPlayer?.averageScore ?? null, picture: a.pictureUrl || null, live: parseLive(a) })) }));
    return { title: d.setBoard.title || "Squad", target: st.target, level: st.level, state: st.state, acknowledged: st.acknowledged ?? null, lineups,
      stepId: st.id, myLineupId: (st.myLineups || []).find((l) => l?.id)?.id || null, me: d.nickname || "You",
      mySub: (() => {
        const l = (st.myLineups || []).find((x) => x?.taskAppearances?.length);
        if (!l) return null;
        const players = [...l.taskAppearances].sort((a, b) => a.index - b.index).map((a) => ({
          slug: a.anyPlayer?.slug, name: a.anyPlayer?.displayName, stars: a.anyPlayer?.gameplayTierStars,
          bonus: a.bonus ?? 1, avg10: a.anyPlayer?.averageScore ?? null, picture: a.pictureUrl || null, live: parseLive(a) }));
        players.live = !!l.hasLiveGames;
        return players;
      })(),
      play: d.squad?.playsCurrentMatchday ?? null, captain: d.squad?.captain?.nickname || null,
      iAmCaptain: !!d.squad?.captain?.slug && d.squad.captain.slug === d.slug };
  } catch (e) { console.log("Squad not available: " + e.message); return null; }
}

// A missed Squad step waits for RETRY in the app before the squad starts again at step 1. That button
// acknowledges the failed step; the script does the same, then reads the squad again.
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

// Best lineup for the squad: highest chance that the squad's top 3 lineups reach the step target.
// Every player is simulated once and shared, so a player in two lineups moves in both.
function teamPlan(pool, squad, tonight, liveInj, liveProj, fixed = null) {
  const w = tonight.blend_w ?? 0.6, T = squad.target, N = N_SIMS;
  const bySlug = new Map(tonight.players.map((p) => [p.player_slug, p]));
  const raw = new Map();  // slug -> simulated scores without edition bonus
  const zeros = new Float64Array(N);
  const rawSim = (slug, row) => {
    if (!raw.has(slug)) raw.set(slug, row ? simulatePlayer({ ...row, bonus: 1 }, N) : zeros);
    return raw.get(slug);
  };
  // a teammate's player: tonight's range with the same live re-mix; ruled out -> 0
  const liveRow = (slug) => {
    const t = bySlug.get(slug);
    if (!t) return null;
    if (hasStarted(t)) return t;  // game under way: its range as it stood before tip-off
    const inj = liveInj ? (liveInj.get(normName(t.name)) || "None") : t.injury;
    if (inj === "Out" || inj === "Doubtful") return null;
    const proj = liveProj?.get(slug);
    const sh = proj != null && t.model_mean != null ? w * t.model_mean + (1 - w) * proj - t.mean : 0;
    return { ...t, q10: t.q10 + sh, q25: t.q25 + sh, q50: t.q50 + sh, q75: t.q75 + sh, q90: t.q90 + sh, mean: t.mean + sh };
  };
  for (const r of pool) raw.set(r.player_slug, simulatePlayer({ ...r, bonus: 1 }, N));  // your players (already live)
  const lineupTotal = (players) => {
    const tot = new Float64Array(N);
    for (const pl of players) {
      const s = raw.has(pl.slug) ? raw.get(pl.slug) : rawSim(pl.slug, liveRow(pl.slug));
      for (let i = 0; i < N; i++) tot[i] += s[i] * pl.bonus;
    }
    return tot;
  };
  const others = squad.lineups.filter((l) => !l.mine).map((l) => ({ ...l, tot: lineupTotal(l.players) }));
  const a1 = new Float64Array(N), a2 = new Float64Array(N), a3 = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    let x = 0, y = 0, z = 0;
    for (const o of others) { const v = o.tot[i]; if (v > x) { z = y; y = x; x = v; } else if (v > y) { z = y; y = v; } else if (v > z) z = v; }
    a1[i] = x; a2[i] = y; a3[i] = z;
  }
  // team clears if the others' top 3 already do, or if your lineup beats their 3rd and closes the gap
  const chanceWith = (M) => {
    let hits = 0;
    for (let i = 0; i < N; i++) if (a1[i] + a2[i] + a3[i] >= T || (M[i] > a3[i] && a1[i] + a2[i] + M[i] >= T)) hits++;
    return hits / N;
  };
  const p0 = chanceWith(zeros);
  // candidates: as for Arcade, plus bolder ones, with and without your teammates' players
  const half = pool.map((p) => Math.round(p.stars * 2));
  const theirs = new Set(others.flatMap((o) => o.players.map((p) => p.slug)));
  const banTheirs = new Set(pool.map((p, i) => (theirs.has(p.player_slug) ? i : -1)).filter((i) => i >= 0));
  const found = new Map();
  const add = (t) => { if (t) found.set(t.join(","), t); };
  for (const ban of [null, banTheirs]) {
    for (let j = 0; j < 15; j++) {
      const wt = -0.6 + (3.6 * j) / 14;
      const vals = pool.map((p) => p.bonus * (p.q50 + wt * (p.q90 - p.q50)));
      const best = knapsack(vals, half, ban);
      add(best);
      if (best) for (const i of best) add(knapsack(vals, half, new Set([...(ban || []), i])));
    }
  }
  let best = null;
  if (fixed) {
    // your lineup is locked: score it as submitted, with each player's pre-game range
    const M = new Float64Array(N);
    for (const r of fixed) {
      if (r.missing) continue;
      const sim = simulatePlayer({ ...r, bonus: 1 }, N);
      for (let i = 0; i < N; i++) M[i] += sim[i] * r.bonus;
    }
    best = { team: null, p: chanceWith(M), mean: M.reduce((a, b) => a + b, 0) / N, M };
  }
  if (!fixed) for (const team of found.values()) {
    const M = new Float64Array(N);
    for (const j of team) { const s = raw.get(pool[j].player_slug); for (let i = 0; i < N; i++) M[i] += s[i] * pool[j].bonus; }
    const p = chanceWith(M);
    const mean = M.reduce((a, b) => a + b, 0) / N;
    if (!best || p > best.p || (p === best.p && mean > best.mean)) best = { team, p, mean, M };
  }
  // expected squad total: the top 3 lineups, your suggested one included
  if (best) {
    let sum = 0;
    for (let i = 0; i < N; i++) sum += a1[i] + a2[i] + a3[i] + Math.max(0, best.M[i] - a3[i]);
    best.teamMean = sum / N;
  }
  // how often each teammate's lineup ends up among the counted 3 (with your suggested lineup in)
  if (best) for (const o of others) {
    let c = 0;
    for (let i = 0; i < N; i++) {
      const v = o.tot[i];
      let above = (best.M[i] > v ? 1 : 0);
      for (const q of others) if (q !== o && q.tot[i] > v) above++;
      if (above < 3) c++;
    }
    o.counts = c / N;
    o.mean = o.tot.reduce((a, b) => a + b, 0) / N;
  }
  // your own lineup: how often it is among the counted 3
  if (best) {
    let c = 0;
    for (let i = 0; i < N; i++) {
      let above = 0;
      for (const q of others) if (q.tot[i] > best.M[i]) above++;
      if (above < 3) c++;
    }
    best.counts = c / N;
  }
  const minePosted = squad.lineups.find((l) => l.mine);
  const pMine = minePosted ? chanceWith(lineupTotal(minePosted.players)) : null;
  return { best, p0, pMine, others: others.sort((x, y) => (y.mean ?? 0) - (x.mean ?? 0)) };
}

// ---------- Build tonight's pool from your cards ----------
function buildPool(cards, tonight, liveInj, liveProj) {
  const w = tonight.blend_w ?? 0.6;
  const bySlug = new Map(tonight.players.map((p) => [p.player_slug, p]));
  const best = new Map();
  const notes = [];
  for (const c of cards) {
    const a = c?.anyPlayer;
    const bonus = c?.skinEdition?.bonus;
    if (!a?.slug || bonus == null || a.gameplayTierStars == null) continue;  // e.g. Limited cards
    const t = bySlug.get(a.slug);
    if (!t) continue;  // not playing tonight (or not in the model yet)
    if (hasStarted(t)) continue;  // his game has started: locked, can't be picked
    if (MANUAL_OUT.includes(a.displayName)) continue;
    const sorareFlag = (a.activeInjuries || []).length > 0;
    // live report decides when it has today's; otherwise the status inside tonight.json
    const injury = liveInj ? (liveInj.get(normName(a.displayName)) || "None") : t.injury;
    if (!USABLE.includes(injury)) { notes.push(`${a.displayName}: ${injury}`); continue; }
    if (injury === "None" && sorareFlag) { notes.push(`${a.displayName}: Sorare injury flag`); continue; }
    // re-mix our model with Sorare's live projection, shifting the whole range by the change
    let shift = 0;
    const proj = liveProj?.get(a.slug);
    if (proj != null && t.model_mean != null) shift = w * t.model_mean + (1 - w) * proj - t.mean;
    const row = { ...t, injury, mean: t.mean + shift, q10: t.q10 + shift, q25: t.q25 + shift, q50: t.q50 + shift,
      q75: t.q75 + shift, q90: t.q90 + shift, name: a.displayName, card_slug: c.slug || null, picture: c.pictureUrl || null, avg10: a.averageScore ?? null, proj: proj ?? null, stars: a.gameplayTierStars, bonus, edition: c.skinEdition.variantName || "" };
    const cur = best.get(a.slug);
    if (!cur || bonus > cur.bonus) best.set(a.slug, row);
  }
  return { pool: [...best.values()], notes };
}

// ---------- Main ----------
const t0 = Date.now();
const missing = ["sorare_email", "sorare_password", "sorare_api_key"].filter((k) => !Keychain.contains(k));
let token = null;
try {
  if (missing.length) throw new Error("No Sorare details saved on this phone yet.");
  token = await getToken();
} catch (e) {
  const a = new Alert();
  a.title = "Couldn't sign in to Sorare";
  a.message = `${e.message}\n\nRun NBA Arcade Setup (once on a new phone, or again after a password, API key or two-factor change), then run this again.`;
  a.addAction("OK");
  await a.presentAlert();
  Script.complete();
  return;
}
HEADERS = {
  "Content-Type": "application/json",
  "APIKEY": Keychain.get("sorare_api_key"),
  "Authorization": `Bearer ${token}`,
  "JWT-AUD": AUD,
};

// Everything below runs again when you pull the page down (startPage: the page you were on)
let RUN_LINES = [];
async function run(startPage, existingWv) {
  const t0 = Date.now();
  const todayET0 = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
  let [cards, board, tonight, liveInj, liveProj, background, squad, submitted, dailyPick, gamesToday, updated, tomorrowD] = await Promise.all(
    [fetchCards(), fetchBoard(), fetchTonight(), fetchInjuries(todayET0), fetchProjections(todayET0), fetchBackground(), fetchSquad(), fetchSubmitted(), fetchDailyPick(), fetchGamesToday(todayET0),
     existingWv ? null : UPDATE, fetchTomorrow()]);
  if (updated === "installed" && (await offerRestart()) === "restart") return "restart";

  // last night's Squad step: missed -> retry it (back to step 1) and carry on; cleared -> remind to claim the pack
  if (squad?.state === "FAILED" && squad.acknowledged !== true && squad.stepId) {
    try {
      await retrySquadStep(squad.stepId);
      console.log("Squad step missed: retried, back to step 1");
      squad = (await fetchSquad()) || squad;
      if (squad.state === "FAILED") squad.retryNote = "Missed last night: tap Retry in the Sorare app";
    } catch (e) {
      console.log("Squad retry failed: " + e.message);
      squad.retryNote = "Missed last night: tap Retry in the Sorare app";
    }
  }
  const squadClaim = squad?.state === "CLAIMABLE";
  TEAM_CAL = tonight?.team_calibration || null;
  SQUAD_TARGET = squad?.target || null;

  // Which night: after midnight in New York, last night's games can still be on. Until 3 hours after
  // last night's last tip-off the page stays on last night (live view); after that the daily refresh
  // is due, and until it lands the page says so.
  const tipsMs = (tonight.players || []).filter((p) => p.tip_et).map((p) => nyTime(p.tip_et).getTime());
  const lastTipMs = tipsMs.length ? Math.max(...tipsMs) : null;
  const prevNight = tonight.ok && tonight.date && tonight.date < todayET0;
  // still last night while it's under 3 hours since its last tip-off, or while Sorare says one of your
  // lineups is live (a long game, overtime), up to 6 hours after the last tip-off
  const yourLineupLive = !!(submitted?.live || squad?.mySub?.live);
  const lastNightOn = prevNight && lastTipMs != null &&
    (Date.now() < lastTipMs + 3 * 3600e3 || (yourLineupLive && Date.now() < lastTipMs + 6 * 3600e3));
  const refreshDueMs = prevNight && lastTipMs != null ? lastTipMs + 3 * 3600e3 : null;
  let refreshRunning = (prevNight && !lastNightOn) || (!tonight.ok && /is not for/.test(tonight.note || ""));
  const refreshLate = refreshRunning && refreshDueMs != null && Date.now() > refreshDueMs + 3 * 3600e3;
  const slateET = lastNightOn ? tonight.date : todayET0;
  if (lastNightOn) {
    [liveInj, liveProj, gamesToday] = await Promise.all([fetchInjuries(slateET), fetchProjections(slateET), fetchGamesToday(slateET)]);
  }
  const noGames = gamesToday === 0;  // only when the schedule was read and has no games
  if (noGames) refreshRunning = false;
  const singlePage = noGames || refreshRunning;

  const lines = [];
  const todayET = slateET;
  const ageMin = Math.round((Date.now() - new Date(tonight.generated_at_utc).getTime()) / 60000);
  let warn = "";
  if (noGames || refreshRunning) warn = "";
  else if (!tonight.ok) warn = `No ranges for tonight (${tonight.note || "no games?"})`;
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

  let result = null, chance = null, submittedTeam = null;
  const bySlugT = new Map((tonight.ok ? tonight.players : []).map((p) => [p.player_slug, p]));
  // tomorrow's games: usable when the file is for the day after tonight's slate
  const nextDayET = (() => { const d = new Date(slateET + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); })();
  // (after midnight in New York, while last night is still on, "tomorrow" is the new day)
  const tmw = tonight.ok && !refreshRunning && tomorrowD?.date === nextDayET ? tomorrowD : null;
  const tmwInj = liveInj?.tomorrow?.date === nextDayET ? liveInj.tomorrow : null;
  // a lineup can hold a player from tomorrow's games: his range comes from tomorrow's file
  if (tmw) for (const p of tmw.players) if (!bySlugT.has(p.player_slug)) bySlugT.set(p.player_slug, { ...p, day: 1 });
  const subRows = (submitted || []).map((a) => {
    const t = bySlugT.get(a.slug);
    return t ? { ...t, name: a.name, stars: a.stars, bonus: a.bonus, picture: a.picture, lv: a.live }
      : { player_slug: a.slug, name: a.name, stars: a.stars, bonus: a.bonus, picture: a.picture, lv: a.live, missing: true };
  });
  // locked once any of its players has started or played (a player from last night counts, with no game on now)
  const subLocked = tonight.ok && subRows.length > 0 && (!!submitted?.live || board?.myCurrentStep?.state === "LIVE" ||
    subRows.some((r) => (!r.missing && hasStarted(r)) || (r.lv && r.lv.state !== "pre")));
  const { pool, notes } = tonight.ok ? buildPool(cards, tonight, liveInj, liveProj) : { pool: [], notes: [] };
  if (subLocked) {
    // your submitted lineup already has a player in a game under way: show it as it stood before the games
    submittedTeam = subRows;
    const known = subRows.filter((r) => !r.missing);
    const r = lineupChance(known, target);
    result = { team: known.map((_, i) => i), p: r.p, mean: r.mean };
    chance = correctedChance(r.p, target, tonight.calibration);
    boardLine += " · games under way";
  } else if (tonight.ok) {
    result = bestLineup(pool, target);  // only players whose game hasn't started
    if (result) chance = correctedChance(result.p, target, tonight.calibration);
  }
  // with a locked lineup: a fresh "today" lineup beside it (its players can be picked again), to compare
  let resultFree = null, chanceFree = null;
  if (subLocked && tonight.ok) {
    resultFree = bestLineup(pool, target);
    if (resultFree) chanceFree = correctedChance(resultFree.p, target, tonight.calibration);
  }
  // "today + tomorrow": the same pool plus your players who play tomorrow and not tonight
  // (tomorrow's injury report decides who's out: Out, Doubtful and Questionable are left out, as tonight)
  let pool2 = null, result2 = null, chance2 = null, tmwNotes = [];
  if (tmw && step >= TWO_DAY_FROM_STEP) {
    const tonightSlugs = new Set(tonight.players.map((p) => p.player_slug));
    const b = buildPool(cards, tmw, tmwInj, null);
    tmwNotes = b.notes;
    pool2 = [...pool, ...b.pool.filter((r) => !tonightSlugs.has(r.player_slug)).map((r) => ({ ...r, day: 1 }))];
    result2 = bestLineup(pool2, target, (subLocked ? resultFree : result)?.sims);   // pool2 starts with today's pool
    if (result2) chance2 = correctedChance(result2.p, target, tonight.calibration);
  }

  // ---------- Daily pick ----------
  // edge = Sorare projection - last-10 average, still shown on the page; the pick itself is the
  // player with the highest chance of clearing (below).
  const pickPool = pool.filter((r) => r.proj != null && r.avg10 != null).map((r) => ({
    ...r,
    edge: r.proj - r.avg10,
    meets: r.proj - r.avg10 > MIN_DAILY_PICKER && r.proj > MIN_PROJECTED,
    pickScore: (r.proj - r.avg10 - MIN_DAILY_PICKER) * (r.proj - MIN_PROJECTED),
    shortfall: Math.max(0, MIN_DAILY_PICKER - (r.proj - r.avg10)) + Math.max(0, MIN_PROJECTED - r.proj),
  }));
  // chance of clearing: his score reaches both L10 + 7 and 20, drawn from his range (no bonus).
  // The suggestion is the player most likely to clear (beat the playbook rule on 199 past nights:
  // 64.3% vs 62.8% cleared); ties go to the playbook score. Worked out once per player and reused
  // by the title and the player panel, so they always agree.
  const pickChanceCache = new Map();
  function pickChanceOf(r) {
    if (!r || r.avg10 == null) return null;
    const src = r.q10 != null ? r : bySlugT.get(r.player_slug);
    if (!src || src.q10 == null) return null;
    const key = r.player_slug + "|" + r.avg10;
    if (pickChanceCache.has(key)) return pickChanceCache.get(key);
    const need = Math.max(r.avg10 + MIN_DAILY_PICKER, MIN_PROJECTED);
    const c = chanceAtLeast(src, need);
    pickChanceCache.set(key, c);
    return c;
  }
  for (const r of pickPool) r.chance = pickChanceOf(r);
  let picker = [...pickPool].filter((r) => r.chance != null)
    .sort((a, b) => b.chance - a.chance || b.pickScore - a.pickScore)[0] || null;
  let pickLocked = false;
  if (dailyPick) {
    const t = bySlugT.get(dailyPick.slug);
    pickLocked = dailyPick.locked || (dailyPick.gameStatus && dailyPick.gameStatus !== "scheduled") || hasStarted(t);
    if (pickLocked) {
      const cardAvg = cards.map((c) => c?.anyPlayer).find((a) => a?.slug === dailyPick.slug)?.averageScore;
      const proj = liveProj?.get(dailyPick.slug) ?? null;
      const avg10 = dailyPick.avg10 ?? cardAvg ?? null;
      const edge = proj != null && avg10 != null ? proj - avg10 : null;
      picker = { player_slug: dailyPick.slug, name: dailyPick.name, picture: dailyPick.picture || null,
        team: t?.team || "", opp: t?.opp || "", home: t?.home ?? 1, injury: t?.injury || "None",
        proj, avg10, edge, meets: edge != null && edge > MIN_DAILY_PICKER && proj > MIN_PROJECTED };
    }
  }

  // chance the daily pick clears: his score reaches both L10 + 7 and 20, drawn from his range like the Arcade chance
  const pickChance = pickChanceOf(picker);

  // ---------- Team plan ----------
  const myTeamLineup = squad?.lineups.find((l) => l.mine) || (squad?.mySub ? { user: squad.me, mine: true, players: squad.mySub } : null);
  const myTeamRows = (squad?.mySub || []).map((a) => {
    const t = bySlugT.get(a.slug);
    return t ? { ...t, name: a.name, stars: a.stars, bonus: a.bonus, picture: a.picture, lv: a.live }
      : { player_slug: a.slug, name: a.name, stars: a.stars, bonus: a.bonus, picture: a.picture, lv: a.live, missing: true };
  });
  const myTeamStarted = !!myTeamLineup && (!!squad?.mySub?.live || myTeamLineup.players.some((pl) => { const t = bySlugT.get(pl.slug); return t && hasStarted(t); }));
  const teamLocked = myTeamStarted && myTeamRows.some((r) => !r.missing);
  const plan = squad && !squadClaim && !squad.retryNote && squad.play !== false && tonight.ok && (teamLocked || pool.length >= TEAM_SIZE)
    ? teamPlan(pool, squad, tonight, liveInj, liveProj, teamLocked ? myTeamRows : null) : null;
  const suggestedSlugs = plan?.best?.team ? plan.best.team.map((i) => pool[i].player_slug).sort().join(",") : "";
  const myTeamSlugs = myTeamLineup ? myTeamLineup.players.map((pl) => pl.slug).sort().join(",") : "";
  const teamSame = !!myTeamLineup && myTeamSlugs === suggestedSlugs;
  // Arcade: a button sends the suggested lineup to Sorare when yours is missing or different
  // (before any of your lineup's games start; replaces yours, so no extra life is used)
  const arcSuggested = !submittedTeam && result ? result.team.map((i) => pool[i]) : null;
  const arcKey = (rows) => rows.map((r) => `${r.player_slug || r.slug}@${Math.round((r.bonus || 1) * 100)}`).sort().join(",");
  const arcSame = !!arcSuggested && !!submitted?.length && arcKey(arcSuggested) === arcKey(submitted);
  const showArcSubmit = !!arcSuggested && !arcSame && !!board?.myCurrentStep?.id &&
    arcSuggested.every((r) => r.card_slug) && !/^(LIVE|DONE|COMPLETED|FAILED|LOST|WON)$/.test(board.myCurrentStep.state || "");
  // card width leaving room for `extra` px of lines under the Arcade cards ("" = the default width)
  const cwFor = (extra) => (extra ? `min(31vw, 124px, calc((100vh - ${(warn ? 416 : 388) + extra}px) * 0.31))` : "");
  let arcInjRows = 0;   // set when the page is built
  const showTeamSubmit = squad?.play === true && !!plan?.best?.team && !myTeamStarted && !teamSame && !!squad.stepId;
  const teamCards = teamLocked ? myTeamRows : plan?.best ? plan.best.team.map((i) => pool[i]).sort((a, b) => b.mean * b.bonus - a.mean * a.bonus) : [];

  // ---------- Live: where tonight stands once games are under way ----------
  // Each player: his score so far (Sorare, edition bonus included) + a share of his pre-game range
  // for the part of the game still to play (from the quarter). Not started: whole range. Final: fixed.
  const LIVE_N = 4000;
  const baseCache = new Map();
  const baseSim = (slug) => {
    if (!baseCache.has(slug)) { const t = bySlugT.get(slug); baseCache.set(slug, t ? simulatePlayer({ ...t, bonus: 1 }, LIVE_N) : null); }
    return baseCache.get(slug);
  };
  const lineupLive = (players) => {
    const sims = new Float64Array(LIVE_N);
    let now = 0;
    for (const pl of players || []) {
      const lv = pl.live, base = baseSim(pl.slug), share = shareLeft(lv), sc = lv ? lv.score : 0;
      now += sc;
      for (let i = 0; i < LIVE_N; i++) sims[i] += sc + (base && share > 0 ? base[i] * pl.bonus * share : 0);
    }
    let m = 0; for (let i = 0; i < LIVE_N; i++) m += sims[i];
    return { now, sims, mean: m / LIVE_N };
  };
  const shareAbove = (sims, need) => { let h = 0; for (let i = 0; i < sims.length; i++) if (sims[i] >= need) h++; return h / sims.length; };

  // Arcade
  const arcadeLive = subLocked ? lineupLive(submitted) : null;
  if (arcadeLive) arcadeLive.p = shareAbove(arcadeLive.sims, target);

  // Team: every lineup in, yours included; the squad scores its best 3 on each simulated night
  let teamLive = null;
  if (squad && teamLocked && squad.mySub && (isLiveOn(squad.mySub) || squad.lineups.some((l) => isLiveOn(l.players)))) {
    const all = [...squad.lineups.filter((l) => !l.mine).map((l) => ({ user: l.user, players: l.players })),
      { user: squad.me, players: squad.mySub, me: true }].map((l) => ({ ...l, ...lineupLive(l.players), counts: 0 }));
    const T = squad.target;
    let hits = 0, topSum = 0;
    for (let i = 0; i < LIVE_N; i++) {
      const order = all.map((l, k) => [l.sims[i], k]).sort((a, b) => b[0] - a[0]);
      const tot = order.slice(0, 3).reduce((a, b) => a + b[0], 0);
      for (const [, k] of order.slice(0, 3)) all[k].counts++;
      topSum += tot;
      if (tot >= T) hits++;
    }
    for (const l of all) l.counts /= LIVE_N;
    const byNow = [...all].sort((a, b) => b.now - a.now);
    byNow.slice(0, 3).forEach((l) => { l.topNow = true; });
    teamLive = { all, p: hits / LIVE_N, mean: topSum / LIVE_N, now: byNow.slice(0, 3).reduce((a, b) => a + b.now, 0) };
  }

  // Daily pick: needs both his L10 + 7 and 20
  let pickLive = null;
  if (pickLocked && dailyPick?.live && dailyPick.live.state !== "pre") {
    const need = Math.max((picker?.avg10 ?? dailyPick.avg10 ?? 0) + MIN_DAILY_PICKER, MIN_PROJECTED);
    const l = lineupLive([{ slug: dailyPick.slug, bonus: 1, live: dailyPick.live }]);
    pickLive = { ...l, need, p: shareAbove(l.sims, need), lv: dailyPick.live };
  }

  // ---------- Output ----------
  const pct = (x) => `${Math.round(x * 100)}%`;
  const team = submittedTeam ? submittedTeam.filter((r) => arcadeLive || !r.missing).sort((a, b) => (b.mean ?? 0) * b.bonus - (a.mean ?? 0) * a.bonus)
    : result ? result.team.map((i) => pool[i]).sort((a, b) => b.mean * b.bonus - a.mean * a.bonus) : [];
  const missingSub = submittedTeam ? submittedTeam.filter((r) => r.missing).map((r) => r.name) : [];
  if (missingSub.length) warn = (warn ? warn + " · " : "") + `no pre-game range for ${missingSub.join(", ")}`;
  const title = submittedTeam ? "Pre-game chance" : "Chance of clearing";
  const gamesStarted = tonight.ok ? new Set(tonight.players.filter(hasStarted).map((p) => [p.team, p.opp].sort().join("-"))).size : 0;
  if (tonight.ok && gamesStarted >= (tonight.games || 99) && /min old$/.test(warn)) warn = "";
  if (noGames) lines.push("No games for today");
  lines.push(boardLine);
  // each card shows his average score (bonus included); the cards add up to the expected total
  const shownAvg = new Map();
  let expected = result ? Math.round(result.mean) : null;
  const avgRows = team.filter((p) => !p.missing && p.q10 != null);
  if (result && avgRows.length) {
    const r = roundToTotal(avgRows.map((p) => rangeMean(p) * p.bonus));
    avgRows.forEach((p, i) => shownAvg.set(p, r.ints[i]));
    if (avgRows.length === team.length) expected = r.total;
  }
  const sign = result ? (expected > target ? ">" : expected < target ? "<" : "=") : "";
  if (result) {
    lines.push(`${title} ${target}: ${pct(chance)}${submittedTeam ? " (your submitted lineup, games under way)" : ""}`);
    lines.push(`Expected ${expected} ${sign} Target ${target}`);
    for (const p of team) {
      const game = p.home !== 0 ? `${p.team} v ${p.opp}` : `${p.opp} v ${p.team}`;  // home team first
      lines.push(`${p.name} ${p.stars}★ (${game}) · ${Math.round(p.q10 * p.bonus)}–${Math.round(p.q90 * p.bonus)}, avg ${shownAvg.get(p) ?? Math.round(rangeMean(p) * p.bonus)}${p.injury !== "None" ? " · " + p.injury : ""}`);
    }
    lines.push(`Stars ${team.reduce((s, p) => s + p.stars, 0)}/16`);
  } else if (tonight.ok) {
    lines.push(`No valid lineup (${pool.length} of your players available tonight)`);
  }
  if (squad && squad.play != null) lines.push(`Captain's call: ${squad.play ? "PLAY" : "SKIP"} tonight`);
  if (plan?.best) lines.push(`Team (${squad.title}, ${squad.target}): ${pct(teamChance(plan.best.p))} with ${teamCards.map((p) => p.name).join(", ")}`);
  if (picker && pickChance != null) lines.push(`Daily pick chance of clearing: ${pct(pickChance)}`);
  if (picker) lines.push(`Daily pick${pickLocked ? " (your pick, game under way)" : picker.meets ? "" : " (best available, below criteria)"}: ${picker.name}${picker.proj != null ? ` · proj ${picker.proj.toFixed(1)}` : ""}${picker.avg10 != null ? ` · L10 ${picker.avg10.toFixed(1)}` : ""}${picker.edge != null ? ` · ${picker.edge >= 0 ? "+" : ""}${picker.edge.toFixed(1)}` : ""}`);
  if (warn) lines.push("⚠ " + warn);
  const startedTxt = gamesStarted ? ` (${gamesStarted >= tonight.games ? "all" : gamesStarted} started)` : "";
  const tmwGames = tmw ? (tmw.games || new Set(tmw.players.map((p) => [p.team, p.opp].sort().join("-"))).size) : 0;
  const gamesTxt = (kind) => kind === "tomorrow" && tmwGames
    ? `${tmwGames} games tomorrow, none started · ${tonight.games} tonight${startedTxt}`
    : `${tonight.games} games tonight${startedTxt}`;
  const info = tonight.ok
    ? `${gamesTxt("today")} · injury report: ${liveInj ? (liveInj.reportTime ? liveInj.reportTime + " Lisbon" : "live") : "live report not available, " + tonight.injuries} · ranges ${ageMin} min old · ${((Date.now() - t0) / 1000).toFixed(1)}s · v${SCRIPT_VERSION.slice(4, 8)}.${SCRIPT_VERSION.slice(9)}`
    : "";
  console.log(lines.join("\n") + "\n" + info);
  if (notes.length) console.log("Left out: " + notes.join("; "));

  if (config.runsInApp) {
    const esc = (x) => String(x ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
    // live bits of a card: score so far (green if on pace for his pre-game middle score), game state, box score
    const tipLisbon = (tip) => nyTime(tip).toLocaleTimeString("pt-PT", { timeZone: "Europe/Lisbon", hour: "2-digit", minute: "2-digit" });
    const gameState = (lv) => lv.state === "dnp" ? "DNP" : lv.state === "final" ? "Final"
      : lv.half ? "Half" : lv.quarter > 4 ? "OT" : `Q${lv.quarter || 1}`;
    const liveBits = (p) => {
      const lv = p.lv;
      if (!lv || lv.state === "pre") return "";
      const pace = p.missing ? null : p.q50 * p.bonus * (1 - shareLeft(lv));
      const cls = pace == null || lv.state === "dnp" ? "" : lv.score >= pace ? " up" : " down";
      return `<div class="mid${cls}">${Math.round(lv.score)}</div>
        <div class="range"><span class="gs${lv.state === "live" ? " on" : ""}">${gameState(lv)}</span></div>`;
    };
    // a squad row; tapping a teammate's name opens their 5 cards underneath
    // tonight's range with the same live Rotowire re-mix as your pool (games under way keep their pre-tip range)
    const remixT = (t) => {
      if (!t || hasStarted(t)) return t;
      const proj = liveProj?.get(t.player_slug), w = tonight.blend_w ?? 0.6;
      const sh = proj != null && t.model_mean != null ? w * t.model_mean + (1 - w) * proj - t.mean : 0;
      return sh ? { ...t, q10: t.q10 + sh, q25: t.q25 + sh, q50: t.q50 + sh, q75: t.q75 + sh, q90: t.q90 + sh, mean: t.mean + sh } : t;
    };
    const mateCards = (players) => (players || []).map((pl) => {
      const t = remixT(bySlugT.get(pl.slug));
      // the teammate's own card: his bonus and his last 10 as Sorare reports them in that lineup
      return t ? { ...t, name: pl.name, stars: pl.stars ?? null, bonus: pl.bonus, avg10: pl.avg10 ?? t.avg10 ?? null, picture: pl.picture, lv: pl.live }
        : { player_slug: pl.slug, name: pl.name, stars: pl.stars ?? null, bonus: pl.bonus, picture: pl.picture, lv: pl.live, missing: true };
    });
    const mateRow = (o, k, num, top = false, suffix = "") => {
      const canOpen = o.players?.length;
      const cards = canOpen ? mateCards(o.players) : [];
      // before games: the row's expected is the sum of its cards' averages, rounded so they add up
      if (cards.length && !cards.some((c) => c.missing || c.q10 == null) && /^expected /.test(num)) {
        const r = roundToTotal(cards.map((c) => rangeMean(c) * (c.bonus || 1)));
        cards.forEach((c, i) => { c.avgShow = r.ints[i]; });
        num = `expected ${r.total}`;
      }
      return `<div class="mate${o.me ? " me" : ""}${top ? " top" : ""}"${canOpen ? ` onclick="tog(${k})"` : ""}>
          <span class="who"${o.me ? ' id="mewho"' : ""}>${esc(o.user)}${suffix}</span><span class="num">${num}</span></div>
        ${canOpen ? `<div class="mate-team" id="mt${k}"><div class="row sm">${cards.map((c) => card(c, o.me ? "team" : "mate")).join("")}</div></div>` : ""}`;
    };
    // the squad list before games: teammates plus your row, the lineup you have set (not the suggestion
    // above), expected from each card's pre-game average. Also drawn with the suggestion as your row, shown
    // in its place once the submit button has sent it.
    const matesList = (myRows, myPlayers) => [...plan.others, ...(myRows.length ? [{ user: squad.me, me: true, counts: 0,
        mean: myRows.reduce((a, r) => a + (r.missing || r.q10 == null ? 0 : rangeMean(r) * r.bonus), 0), players: myPlayers }] : [])]
      .sort((x, y) => Math.round(y.mean ?? 0) - Math.round(x.mean ?? 0) || (y.counts ?? 0) - (x.counts ?? 0))
      .map((o, k) => mateRow(o, k, `expected ${Math.round(o.mean)}`)).join("");
    // header for a live page: now / projected / target, and a bar (filled = now, faint = projected, tick = target)
    const liveHead = (now, proj, tgt, nowLabel) => {
      const scale = Math.max(tgt, proj, now) * 1.08;
      const w = (x) => `${Math.min(100, (100 * x) / scale).toFixed(1)}%`;
      return `<div class="cmp live">
          <div><div class="n">${Math.round(now)}</div><div class="l">${nowLabel}</div></div>
          <div><div class="n" style="color:${proj >= tgt ? "#7CFC9A" : "#ff8a8a"}">${Math.round(proj)}</div><div class="l">projected</div></div>
          <div><div class="n">${tgt}</div><div class="l">target</div></div></div>
        <div class="bar"><div class="ghost" style="width:${w(proj)}"></div><div class="fill" style="width:${w(now)}"></div>
          <div class="tick" style="left:${w(tgt)}"></div></div>`;
    };
    const REG = [];   // every card drawn on the page, with where it was drawn
    const card = (p, ctx = "mate") => {
      const id = REG.push({ p, ctx }) - 1;
      const isHome = p.home !== 0;  // home team first; his own team bright
      const [first, second] = isHome ? [p.team, p.opp] : [p.opp, p.team];
      const tm = (code, own) => `<span class="${own ? "own" : "opp"}">${esc(code)}</span>`;
      const pic = p.picture
        ? `<img src="${esc(p.picture)}" alt="">`
        : `<div class="noimg">${esc(p.name)}</div>`;
      return `<div class="card" onclick="pp(${id})">
        ${pic}
        <div class="badge">
          <div class="top">${p.stars != null ? `<span class="stars">${p.stars}★</span>` : ""}${p.bonus > 1 ? `<span class="bonus">+${Math.round((p.bonus - 1) * 100)}%</span>` : ""}</div>
          <div class="teams">${tm(first, isHome)}<span class="v">v</span>${tm(second, !isHome)}</div>
          ${liveBits(p) || `<div class="mid">${p.missing ? "–" : p.avgShow ?? (ctx === "arcade" ? shownAvg.get(p) : null) ?? Math.round(rangeMean(p) * p.bonus)}</div>
          <div class="range">${p.missing ? "no range" : `${Math.round(p.q10 * p.bonus)}–${Math.round(p.q90 * p.bonus)}`}</div>
          ${(!p.lv || p.lv.state === "pre") && p.tip_et ? `<div class="tip">${p.day === 1 ? "tmrw" : "tip"} ${esc(tipLisbon(p.tip_et))}</div>` : ""}
          ${p.injury && p.injury !== "None" ? `<div class="inj">${esc(p.injury)}</div>` : ""}`}
        </div></div>`;
    };
    // ---------- Player panel (opens when you tap a card) ----------
    // Only what Sorare doesn't show: his range, chances at the numbers that matter, who expects what,
    // his chance to play, his value to your lineup and the risks around him; live: where he's heading.
    const round5 = (x) => Math.max(5, Math.round(x / 5) * 5);
    const quant = (arr, q) => { const s = Float64Array.from(arr).sort(); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
    const shareAt = (sims, x) => { let h = 0; for (let i = 0; i < sims.length; i++) if (sims[i] >= x) h++; return h / sims.length; };
    const rawOf = (p) => (p.q50 != null ? p : bySlugT.get(p.player_slug)) || null;
    // his score from here on each simulated night, card bonus included (the same draws the live page uses)
    const liveSimsOf = (slug, bonus, lv) => {
      const base = baseSim(slug), share = shareLeft(lv), sc = lv ? lv.score : 0, out = new Float64Array(LIVE_N);
      for (let i = 0; i < LIVE_N; i++) out[i] = sc + (base && share > 0 ? base[i] * bonus * share : 0);
      return out;
    };
    const lineupOf = (e) => e.ctx === "arcade" ? (e.p.view ? arcViews[e.p.view].rows.flat() : team) : e.ctx === "team" ? teamCards : null;
    const squadUsers = (slug) => (squad?.lineups || []).filter((l) => (l.players || []).some((x) => x.slug === slug))
      .map((l) => (l.mine ? "you" : l.user));
    const box = (inner, style = "") => `<div class="pbox" style="${style}">${inner}</div>`;
    const stat = (n, l, color = "") => `<div><div class="pn"${color ? ` style="color:${color}"` : ""}>${n}</div><div class="pl">${esc(l)}</div></div>`;
    const bar = (lo, hi, mid, scaleMax, marks = []) => {
      const pc = (x) => Math.max(0, Math.min(100, (100 * x) / scaleMax));
      const w = (x) => `${pc(x).toFixed(1)}%`;
      const at = (x) => `${Math.max(7, Math.min(93, pc(x))).toFixed(1)}%`;   // labels stay on screen
      // label rows: mid above the bar, low and high below it; each mark takes the first row where it
      // doesn't crowd another label (above, below, or a second row above)
      const rows = { up: mid != null ? [pc(mid)] : [], dn: [pc(lo), pc(hi)], up2: [] };
      const free = (row, x) => rows[row].every((y) => Math.abs(y - x) >= 24);
      const placed = marks.map((m) => {
        const x = pc(m.x), row = ["up", "dn", "up2"].find((r) => free(r, x)) || "up2";
        rows[row].push(x);
        return { ...m, row };
      });
      const two = placed.some((m) => m.row === "up2");
      const off = two ? 17 : 0;   // room for the second row
      const top = { up2: 0, up: off, dn: off + 42 };
      const lab = (x, text, row, color = "") => `<span class="plab" style="top:${top[row]}px;left:${at(x)}${color ? `;color:${color}` : ""}">${text}</span>`;
      return `<div class="pbar" style="height:${58 + off}px">
        ${mid != null ? lab(mid, `<b>${Math.round(mid)}</b> mid`, "up") : ""}
        ${placed.map((m) => lab(m.x, m.label, m.row, m.color)).join("")}
        <div class="pbar-track" style="top:${27 + off}px"></div>
        <div class="pbar-band" style="top:${24 + off}px;left:${w(lo)};width:calc(${w(hi)} - ${w(lo)})"></div>
        ${mid != null ? `<div class="pbar-mid" style="top:${19 + off}px;left:${w(mid)}"></div>` : ""}
        ${placed.map((m) => `<div class="pbar-mark" style="top:${18 + off}px;left:${w(m.x)};background:${m.color}"></div>`).join("")}
        ${lab(lo, `${Math.round(lo)} low`, "dn")}${lab(hi, `${Math.round(hi)} high`, "dn")}</div>`;
    };

    function panelHtml(e) {
      const p = e.p, t = rawOf(p) || p, slug = p.player_slug, b = p.bonus ?? 1, lv = p.lv;
      const isHome = t.home !== 0;
      const live = lv && lv.state !== "pre";
      const lineup = lineupOf(e);
      const others = lineup ? lineup.filter((r) => r.player_slug !== slug) : [];
      const users = squadUsers(slug);
      const proj = liveProj?.get(slug) ?? p.proj ?? null;
      const avg10 = p.avg10 ?? cards.find((c) => c?.anyPlayer?.slug === slug)?.anyPlayer?.averageScore ?? null;
      const pickNeed = avg10 != null ? Math.max(avg10 + MIN_DAILY_PICKER, MIN_PROJECTED) : null;
      const sameGame = others.filter((r) => r.team === t.team || r.team === t.opp).length;
      // live score with his team in bold (it already names both teams, so no "TOR v NOP" before it)
      const score = lv && lv.homeScore != null ? (isHome ? `<b>${esc(t.team)}</b> ${lv.homeScore}–${lv.awayScore} ${esc(t.opp)}` : `${esc(t.opp)} ${lv.homeScore}–${lv.awayScore} <b>${esc(t.team)}</b>`) : "";
      const playing = !!lv && (lv.state === "live" || lv.state === "final");
      let h = `<div class="phead">
          ${p.picture ? `<img src="${esc(p.picture)}" alt="">` : `<div class="pimg">${esc((p.name || "?").split(" ").map((w) => w[0]).join("").slice(0, 2))}</div>`}
          <div class="pwho"><h2>${esc(p.name || "")}</h2>
            <div class="psub">${live && score ? `<span class="gs on">${gameState(lv)}</span> · ${score}`
              : `<b>${esc(t.team || "")}</b> v ${esc(t.opp || "")}${live ? ` · <span class="gs on">${gameState(lv)}</span>` : t.tip_et ? ` · ${t.day === 1 ? "tomorrow" : "tip"} ${esc(tipLisbon(t.tip_et))}` : ""}`}</div>
            <div class="psub" style="color:#ffd54a;font-weight:700">${p.stars != null ? `${p.stars}★ ` : ""}${b > 1 ? `+${Math.round((b - 1) * 100)}%` : ""}
              ${playing ? "" : `<span style="color:#cbbff0;font-weight:500">${t.injury && t.injury !== "None" ? `· ${esc(t.injury)}` : "· no injury listed"}</span>`}</div></div>
          </div>`;
      if (t.q50 == null) return h + box(`<div class="pl">No range for him tonight (not in the model)</div>`);

      if (!live) {
        // ---- before the game
        const sims = simulatePlayer({ ...t, bonus: b }, N_SIMS);
        const need = lineup && e.ctx === "arcade" && (e.p.view ? true : !arcadeLive) ? Math.max(0, target - others.reduce((a, r) => a + r.q50 * r.bonus, 0)) : null;
        const lo = t.q10 * b, hi = t.q90 * b, mid = t.q50 * b, top = Math.max(hi, need ?? 0) * 1.12;
        h += box(`<div class="prow"><span>His range tonight</span></div>
          ${bar(lo, hi, mid, top, need ? [{ x: need, color: "#ffd54a", label: `needs ${Math.round(need)}` }] : [])}
          <div class="pl" style="margin-top:4px;font-size:11px">60% our model + 40% Rotowire${b > 1 ? `, with your +${Math.round((b - 1) * 100)}% card` : ""}</div>`);
        const mm = t.model_mean;
        const { note, why } = formNote(t, slug, mm, proj, avg10, tonight.players || []);
        // same basis as his range: with your card's bonus (the form rule above works on raw scores)
        const wb = (x) => (x != null ? Math.round(x * b) : "–");
        h += box(`<div class="pl" style="margin-bottom:6px">Who expects what${b > 1 ? ` (with your +${Math.round((b - 1) * 100)}% card)` : ""}</div>
          <div class="pgrid c3">${stat(wb(mm), "our model")}${stat(wb(proj), "Rotowire")}${stat(wb(avg10), "his last 10")}</div>
          ${note ? `<div class="pnote">${note}</div>` : ""}
          ${why ? `<div class="pwhy">${esc(why.charAt(0).toUpperCase() + why.slice(1))}</div>` : ""}`);
        h += box(`<div class="prow">${stat(t.p_plays != null ? pct(t.p_plays) : "–", "chance he plays")}<div style="text-align:right">${stat(t.exp_min != null ? `${Math.round(t.exp_min)} min` : "–", "projected minutes")}</div></div>`);
        if (e.ctx === "arcade" && (e.p.view ? arcViews[e.p.view]?.res : !subLocked && result)) h += box(`<div class="pl">His value to your Arcade lineup</div><div id="pv" class="pv">Working out the best swap…</div>`, "border:1px solid rgba(124,252,154,.35);background:rgba(124,252,154,.08)");
        if (e.ctx === "pick" && !pickLocked) h += box(`<div class="pl">His chance of clearing the daily pick</div><div id="pv" class="pv">Working out the best alternative…</div>`, "border:1px solid rgba(124,252,154,.35);background:rgba(124,252,154,.08)");
        const risks = [];
        if (lineup && sameGame >= 2) risks.push(`<span class="pw">!</span>${sameGame + 1} of your ${lineup.length} players are in ${esc(t.team)} v ${esc(t.opp)}: one blowout hits them all`);
        if (users.length && e.ctx !== "arcade" && e.ctx !== "pick") risks.push(`<span class="pd">◦</span>In ${users.length} squad lineup${users.length > 1 ? "s" : ""} (${esc(users.join(", "))})${e.ctx === "team" && users.filter((u) => u !== "you").length ? ": your copy adds less to the Team" : ""}`);
        if (risks.length) h += `<div class="prisk">${risks.map((r) => `<div>${r}</div>`).join("")}</div>`;
        return h;
      }

      // ---- during the game
      const sims = liveSimsOf(slug, b, lv);
      const now = lv.score, fin = sims.reduce((a, x) => a + x, 0) / LIVE_N;
      const pace = t.q50 * b * (1 - shareLeft(lv));
      const ahead = now - pace;
      h += `<div class="pgrid c3">${box(stat(Math.round(now), "now", ahead >= 0 ? "#7CFC9A" : "#ff8a8a"), "text-align:center;padding:10px 4px")}
        ${box(stat(lv.state === "live" ? Math.round(fin) : Math.round(now), lv.state === "live" ? "likely final" : "final"), "text-align:center;padding:10px 4px")}
        ${box(stat(`${ahead >= 0 ? "+" : "−"}${Math.round(Math.abs(ahead))}`, ahead >= 0 ? "ahead of pace" : "behind pace", ahead >= 0 ? "#7CFC9A" : "#ff8a8a"), "text-align:center;padding:10px 4px")}</div>`;
      if (lv.state === "live") {
        const lo = quant(sims, 0.1), hi = quant(sims, 0.9), top = Math.max(hi, t.q90 * b) * 1.1;
        h += box(`<div class="prow"><span>Where he finishes from here</span><span>before tip: ${Math.round(t.q10 * b)}–${Math.round(t.q90 * b)}</span></div>
          ${bar(lo, hi, fin, top, [{ x: now, color: "#7CFC9A", label: `now ${Math.round(now)}` }])}`);
        if (isBlowout(lv)) h += box(`<div style="font-weight:700;color:#ffd54a">Blowout watch · ${lv.diff}-point game</div>
          <div class="pnote" style="color:#e6defa">Starters often rest from here at this margin. His likely final already allows for fewer minutes.</div>`, "border:1px solid rgba(255,213,74,.4);background:rgba(255,213,74,.08)");
      }
      if (users.length && e.ctx !== "arcade" && e.ctx !== "pick") {
        h += box(`<div class="pl">Team</div><div style="font-size:14px;margin-top:4px">In ${users.length} squad lineup${users.length > 1 ? "s" : ""}: ${esc(users.join(", "))}</div>`);
      }
      return h;
    }

    // the daily pick: his chance of clearing (score >= both L10 + 7 and 20, common card, no bonus)
    // against the best other player still to play
    function bestPickSwap(e) {
      const chanceOf = pickChanceOf;
      const slug = e.p.player_slug;
      const me = pool.find((r) => r.player_slug === slug) || e.p;
      const withHim = chanceOf(me);
      const seen = new Set([slug]);
      let best = null;
      for (const r of pickPool) {   // the same players the daily pick chooses from, games not yet started
        if (seen.has(r.player_slug) || hasStarted(r)) continue;
        seen.add(r.player_slug);
        const c = chanceOf(r);
        if (c != null && (!best || c > best.c)) best = { name: r.name, c };
      }
      return withHim == null ? null : { withHim, swap: best, pick: true };
    }

    // his value to your suggested Arcade lineup: chance with him vs the best card that could take his place
    const resultToday = result, poolToday = pool;
    function bestSwap(e) {
      // the view the card was tapped in: today, or today + tomorrow
      const result = e.p.view ? arcViews[e.p.view].res : resultToday, pool = e.p.view ? arcViews[e.p.view].pool : poolToday;
      const lineupIdx = result.team, slug = e.p.player_slug;
      const j = lineupIdx.find((i) => pool[i].player_slug === slug);
      if (j == null) return null;
      const rest = lineupIdx.filter((i) => i !== j);
      const half = (r) => Math.round(r.stars * 2);
      const used = rest.reduce((a, i) => a + half(pool[i]), 0);
      const cache = new Map();   // the optimiser's own simulated nights when there are any, so both agree
      const sim = (i) => { if (result.sims?.[i]) return result.sims[i]; if (!cache.has(i)) cache.set(i, simulatePlayer(pool[i], N_SIMS)); return cache.get(i); };
      const base = new Float64Array(N_SIMS);
      for (const i of rest) { const s = sim(i); for (let k = 0; k < N_SIMS; k++) base[k] += s[k]; }
      const chanceWith = (i) => { const s = sim(i); let hit = 0; for (let k = 0; k < N_SIMS; k++) if (base[k] + s[k] >= target) hit++; return hit / N_SIMS; };
      const cal = (x) => tonight.calibration ? correctedChance(x, target, tonight.calibration) : x;
      const withHim = chanceWith(j);
      let best = null;
      pool.forEach((r, i) => {
        if (lineupIdx.includes(i) || used + half(r) > MAX_HALF_STARS) return;
        const c = chanceWith(i);
        if (!best || c > best.c) best = { i, c };
      });
      return { withHim: cal(withHim), swap: best ? { name: pool[best.i].name, c: cal(best.c) } : null };
    }
    // Sorare-like layout: two on top, three below
    const rows = team.length ? [team.slice(0, 2), team.slice(2)] : [];
    // one Arcade view (today, or today + tomorrow): the same page, its own lineup
    const viewLabel = (w) => (w.kind === "live" ? "Live" : w.kind === "today" ? "Today" : "+ Tomorrow") +
      (w.kind === "live" ? ` · ${pct(arcadeLive.p)}` : w.res ? ` · ${pct(w.chance)}` : "");
    const arcBody = (v) => `<div class="chance lineup">${v.kind === "live" ? `Live · chance ${pct(arcadeLive.p)}` : v.res ? `${v.key ? "Chance of clearing" : title}: ${pct(v.chance)}` : "No lineup"}</div>
    <div class="board">${esc(boardLine).replace(" · lineup already set", "<br>lineup already set")}</div>
    ${arcViews.length > 1 ? `<div class="seg">${arcViews.map((w) => `<button type="button" class="${w.key === v.key ? "on" : ""}" onclick="av(${w.key})">${viewLabel(w)}</button>`).join("")}</div>` : ""}
    ${v.kind === "live" ? liveHead(arcadeLive.now, arcadeLive.mean, target, "now") : v.res ? `<div class="cmp">
        <div><div class="n">${v.expected}</div><div class="l">expected</div></div>
        <div class="s" style="color:${v.expected > target ? "#7CFC9A" : "#ff8a8a"}">${v.sign}</div>
        <div><div class="n">${target}</div><div class="l">target</div></div></div>` : ""}
    ${v.rows.map((r, i) => `<div class="row${arcViews.length > 1 && rowTall[i] ? " tallrow" : ""}">${r.map((c) => card(c, "arcade")).join("")}</div>`).join("")}
    ${v.sugg && v.kind !== "live" && !subLocked ? `<div class="crit" id="curarc${v.key || ""}">${v.same ? "This is your current lineup ✓"
      : submitted?.length ? "Your current lineup is different" : "No lineup submitted yet"}</div>` : ""}
    ${v.showSub ? `<a class="swap" id="arcsub${v.key || ""}" href="sorare-action://arcade${v.key ? `?v=${v.key}` : ""}">${submitted?.length ? "Replace my lineup with this one" : "Submit this lineup"}</a>` : ""}
    ${warn ? `<div class="warn">⚠ ${esc(warn)}</div>` : ""}
    <div class="foot">${esc(v.kind === "tomorrow" ? info.replace(gamesTxt("today"), gamesTxt("tomorrow")) : info)}</div>`;
    const tallRow = (p) => (p.injury && p.injury !== "None") || ((!p.lv || p.lv.state === "pre") && p.tip_et);
    // teams in the lineup that haven't filed today's injury report yet: their absences aren't known
    const pendToday = !arcadeLive && liveInj?.pending?.length ? [...new Set(team.filter((p) => liveInj.pending.includes(p.team)).map((p) => p.team))] : [];
    // the Arcade views, switched at the top: before any game, Today (+ Tomorrow); once your lineup is
    // locked, its Live view first, then fresh Today (+ Tomorrow) lineups to compare it with
    const arcViews = [{ key: 0, kind: arcadeLive ? "live" : "today", res: result, chance, expected, sign, rows, sugg: arcSuggested, same: arcSame, showSub: showArcSubmit,
      note: pendToday.length ? `${pendToday.join(", ")} not reported yet for tonight: absences not known` : "" }];
    const freshView = (kind, res, pl, ch) => {
      const key = arcViews.length;
      const sugg = res.team.map((i) => pl[i]);
      const r = roundToTotal(sugg.map((p) => rangeMean(p) * p.bonus));
      const t2 = sugg.map((p, i) => ({ ...p, view: key, avgShow: r.ints[i] })).sort((a, b) => b.mean * b.bonus - a.mean * a.bonus);
      const rows2 = [t2.slice(0, 2), t2.slice(2)];
      const same = !!submitted?.length && arcKey(sugg) === arcKey(submitted);
      const showSub = !subLocked && !same && !!board?.myCurrentStep?.id && sugg.every((p) => p.card_slug) &&
        !/^(LIVE|DONE|COMPLETED|FAILED|LOST|WON)$/.test(board.myCurrentStep.state || "");
      const injRows = rows2.filter((row) => row.some(tallRow)).length;
      const extra = 22 * injRows + (subLocked ? 0 : 26) + (showSub ? 48 : 0) + 40 - 18;   // status line, button, switch, one footer line
      arcViews.push({ key, kind, res, pool: pl, chance: ch, expected: r.total, sign: r.total > target ? ">" : r.total < target ? "<" : "=",
        rows: rows2, sugg, same, showSub, cw: cwFor(extra), injRows });
    };
    if (arcadeLive && resultFree) freshView("today", resultFree, pool, chanceFree);
    if (pool2 && result2 && (arcadeLive || !submittedTeam)) freshView("tomorrow", result2, pool2, chance2);
    // every view gets the same card size and the same heights (header, the box under each card row),
    // so switching views doesn't move or resize the cards: the size is the one that fits the fullest view
    const anyLiveHead = arcViews.some((v) => v.kind === "live");
    const rowTall = [0, 1].map((r) => arcViews.some((v) => (v.rows[r] || []).some(tallRow)));
    const viewExtra = (v) => 22 * rowTall.filter(Boolean).length + (anyLiveHead ? 30 : 0) +
      (v.sugg && v.kind !== "live" && !subLocked ? 26 : 0) + (v.showSub ? 48 : 0) + (arcViews.length > 1 ? 40 : 0) - 18;
    const arcCw = () => cwFor(Math.max(...arcViews.map(viewExtra)));
    const html = `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
  <style>
    html { background:#3a1f6e; }  /* also behind the sheet's top bar and when the page bounces */
    :root { --cw: min(31vw, 124px, calc((100vh - 388px) * 0.31)); }  /* card width that fits one screen */
    body.haswarn { --cw: min(31vw, 124px, calc((100vh - 416px) * 0.31)); }  /* room for the warning line */
    body { margin:0; padding:10px 8px 24px; box-sizing:border-box; font-family:-apple-system,system-ui; color:#fff;
           background:radial-gradient(circle at 50% 0%, #4b2a86 0%, #2a1650 45%, #160b2c 100%); min-height:100vh; }
    ${background ? `body { background:linear-gradient(rgba(16,8,34,.45), rgba(16,8,34,.55)), url("${esc(background)}") center top / cover no-repeat, #2a1650; text-shadow:0 1px 4px rgba(0,0,0,.7); }` : ""}
    .chance { font-size:26px; font-weight:800; text-align:center; margin-top:2px; padding:0 50px; }
    .chance.lineup { font-size:20px; line-height:30px; white-space:nowrap; }
    .board { font-size:13px; color:#cbbff0; text-align:center; margin:2px 0 6px; padding:0 50px; }
    .cmp { display:flex; justify-content:center; align-items:center; gap:22px; margin:2px 0 8px; }
    .cmp .n { font-size:38px; font-weight:800; line-height:1; text-align:center; }
    .cmp .l { font-size:12px; color:#cbbff0; text-align:center; margin-top:3px; }
    .arcv.lh .cmp:not(.live) { margin-bottom:22px; }   /* the space of the live bar, so cards line up across views */
    .arcv.lh .badge, .arcv .tallrow .badge { min-height:79px; } .arcv .tallrow .badge { min-height:93px; }
    .cmp .s { font-size:38px; font-weight:800; color:${result && expected > target ? "#7CFC9A" : "#ff8a8a"}; }
    .row { display:flex; justify-content:center; gap:8px; margin-bottom:8px; }
    .card { width:var(--cw); display:flex; flex-direction:column; align-items:center; }
    .card img { width:100%; border-radius:8px; display:block; }
    .noimg { width:100%; aspect-ratio:0.62; border-radius:8px; background:#3a2a5e; display:flex; align-items:center;
             justify-content:center; text-align:center; font-weight:700; padding:6px; box-sizing:border-box; }
    .badge { width:100%; margin-top:5px; background:rgba(20,12,40,.85); border-radius:10px; padding:3px 3px 4px;
             box-sizing:border-box; text-align:center; }
    .top { display:flex; justify-content:center; gap:6px; font-size:13px; font-weight:700; }
    .stars { color:#ffd54a; } .bonus { color:#ffb84a; }
    .teams { font-size:13px; margin-top:2px; } .own { font-weight:800; color:#fff; } .opp { color:#8f86a8; }
    .v { color:#8f86a8; margin:0 5px; font-size:11px; }
    .mid { font-size:20px; font-weight:800; margin-top:1px; line-height:1.1; }
    .range { font-size:12px; color:#cbbff0; }
    .inj { font-size:11px; color:#ffb84a; margin-top:2px; }
    .warn { color:#ffb84a; text-align:center; font-size:13px; margin:6px 0; }
    .foot { color:#9d92bd; font-size:10px; text-align:center; margin-top:4px; }
    .pages { display:flex; overflow-x:auto; scroll-snap-type:x mandatory; margin:0 -10px; scrollbar-width:none; }
    .pages::-webkit-scrollbar { display:none; }
    .page { flex:0 0 100%; scroll-snap-align:start; padding:0 10px; box-sizing:border-box; }
    .dots { position:fixed; bottom:10px; left:0; right:0; text-align:center; font-size:9px; letter-spacing:6px; color:#9d92bd; }
    .dots b { color:#fff; }
    .pick { width:min(56vw, 220px, calc((100vh - 330px) * 0.62)); margin:10px auto 0; }
    .pick .noimg { font-size:18px; }
    .pstats { display:flex; justify-content:center; gap:22px; margin-top:12px; }
    .pstats .n { font-size:30px; font-weight:800; line-height:1; text-align:center; }
    .pstats .l { font-size:12px; color:#cbbff0; text-align:center; margin-top:3px; }
    .edge { color:#7CFC9A; } .edge.neg { color:#ff8a8a; }
    .pname { text-align:center; font-size:18px; font-weight:800; margin-top:10px; }
    .row.sm { gap:5px; }
    #profpage { height:calc(100vh - 34px); overflow-y:auto; -webkit-overflow-scrolling:touch; padding-bottom:30px; }
    #profbody > .pbox { margin:10px 0; } #profbody .row.sm { margin:6px 0 0; } #profbody .badge { min-height:0; }
    #profbody .noimg { font-size:11px; }
    #profbody .cimg { aspect-ratio: 0.615; } #profbody .cimg img { width:100%; height:100%; object-fit:contain; display:block; }
    .row.sm .card { width:calc((100vw - 40px) / 5); }
    .row.sm .top, .row.sm .teams, .row.sm .range { font-size:10px; }
    .row.sm .v { margin:0 2px; font-size:9px; }
    .row.sm .mid { font-size:16px; }
    .mates { margin:6px 4px 0; font-size:12px; }
    .mate { display:flex; justify-content:space-between; align-items:center; padding:0 10px; border-radius:8px; background:rgba(20,12,40,.6);
      margin-bottom:3px; box-sizing:border-box; min-height:var(--mh, 24px); font-size:var(--mf, 12px); }
    .mate .who { font-weight:700; } .mate .num { color:#cbbff0; }
    .mate.out { opacity:.55; }
    .mate.me { box-shadow: inset 0 0 0 1.5px #7CFC9A; }
    .call { text-align:center; margin:2px auto 4px; font-size:14px; font-weight:800; padding:4px 12px; border-radius:14px; width:max-content; }
    .call.play { background:rgba(124,252,154,.18); color:#7CFC9A; }
    .call.skip { background:rgba(255,138,138,.18); color:#ff8a8a; }
    .team-note { text-align:center; font-size:12px; color:#cbbff0; margin-top:4px; }
    .swap { display:block; width:max-content; margin:10px auto 0; padding:9px 18px; border-radius:20px; background:#7CFC9A;
            color:#160b2c; font-weight:800; font-size:15px; text-decoration:none; text-shadow:none; }
    .swap.busy { background:#cbbff0; } .swap.err { background:#ff8a8a; }
    .fact { position:absolute; top:50%; left:24px; right:24px; transform:translateY(-50%); text-align:center;
            font-size:20px; line-height:1.4; font-weight:600; }
    .fact-l { font-size:13px; color:#cbbff0; font-weight:700; letter-spacing:1px; text-transform:uppercase; margin-bottom:10px; }
    .crit { text-align:center; font-size:13px; color:#cbbff0; margin-top:10px; }
    .seg { display:flex; gap:6px; justify-content:center; margin:8px auto 2px; position:relative; z-index:3; }
    .seg button { -webkit-appearance:none; appearance:none; border:0; padding:7px 13px; border-radius:16px; font:inherit;
      font-size:13px; font-weight:700; color:#cbbff0; background:rgba(255,255,255,.08); cursor:pointer; touch-action:manipulation; }
    .seg button.on { background:#7CFC9A; color:#14102a; }
    .claimbox { margin:22px 8px 0; padding:18px 14px; border-radius:16px; text-align:center;
      background:rgba(124,252,154,.10); border:1px solid rgba(124,252,154,.45); }
    .claimbox.miss { background:rgba(255,138,138,.10); border-color:rgba(255,138,138,.45); }
    .claim-t { font-size:24px; font-weight:800; color:#7CFC9A; }
    .claimbox.miss .claim-t { font-size:18px; color:#ff8a8a; }
    .claim-s { font-size:13px; color:#cbbff0; margin-top:6px; }
    .mid.up { color:#7CFC9A; } .mid.down { color:#ff8a8a; }
    .gs { font-weight:700; } .gs.on { color:#ffd54a; }
    .tip { font-size:11px; color:#9d92bd; white-space:nowrap; }
    .cmp.live { gap:26px; }
    .cmp.live .n { font-size:34px; }
    .bar { position:relative; height:8px; margin:0 26px 10px; border-radius:4px; background:rgba(255,255,255,.12); }
    .bar .ghost, .bar .fill { position:absolute; left:0; top:0; bottom:0; border-radius:4px; }
    .bar .ghost { background:rgba(124,252,154,.28); } .bar .fill { background:#7CFC9A; }
    .bar .tick { position:absolute; top:-4px; bottom:-4px; width:2px; margin-left:-1px; background:#fff; border-radius:1px; }
    .mate { cursor:pointer; }
    .mate.top { box-shadow: inset 3px 0 0 #7CFC9A; }
    .mate.me.top { box-shadow: inset 0 0 0 1.5px #7CFC9A, inset 4px 0 0 #7CFC9A; }
    .mate-team { display:none; margin:2px 0 8px; }
    .mate-team.open { display:block; }
    .row.sm .tip, .row.sm .inj { font-size:9px; }
    .ptr { position:fixed; top:0; left:0; right:0; text-align:center; font-size:13px; color:#cbbff0; padding:6px 0;
           transform:translateY(-40px); transition:transform .15s; z-index:5; text-shadow:none; }
    .ptr.show { transform:translateY(0); background:rgba(22,11,44,.85); }
    .card, .pick { cursor:pointer; }
    .pov { position:fixed; inset:0; background:rgba(10,4,24,.6); z-index:20; display:none; }
    .pov.open { display:block; }
    .psheet { position:absolute; left:0; right:0; bottom:0; max-height:calc(100vh - 40px); overflow-y:auto; background:#1c0f38;
              border-radius:20px 20px 0 0; padding:12px 16px 28px; box-sizing:border-box; display:flex; flex-direction:column; gap:10px;
              box-shadow:0 -8px 30px rgba(0,0,0,.45); text-shadow:none; }
    .psheet .grab { width:40px; height:5px; border-radius:3px; background:rgba(255,255,255,.25); align-self:center; flex-shrink:0; }
    .phead { display:flex; gap:12px; align-items:center; }
    .phead img, .pimg { width:54px; border-radius:7px; flex-shrink:0; }
    .pimg { height:74px; background:linear-gradient(160deg,#e9d9a6,#b9a46a); color:#3a2a10; font-weight:800; display:flex; align-items:center; justify-content:center; }
    .pwho { flex:1; min-width:0; } .pwho h2 { margin:0 0 3px; font-size:20px; }
    .psub { font-size:13px; color:#cbbff0; margin-top:2px; } .psub b { color:#fff; }
    .pclose { width:44px; height:44px; border-radius:22px; border:0; background:rgba(255,255,255,.12); color:#fff; font-size:18px; flex-shrink:0; }
    .pbox { background:rgba(255,255,255,.06); border-radius:13px; padding:11px 13px; }
    .prow { display:flex; justify-content:space-between; align-items:center; gap:8px; font-size:12px; color:#cbbff0; }
    .prow b { color:#fff; }
    .pgrid { display:grid; gap:8px; } .pgrid.c2 { grid-template-columns:repeat(2,minmax(0,1fr)); }
    .pgrid.c3 { grid-template-columns:repeat(3,minmax(0,1fr)); text-align:center; }
    .pn { font-size:20px; font-weight:800; color:#fff; } .pl { font-size:11px; color:#cbbff0; }
    .pnote { font-size:12px; color:#ffd54a; margin-top:6px; }
    .pwhy { font-size:12px; color:#e6defa; margin-top:3px; }
    .pv { font-size:15px; font-weight:700; margin-top:4px; }
    .pbar { position:relative; height:58px; margin:2px 0 0; }
    .pbar-track { position:absolute; left:0; right:0; top:27px; height:4px; border-radius:2px; background:rgba(255,255,255,.12); }
    .pbar-band { position:absolute; top:24px; height:10px; border-radius:5px; background:rgba(124,252,154,.45); }
    .pbar-mid { position:absolute; top:19px; width:3px; height:20px; margin-left:-1px; border-radius:2px; background:#fff; }
    .pbar-mark { position:absolute; top:18px; width:2px; height:22px; margin-left:-1px; }
    .plab { position:absolute; transform:translateX(-50%); white-space:nowrap; font-size:12px; color:#cbbff0; }
    .plab.up { top:0; } .plab.dn { top:42px; } .plab b { color:#fff; font-size:14px; }
    .prisk { display:flex; flex-direction:column; gap:6px; font-size:13px; color:#e6defa; }
    .prisk span { font-weight:700; margin-right:7px; } .pw { color:#ffd54a; } .pd { color:#cbbff0; }
  </style></head><body${warn ? ' class="haswarn"' : ""}${(() => {
    // each row with an injury line is taller: shrink the cards so the footer stays clear of the dots
    // (same for "tip" lines under players still to start, and the bar of the live header)
    const tall = (p) => (p.injury && p.injury !== "None") || ((!p.lv || p.lv.state === "pre") && p.tip_et);
    const injRows = rows.filter((r) => r.some(tall)).length;
    arcInjRows = injRows;
    const extra = 22 * injRows + (arcadeLive ? 30 : 0) +
      (arcSuggested && !arcadeLive ? 26 : 0) + (showArcSubmit ? 48 : 0) +   // lineup status line and submit button
      (arcViews.length > 1 ? 40 : 0) - 18;   // the view switch; the footer is one line
    const cw = arcViews.length > 1 ? arcCw() : cwFor(extra);
    return cw ? ` style="--cw: ${cw}"` : "";
  })()}>
  <div class="ptr" id="ptr">Pull to refresh</div>
  <div class="pov" id="pov" onclick="if (event.target === this) closePanel()"><div class="psheet" id="psheet"></div></div>
  <div class="pages" id="pages">${refreshRunning ? `<div class="page">
    <div class="chance lineup">${refreshLate ? "Today's ranges are late" : "Daily refresh is running"}</div>
    <div class="board">${esc(boardLine.replace(" · lineup already set", ""))}</div>
    <div class="fact"><div class="fact-l">${refreshLate ? "The morning refresh may have failed" : "Last night is done"}</div>${refreshLate
      ? "Today's ranges should have arrived by now. Pull down to try again; if it stays like this, the refresh on GitHub needs a look."
      : `Today's ranges are being worked out and usually arrive ${refreshDueMs ? `by about ${new Date(refreshDueMs + 30 * 60e3).toLocaleTimeString("pt-PT", { timeZone: "Europe/Lisbon", hour: "2-digit", minute: "2-digit" })}` : "within the hour"}. Pull down to refresh.`}</div>
  </div>` : noGames ? `<div class="page">
    <div class="chance lineup">No games for today</div>
    <div class="board">${esc(boardLine.replace(" · lineup already set", ""))}</div>
    <div class="fact"><div class="fact-l">Did you know?</div>${esc(PLAYER_FACTS[Math.floor(Math.random() * PLAYER_FACTS.length)])}</div>
  </div>` : `${squad ? `<div class="page">
    <div class="chance">${squad.play === false || squadClaim || squad.retryNote ? "Team" : teamLive ? `Team live: ${pct(teamLive.p)}` : `Team: ${plan?.best ? pct(teamChance(plan.best.p)) : "–"}`}</div>
    <div class="board">${esc(squad.title)} · Step ${squad.level + 1} of 5 · ${squad.target} pts${squadClaim || squad.retryNote ? "" : ` · ${squad.lineups.length} lineups in`}</div>
    ${squad.play == null || squadClaim || squad.retryNote ? "" : `<div class="call ${squad.play ? "play" : "skip"}">${squad.play ? "PLAY" : "SKIP"}</div>`}
    ${squadClaim ? `<div class="claimbox"><div class="claim-t">Claim your pack!</div>
        <div class="claim-s">The squad cleared step ${squad.level + 1} (${squad.target} pts). Claim it in the Sorare app to unlock the next step.</div></div>`
    : squad.retryNote ? `<div class="claimbox miss"><div class="claim-t">${esc(squad.retryNote)}</div>
        <div class="claim-s">The script couldn't restart the squad at step 1; once you tap Retry, pull down to refresh.</div></div>`
    : teamLive ? `${liveHead(teamLive.now, teamLive.mean, squad.target, "now (top 3)")}
      <div class="row sm">${teamCards.map((c) => card(c, "team")).join("")}</div>
      <div class="mates">${[...teamLive.all].sort((x, y) => y.now - x.now || y.counts - x.counts).map((o, k) => mateRow(o, k,
        `now ${Math.round(o.now)} → ${Math.round(o.mean)}`, o.topNow)).join("")}</div>`
    : plan?.best ? (() => {
      const te = Math.round(plan.best.teamMean), ts = te > squad.target ? ">" : te < squad.target ? "<" : "=";
      return `<div class="cmp">
        <div><div class="n">${te}</div><div class="l">expected (top 3)</div></div>
        <div class="s" style="color:${te > squad.target ? "#7CFC9A" : "#ff8a8a"}">${ts}</div>
        <div><div class="n">${squad.target}</div><div class="l">target</div></div></div>
      <div class="row sm">${(() => {   // rounded like the squad rows below, so the same lineup shows the same numbers
        const known = teamCards.every((c) => !c.missing && c.q10 != null && !(c.lv && c.lv.state !== "pre"));
        const r = known ? roundToTotal(teamCards.map((c) => rangeMean(c) * (c.bonus || 1))) : null;
        return teamCards.map((c, i) => card(r ? { ...c, avgShow: r.ints[i] } : c, "team")).join("");
      })()}</div>
      ${squad.play === true ? `<div class="crit" id="curteam">${teamSame ? "This is your current lineup ✓" : myTeamLineup ? (myTeamStarted ? "Your submitted lineup · games under way" : "Your current lineup is different") : "No lineup submitted yet"}</div>` : ""}
      ${showTeamSubmit ? `<a class="swap" id="teamsub" href="sorare-action://team">${myTeamLineup ? "Replace my lineup with this one" : "Submit this lineup"}</a>` : ""}
      <div class="mates" id="tmates">${matesList(myTeamRows, squad.mySub)}</div>
      ${showTeamSubmit ? `<template id="tmatesAfter">${matesList(teamCards, teamCards.map((c) =>
        ({ slug: c.player_slug, name: c.name, stars: c.stars, bonus: c.bonus, picture: c.picture })))}</template>` : ""}`;
    })()
      : squad.play === false ? "" : `<div class="crit">${tonight.ok ? "Not enough of your players tonight" : "No ranges for tonight yet"}</div>`}
    ${squad.play === false || squadClaim || squad.retryNote ? "" : `<div class="foot">${teamLive ? "now = scored so far (top 3 marked) · → projected final · " : ""}tap a name to see the lineup${tonight.team_calibration ? "" : " · simulated chance (no correction yet)"}</div>`}
  </div>` : ""}<div class="page">
${arcViews.map((v) => `<div class="arcv${anyLiveHead && arcViews.length > 1 ? " lh" : ""}" id="arcv${v.key}"${v.key ? ` style="display:none"` : ""}>${arcBody(v)}</div>`).join("")}
  </div><div class="page">
    <div class="chance">Daily pick${pickLive ? `: ${pct(pickLive.p)}` : pickChance != null ? `: ${pct(pickChance)}` : ""}</div>
    <div class="board">${pickLive ? `Live · ${gameState(pickLive.lv)}` : pickLocked ? "Your pick · game under way" : "Sorare projection vs last-10 average"}</div>
    ${picker ? (() => {
      const isHome = picker.home !== 0;
      const [first, second] = isHome ? [picker.team, picker.opp] : [picker.opp, picker.team];
      const tm = (code, own) => `<span class="${own ? "own" : "opp"}">${esc(code)}</span>`;
      const pickId = REG.push({ p: { ...picker, bonus: 1, lv: pickLive ? pickLive.lv : dailyPick?.live }, ctx: "pick" }) - 1;
      return `<div class="pick" onclick="pp(${pickId})">${picker.picture ? `<img src="${esc(picker.picture)}" alt="" style="width:100%;border-radius:10px;display:block">`
          : `<div class="noimg">${esc(picker.name)}</div>`}</div>
        <div class="pname">${esc(picker.name)}</div>
        <div class="teams" style="text-align:center;font-size:15px;margin-top:3px">${tm(first, isHome)}<span class="v">v</span>${tm(second, !isHome)}</div>
        ${pickLive ? `<div class="pstats">
          <div><div class="n${pickLive.now >= pickLive.need ? " edge" : ""}">${Math.round(pickLive.now)}</div><div class="l">now</div></div>
          <div><div class="n" style="color:${pickLive.mean >= pickLive.need ? "#7CFC9A" : "#ff8a8a"}">${Math.round(pickLive.mean)}</div><div class="l">projected</div></div>
          <div><div class="n">${Math.round(pickLive.need)}</div><div class="l">needed</div></div>
        </div>` : ""}
        <div class="pstats"${pickLive ? ' style="display:none"' : ""}>
          <div><div class="n edge${picker.proj > MIN_PROJECTED ? "" : " neg"}">${picker.proj != null ? picker.proj.toFixed(1) : "–"}</div><div class="l">projection</div></div>
          <div><div class="n edge${picker.edge > MIN_DAILY_PICKER ? "" : " neg"}">${picker.edge != null ? `${picker.edge >= 0 ? "+" : ""}${picker.edge.toFixed(1)}` : "–"}</div><div class="l">edge</div></div>
        </div>
        <div class="crit">${picker.meets ? `Meets both criteria (edge &gt; ${MIN_DAILY_PICKER}, projection &gt; ${MIN_PROJECTED})`
          : pickLocked ? `Below the criteria (edge &gt; ${MIN_DAILY_PICKER}, projection &gt; ${MIN_PROJECTED})`
          : `Best available: below the criteria (edge &gt; ${MIN_DAILY_PICKER}, projection &gt; ${MIN_PROJECTED})`}</div>
        ${dailyPick && !pickLocked ? `<div class="crit" id="curpick">${dailyPick.slug === picker.player_slug ? "This is your current pick ✓" : `Your current pick: ${esc(dailyPick.name)}`}</div>` : ""}
        ${DAILY_TASK_ID && !pickLocked && picker.player_slug && dailyPick?.slug !== picker.player_slug
          ? `<a class="swap" id="swap" href="sorare-action://swap">Change pick to ${esc(picker.name)}</a>` : ""}
        ${picker.injury !== "None" ? `<div class="crit" style="color:#ffb84a">${esc(picker.injury)}</div>` : ""}`;
    })() : `<div class="crit">No player with a Sorare projection tonight</div>`}
  </div><div class="page" id="profpage">
    <div class="chance">Profile</div>
    <div id="profbody"><div class="crit">Loading your packs and stats…</div></div>
  </div>`}</div>
  ${singlePage ? "" : '<div class="dots" id="dots"></div>'}
  <script>
    const pg = document.getElementById("pages"), dots = document.getElementById("dots");
    const n = pg.children.length, home = Math.min(n - 1, ${startPage ?? (squad && !singlePage ? 1 : 0)});  // Arcade page, or where you were before a refresh
    const draw = (k) => { if (!dots) return; dots.innerHTML = Array.from({ length: n }, (_, j) => j === k ? "<b>●</b>" : "●").join(" "); };
    const goHome = () => { pg.style.scrollSnapType = "none"; pg.scrollLeft = home * pg.clientWidth; pg.style.scrollSnapType = ""; draw(home); };
    goHome();
    window.addEventListener("load", goHome);
    // the Profile page (last) loads in the background once this page is up, so it's ready when you get there
    let profAsked = false;
    const profLoad = () => { if (!profAsked && document.getElementById("profpage")) { profAsked = true; location.href = "sorare-action://profile"; } };
    pg.addEventListener("scroll", () => draw(Math.round(pg.scrollLeft / pg.clientWidth)));
    window.addEventListener("load", () => setTimeout(profLoad, 400));
    // tap a teammate's name: show or hide their lineup
    // squad rows as tall as the screen allows with room for all 10 squad lineups (no scrolling)
    function fitMates() {
      document.querySelectorAll(".mates").forEach((m) => {
        const top = m.getBoundingClientRect().top, avail = window.innerHeight - top - 74;   // footer line + page dots
        const h = Math.max(24, Math.min(54, Math.floor(avail / 10) - 3));
        m.style.setProperty("--mh", h + "px");
        m.style.setProperty("--mf", Math.max(12, Math.min(17, Math.round(h * 0.36))) + "px");
      });
    }
    window.addEventListener("load", fitMates);
    function tog(k) { const e = document.getElementById("mt" + k); if (e) e.classList.toggle("open"); }
    function av(k) {   // Arcade: Live / Today / + Tomorrow (each view draws its own switch)
      document.querySelectorAll(".arcv").forEach((v) => { v.style.display = v.id === "arcv" + k ? "" : "none"; });
    }
    // tap a card: the script works out that player's panel and slides it in
    function pp(i) { location.href = "sorare-action://player?i=" + i; }
    function showPanel(html) {
      const s = document.getElementById("psheet");
      s.innerHTML = '<div class="grab"></div>' + html; s.scrollTop = 0;
      const o = document.getElementById("pov");
      if (o.classList.contains("open")) return;
      // slide up from the bottom while the page behind dims
      s.style.transition = "none"; s.style.transform = "translateY(100%)"; o.style.opacity = "0";
      o.classList.add("open");
      void s.offsetHeight;
      s.style.transition = "transform .28s cubic-bezier(.2,.8,.2,1)"; s.style.transform = "translateY(0)";
      o.style.transition = "opacity .2s"; o.style.opacity = "1";
      setTimeout(() => { s.style.transition = ""; }, 300);
    }
    function setPv(html) { const e = document.getElementById("pv"); if (e) e.innerHTML = html; }
    function closePanel() {
      const s = document.getElementById("psheet"), o = document.getElementById("pov");
      s.style.transition = "transform .2s ease-in"; s.style.transform = "translateY(100%)";
      o.style.transition = "opacity .2s"; o.style.opacity = "0";
      setTimeout(() => { o.classList.remove("open"); s.style.transition = ""; s.style.transform = ""; o.style.opacity = ""; }, 200);
    }
    // pull the panel down to close it (from its top, or anywhere once it's scrolled to the top)
    (() => {
      const s = document.getElementById("psheet");
      let y0 = null, dy = 0;
      s.addEventListener("touchstart", (e) => { y0 = s.scrollTop <= 0 ? e.touches[0].clientY : null; dy = 0; s.style.transition = ""; }, { passive: true });
      s.addEventListener("touchmove", (e) => {
        if (y0 == null) return;
        dy = e.touches[0].clientY - y0;
        if (dy > 0) { s.style.transform = "translateY(" + dy + "px)"; if (e.cancelable) e.preventDefault(); }
        else { s.style.transform = ""; }
      }, { passive: false });
      s.addEventListener("touchend", () => {
        if (y0 == null) return;
        y0 = null;
        if (dy > 90) closePanel();
        else { s.style.transition = "transform .15s ease-out"; s.style.transform = ""; }
      });
    })();
    // pull down from the top of a page to refresh (only then: nothing reloads by itself)
    const ptr = document.getElementById("ptr");
    let y0 = null, pulled = false, busy = false;
    document.addEventListener("touchstart", (e) => { y0 = window.scrollY <= 0 && !busy && !document.getElementById("pov").classList.contains("open") ? e.touches[0].clientY : null; pulled = false; }, { passive: true });
    document.addEventListener("touchmove", (e) => {
      if (y0 == null) return;
      const dy = e.touches[0].clientY - y0;
      if (dy > 20) { ptr.classList.add("show"); pulled = dy > 90; ptr.textContent = pulled ? "Release to refresh" : "Pull to refresh"; }
      else { ptr.classList.remove("show"); pulled = false; }
    }, { passive: true });
    document.addEventListener("touchend", () => {
      if (y0 == null) return;
      y0 = null;
      if (!pulled) { ptr.classList.remove("show"); return; }
      busy = true; ptr.textContent = "Refreshing…";
      location.href = "sorare-action://refresh?p=" + Math.round(pg.scrollLeft / pg.clientWidth);
    });
  </script>
  </body></html>`;
    const wv = existingWv || new WebView();
    let swapping = false;
    let submittingTeam = false, submittingArc = false;
    let refreshing = false, profileStarted = false;
    wv.shouldAllowRequest = (req) => {
      const u = String(req.url);
      if (u.startsWith("sorare-action://profile")) {
        if (profileStarted) return false;   // once per run: only a new run or pull-to-refresh loads it again
        profileStarted = true;
        (async () => {
          let html;
          try { html = profileHtml(await fetchProfile()); }
          catch (err) { html = `<div class="crit">Couldn't load your profile: ${esc(err.message)}</div>`; console.log("Profile: " + err.stack); }
          await wv.evaluateJavaScript(`(() => { const b = document.getElementById("profbody"); if (!b) return 1;
            const t = document.createElement("div"); t.innerHTML = ${JSON.stringify(html)};
            const imgs = [...t.querySelectorAll("img")].map((im) => new Promise((r) => { const p = new Image(); p.onload = p.onerror = r; p.src = im.src; }));
            Promise.race([Promise.all(imgs), new Promise((r) => setTimeout(r, 6000))]).then(() => { b.replaceChildren(...t.childNodes); });
            return 1; })()`).catch(() => {});
        })();
        return false;
      }
      if (u.startsWith("sorare-action://player")) {
        const e = REG[parseInt((u.match(/i=(\d+)/) || [])[1] ?? "-1", 10)];
        if (e) (async () => {
          let html;
          try { html = panelHtml(e); } catch (err) { html = `<div class="pbox pl">Couldn't work out this player: ${esc(err.message)}</div>`; console.log("Panel: " + err.stack); }
          await wv.evaluateJavaScript(`showPanel(${JSON.stringify(html)}); 1`).catch(() => {});
          if (html.includes('id="pv"')) {
            const v = (() => { try { return e.ctx === "pick" ? bestPickSwap(e) : bestSwap(e); } catch (err) { console.log("Swap: " + err.message); return null; } })();
            const txt = !v ? "Couldn't work it out"
              : v.pick ? (v.swap ? `With him <span style="color:#7CFC9A">${pct(v.withHim)}</span> · best alternative ${esc(v.swap.name)} <span style="color:${v.swap.c > v.withHim ? "#7CFC9A" : "#ff8a8a"}">${pct(v.swap.c)}</span>
                ${v.swap.c > v.withHim ? `<div class="pl" style="margin-top:3px">The suggested pick is the alternative: it has the best chance tonight</div>` : ""}`
                : `With him <span style="color:#7CFC9A">${pct(v.withHim)}</span> · no other player still to play`)
              : v.swap ? `With him <span style="color:#7CFC9A">${pct(v.withHim)}</span> · best swap ${esc(v.swap.name)} <span style="color:${v.swap.c > v.withHim ? "#7CFC9A" : "#ff8a8a"}">${pct(v.swap.c)}</span>
                <div class="pl" style="margin-top:3px">${v.swap.c > v.withHim ? "Swapping him for " + esc(v.swap.name) + " would raise your chance" : Math.round((v.withHim - v.swap.c) * 100) < 1 ? "About the same: either card works" : ""}</div>`
              : `With him <span style="color:#7CFC9A">${pct(v.withHim)}</span> · no other card fits the 16 stars`;
            await wv.evaluateJavaScript(`setPv(${JSON.stringify(txt)}); 1`).catch(() => {});
          }
        })();
        return false;
      }
      if (u.startsWith("sorare-action://refresh")) {
        if (!refreshing) {
          refreshing = true;
          const page = parseInt((u.match(/p=(\d+)/) || [])[1] ?? "0", 10);
          (async () => {
            try { await run(page, wv); } catch (e) {
              console.log("Refresh failed: " + e.message);
              await wv.evaluateJavaScript(`(() => { const p = document.getElementById("ptr"); if (p) p.textContent = ${JSON.stringify("Couldn't refresh: " + e.message.slice(0, 60))}; return 1; })()`).catch(() => {});
              refreshing = false;
            }
          })();
        }
        return false;
      }
      if (String(req.url).startsWith("sorare-action://arcade")) {
        const k = Number((/[?&]v=(\d)/.exec(String(req.url)) || [])[1] || 0), v = arcViews[k];
        if (!submittingArc && v?.showSub) {
          submittingArc = true;
          const id = (x) => x + (k || "");
          (async () => {
            const set = (txt, cls) => wv.evaluateJavaScript(`(() => { const b = document.getElementById("${id("arcsub")}"); if (b) { b.textContent = ${JSON.stringify(txt)}; b.className = "swap ${cls}"; } return 1; })()`).catch(() => {});
            await set("Submitting…", "busy");
            try {
              await submitSquadLineup(board.myCurrentStep.id, submitted?.lineupId || null, v.sugg);
              // no new suggestion until the next run or a pull to refresh: drop the button and let the cards
              // take back its space; the other view now shows whether it matches what you sent
              const others = arcViews.filter((o) => o.key !== k && o.sugg);
              v.showSub = false;
              const cw = arcViews.length > 1 ? arcCw() : cwFor(22 * arcInjRows + 26 - 18);
              await wv.evaluateJavaScript(`(() => { const b = document.getElementById("${id("arcsub")}"); if (b) b.remove();
                const c = document.getElementById("${id("curarc")}"); if (c) c.textContent = "This is your current lineup ✓";
                ${others.map((o) => `{ const e = document.getElementById("curarc${o.key || ""}"); if (e) e.textContent = ${JSON.stringify(arcKey(o.sugg) === arcKey(v.sugg) ? "This is your current lineup ✓" : "Your current lineup is different")}; }`).join("\n")}
                ${cw ? `document.body.style.setProperty("--cw", ${JSON.stringify(cw)});` : `document.body.style.removeProperty("--cw");`}
                return 1; })()`).catch(() => {});
              console.log(`Arcade lineup submitted (${k ? "today + tomorrow" : "today"} view)`);
            } catch (e) {
              await set(`Couldn't submit: ${e.message}`.slice(0, 80), "err");
              submittingArc = false;
            }
          })();
        }
        return false;
      }
      if (String(req.url).startsWith("sorare-action://team")) {
        if (!submittingTeam && showTeamSubmit) {
          submittingTeam = true;
          (async () => {
            const set = (txt, cls) => wv.evaluateJavaScript(`(() => { const b = document.getElementById("teamsub"); if (b) { b.textContent = ${JSON.stringify(txt)}; b.className = "swap ${cls}"; } return 1; })()`).catch(() => {});
            await set("Submitting…", "busy");
            try {
              await submitSquadLineup(squad.stepId, squad.myLineupId, plan.best.team.map((i) => pool[i]));
              await wv.evaluateJavaScript(`(() => { const b = document.getElementById("teamsub"); if (b) b.remove();
                const c = document.getElementById("curteam"); if (c) c.textContent = "This is your current lineup ✓";
                const m = document.getElementById("tmates"), a = document.getElementById("tmatesAfter");
                if (m && a) { m.innerHTML = a.innerHTML; a.remove(); }   // your row now holds the lineup you sent
                return 1; })()`).catch(() => {});
              console.log("Team lineup submitted");   // no reload: a new suggestion only on the next run or a pull
            } catch (e) {
              await set(`Couldn't submit: ${e.message}`.slice(0, 80), "err");
              submittingTeam = false;
            }
          })();
        }
        return false;
      }
      if (!String(req.url).startsWith("sorare-action://swap")) return true;
      if (!swapping && picker) {
        swapping = true;
        (async () => {
          const set = (txt, cls) => wv.evaluateJavaScript(`(() => { const b = document.getElementById("swap"); if (b) { b.textContent = ${JSON.stringify(txt)}; b.className = "swap ${cls}"; } return 1; })()`).catch(() => {});
          await set("Changing pick…", "busy");
          try {
            const name = await changeDailyPick(picker.player_slug);
            await wv.evaluateJavaScript(`(() => { const b = document.getElementById("swap"); if (b) b.remove();
              const c = document.getElementById("curpick"); if (c) c.textContent = "This is your current pick ✓"; return 1; })()`).catch(() => {});
            console.log(`Daily pick changed to ${name}`);
          } catch (e) {
            await set(`Couldn't change: ${e.message}`.slice(0, 80), "err");
            swapping = false;
          }
        })();
      }
      return false;
    };
    await wv.loadHTML(html);
    if (!existingWv) await wv.present(false);
  }
  RUN_LINES = refreshRunning ? ["Daily refresh is running", boardLine.replace(" · lineup already set", "")]
    : noGames ? ["No games for today", boardLine.replace(" · lineup already set", "")] : lines;
}
if ((await run(null, null)) === "restart") { Script.complete(); return; }
Script.setShortcutOutput(RUN_LINES.join("\n"));
Script.complete();
