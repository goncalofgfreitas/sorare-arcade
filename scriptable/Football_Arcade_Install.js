// Football Arcade installer: paste this into a new Scriptable script named "Football Arcade" and run it once.
// It downloads the full script from GitHub over itself and starts it; from then on the script updates itself.
// Sign-in uses the same Keychain entries as NBA Arcade (sorare_email, sorare_password, sorare_api_key).
const r = new Request("https://raw.githubusercontent.com/goncalofgfreitas/sorare-arcade/main/scriptable/Football_Arcade.js?t=" + Date.now());
const code = await r.loadString();
if (r.response?.statusCode !== 200 || !code.includes("const SCRIPT_VERSION")) {
  const a = new Alert(); a.title = "Couldn't download Football Arcade"; a.message = `HTTP ${r.response?.statusCode}`; a.addAction("OK"); await a.presentAlert();
} else {
  const fm = module.filename.includes("/Mobile Documents/") ? FileManager.iCloud() : FileManager.local();
  fm.writeString(module.filename, code);
  Safari.open(`scriptable:///run/${encodeURIComponent(Script.name())}`);
}
Script.complete();
