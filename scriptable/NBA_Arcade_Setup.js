// NBA Arcade setup: run once on a new phone before the NBA Arcade script.
//
// Asks for your Sorare email, password and API key, saves them in this phone's Keychain
// (only this phone can read them), then signs in once to check they work.
// If your account uses two-factor authentication, it also asks for the code from your app.
// Run it again whenever NBA Arcade says sign-in failed (new password, new key, or the
// two-factor session has expired).

const API_URL = "https://api.sorare.com/graphql";
const AUD = "luka_magic";   // must match the NBA Arcade script

async function getBcrypt() {
  if (globalThis.dcodeIO && globalThis.dcodeIO.bcrypt) return globalThis.dcodeIO.bcrypt;
  const src = await new Request("https://cdnjs.cloudflare.com/ajax/libs/bcryptjs/2.4.3/bcrypt.min.js").loadString();
  if (typeof setTimeout === "undefined") {
    globalThis.setTimeout = (fn, ms) => { const t = new Timer(); t.timeInterval = ms || 0; t.schedule(fn); return t; };
  }
  (0, eval)(src);
  return globalThis.dcodeIO.bcrypt;
}

// Read a JSON answer; if the server sends something else (a web page, a block), say which step and what came back
async function loadJson(req, what) {
  const text = await req.loadString();
  try { return JSON.parse(text); } catch (e) {
    const code = req.response?.statusCode;
    const snippet = String(text || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
    throw new Error(`${what}: unexpected answer${code ? ` (HTTP ${code})` : ""}${snippet ? `: ${snippet}` : ""}`);
  }
}

const get = (k) => (Keychain.contains(k) ? Keychain.get(k) : "");

async function message(title, text) {
  const a = new Alert();
  a.title = title;
  a.message = text;
  a.addAction("OK");
  await a.presentAlert();
}

async function signIn(apiKey, input) {
  const req = new Request(API_URL);
  req.method = "POST";
  req.headers = { "Content-Type": "application/json", "APIKEY": apiKey };
  req.body = JSON.stringify({
    query: `mutation SignIn($input: signInInput!) { signIn(input: $input) {
      currentUser { slug nickname } jwtToken(aud: "${AUD}") { token expiredAt }
      otpSessionChallenge errors { message } } }`,
    variables: { input },
  });
  const res = await loadJson(req, "Sorare sign-in");
  if (res?.errors?.length) throw new Error(res.errors.map((e) => e.message).join("; "));
  return res?.data?.signIn;
}

// 1. Ask for the details (email and API key are pre-filled if already saved; the password never is)
const form = new Alert();
form.title = "Sorare sign-in";
form.message = "Saved only in this phone's Keychain. Your API key comes from your Sorare account settings.";
form.addTextField("Email", get("sorare_email"));
form.addSecureTextField("Password", "");
form.addTextField("API key", get("sorare_api_key"));
form.addAction("Save and test");
form.addCancelAction("Cancel");
if ((await form.presentAlert()) === -1) return;

const email = form.textFieldValue(0).trim();
const password = form.textFieldValue(1);
const apiKey = form.textFieldValue(2).trim();
if (!email || !password || !apiKey) {
  await message("Missing details", "Email, password and API key are all needed. Nothing was saved.");
  return;
}

try {
  // 2. Sign in once with these details
  const saltRes = new Request(`https://api.sorare.com/api/v1/users/${encodeURIComponent(email)}`);
  const saltData = await loadJson(saltRes, "Sorare account lookup");
  if (!saltData?.salt) throw new Error("Sorare doesn't know this email");
  const hashed = (await getBcrypt()).hashSync(password, saltData.salt);
  let r = await signIn(apiKey, { email, password: hashed });

  // 3. Two-factor: ask for the code and finish the sign-in
  if (!r?.jwtToken && r?.otpSessionChallenge) {
    const otp = new Alert();
    otp.title = "Two-factor code";
    otp.message = "Enter the 6-digit code from your authenticator app.";
    otp.addTextField("Code", "");
    otp.addAction("Continue");
    otp.addCancelAction("Cancel");
    if ((await otp.presentAlert()) === -1) return;
    r = await signIn(apiKey, { otpSessionChallenge: r.otpSessionChallenge, otpAttempt: otp.textFieldValue(0).trim() });
  }

  if (!r?.jwtToken) {
    const why = (r?.errors || []).map((e) => e.message).join("; ") || "no session returned";
    throw new Error(why);
  }

  // 4. Save: the details, and the fresh session so NBA Arcade starts signed in
  Keychain.set("sorare_email", email);
  Keychain.set("sorare_password", password);
  Keychain.set("sorare_api_key", apiKey);
  Keychain.set("sorare_jwt", JSON.stringify(r.jwtToken));
  const until = new Date(r.jwtToken.expiredAt).toLocaleDateString();
  await message("All set ✓", `Signed in as ${r.currentUser?.nickname || email}. You can now run NBA Arcade.\n\nSession valid until ${until}.`);
} catch (e) {
  await message("Couldn't sign in", `${e.message}\n\nNothing was saved. Check the details and run this again.`);
}
