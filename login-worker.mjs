// QR login worker for line-panel. Usage: node login-worker.mjs <dir> <device>
// Writes status.json in <dir>: {state: starting|qr|pin|done|error, qrUrl, pin, mid, name, error}
// and the session into <dir>/storage.json.
import fs from "node:fs";
import path from "node:path";
import { BaseClient } from "@evex-dev/linejs/base";
import { FileStorage } from "@evex-dev/linejs/storage";

const dir = process.argv[2];
const device = process.argv[3] || "DESKTOPWIN";
const statusPath = path.join(dir, "status.json");

let state = { state: "starting" };
function setStatus(patch) {
  state = { ...state, ...patch };
  fs.writeFileSync(statusPath, JSON.stringify(state));
}

const timer = setTimeout(() => {
  setStatus({ state: "error", error: "timeout (10 min)" });
  process.exit(1);
}, 10 * 60 * 1000);

try {
  const storage = new FileStorage(path.join(dir, "storage.json"));
  const base = new BaseClient({ device, storage, legy: { encrypted: false } });
  // linejs 3.6.9: withQrCode() returns void; the token arrives via
  // the update:authtoken event (same pattern as okline-bot bridge.mjs).
  base.on("update:authtoken", async (t) => {
    try { if (t) await storage.set(".auth", t); } catch {}
  });
  base.on("qrcall", (url) => setStatus({ state: "qr", qrUrl: url }));
  base.on("pincall", (pin) => setStatus({ state: "pin", pin: String(pin) }));
  const ret = await base.loginProcess.withQrCode({});
  const token =
    (typeof ret === "string" && ret) ||
    base.authToken ||
    (await storage.get(".auth"));
  if (!token) throw new Error("no token after login");
  await storage.set(".auth", token);
  let mid = "";
  let name = "";
  try {
    const prof = await base.talk.getProfile();
    mid = prof.mid || "";
    name = prof.displayName || "";
  } catch {}
  clearTimeout(timer);
  setStatus({ state: "done", mid, name });
  process.exit(0);
} catch (e) {
  clearTimeout(timer);
  setStatus({ state: "error", error: String((e && e.message) || e) });
  process.exit(1);
}
