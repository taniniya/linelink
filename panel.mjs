// line-panel: LINE アカウント管理パネル (Web UI)
// 機能: アカウント追加 (QRログイン、PC版LINEとして接続)、招待リンクでグループ参加、
// グループ一覧、メンバー一覧と個別/選択キック、メッセージ送信 (1回のみ)、グループ退出。
// 設定は環境変数: PANEL_PORT (既定 3005), PANEL_HOST (既定 0.0.0.0), LINE_DEVICE (既定 DESKTOPWIN)
// 注意: LAN / VPN (Tailscale等) の中だけで使ってください。インターネットへ直接公開しないこと。
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { BaseClient } from "@evex-dev/linejs/base";
import { FileStorage } from "@evex-dev/linejs/storage";
import QRCode from "qrcode";
import { createApiV1 } from "./api-v1.mjs";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PANEL_PORT || process.env.PORT || 3005);
const HOST = process.env.PANEL_HOST || "0.0.0.0";
const DEVICE = process.env.LINE_DEVICE || "DESKTOPWIN";
const PAGE = fs.readFileSync(path.join(DIR, "page.html"), "utf8");

const AUTH_PATH = path.join(DIR, "auth.json");
const SESSIONS_PATH = path.join(DIR, "sessions.json");
const ACCOUNTS_PATH = path.join(DIR, "accounts.json");
const ACCOUNTS_DIR = path.join(DIR, "accounts");
const LOGIN_DIR = path.join(DIR, "logins");
fs.mkdirSync(ACCOUNTS_DIR, { recursive: true });
fs.mkdirSync(LOGIN_DIR, { recursive: true });

// ---------- auth ----------
function loadJson(p, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return fallback;
  }
}
function saveJson(p, obj) {
  fs.writeFileSync(p, JSON.stringify(obj));
}
function hashPassword(password, salt) {
  return crypto.pbkdf2Sync(password, salt, 200000, 32, "sha256");
}
function getAuth() {
  return loadJson(AUTH_PATH, null);
}
function verifyPassword(password) {
  const auth = getAuth();
  if (!auth) return false;
  const h = hashPassword(password, Buffer.from(auth.salt, "hex"));
  return crypto.timingSafeEqual(h, Buffer.from(auth.hash, "hex"));
}
function getSessions() {
  return loadJson(SESSIONS_PATH, {});
}
function createSession() {
  const token = crypto.randomBytes(32).toString("hex");
  const sessions = getSessions();
  sessions[token] = Date.now() + 180 * 24 * 3600 * 1000;
  saveJson(SESSIONS_PATH, sessions);
  return token;
}
function validSession(token) {
  if (!token) return false;
  const sessions = getSessions();
  return sessions[token] && sessions[token] > Date.now();
}
const loginFails = new Map(); // ip -> {count, lockedUntil}
function loginLocked(ip) {
  const f = loginFails.get(ip);
  return f && f.lockedUntil > Date.now();
}
function noteLoginFail(ip) {
  const f = loginFails.get(ip) || { count: 0, lockedUntil: 0 };
  f.count += 1;
  if (f.count >= 5) {
    f.lockedUntil = Date.now() + 5 * 60 * 1000;
    f.count = 0;
  }
  loginFails.set(ip, f);
}

// ---------- accounts / clients ----------
function getAccounts() {
  return loadJson(ACCOUNTS_PATH, []);
}
function saveAccounts(list) {
  saveJson(ACCOUNTS_PATH, list);
}
const clients = new Map();
async function getClient(acc) {
  const hit = clients.get(acc.id);
  if (hit) return hit;
  const storage = new FileStorage(acc.storage);
  const base = new BaseClient({
    device: acc.device || DEVICE,
    storage,
    legy: { encrypted: false },
  });
  const token = await storage.get(".auth");
  if (!token) throw new Error("no auth token for account");
  await base.loginProcess.login({ authToken: token, skipCheck: true });
  // skipCheck leaves client.profile unset, and E2EE send needs profile.mid.
  try {
    base.profile = await base.talk.getProfile();
  } catch {
    base.profile = { mid: acc.mid, displayName: acc.name };
  }
  const entry = {
    base,
    seq: 100000 + Math.floor(Math.random() * 800000),
  };
  clients.set(acc.id, entry);
  return entry;
}
function findAccount(id) {
  return getAccounts().find((a) => a.id === id);
}
// linejs returns groupExtra.memberMids as a {mid: joinedTs} map, not an array.
function memberList(ge) {
  const mm = ge && ge.memberMids;
  if (!mm) return [];
  return Array.isArray(mm) ? mm : Object.keys(mm);
}

// ---------- login sessions (QR) ----------
const loginSessions = new Map(); // sid -> {dir, registeredAccountId}
function startLogin() {
  const sid = crypto.randomBytes(8).toString("hex");
  const dir = path.join(LOGIN_DIR, sid);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify({ state: "starting" }));
  const out = fs.openSync(path.join(dir, "worker.log"), "a");
  const child = spawn(
    process.execPath,
    [path.join(DIR, "login-worker.mjs"), dir, DEVICE],
    { detached: true, stdio: ["ignore", out, out] }
  );
  child.unref();
  loginSessions.set(sid, { dir, registeredAccountId: null });
  return sid;
}
function readLoginStatus(sid) {
  const s = loginSessions.get(sid);
  if (!s) return null;
  const st = loadJson(path.join(s.dir, "status.json"), { state: "starting" });
  if (st.state === "done" && !s.registeredAccountId) {
    const id = crypto.randomBytes(6).toString("hex");
    const storagePath = path.join(ACCOUNTS_DIR, id + ".storage.json");
    fs.copyFileSync(path.join(s.dir, "storage.json"), storagePath);
    const accounts = getAccounts();
    accounts.push({
      id,
      name: st.name || "アカウント",
      mid: st.mid || "",
      storage: storagePath,
      device: DEVICE,
      addedAt: new Date().toISOString(),
    });
    saveAccounts(accounts);
    s.registeredAccountId = id;
    st.accountId = id;
  }
  return st;
}

// ---------- http helpers ----------
function sendJson(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
      if (body.length > 65536) req.destroy();
    });
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}
function sessionToken(req) {
  const cookie = req.headers.cookie || "";
  const m = cookie.match(/lp_session=([0-9a-f]{64})/);
  return m ? m[1] : null;
}
function errMsg(e) {
  return String((e && e.message) || e).slice(0, 300);
}
const apiV1 = createApiV1({
  dir: DIR,
  getAccounts,
  findAccount,
  getClient,
  memberList,
  sendJson,
  readBody,
  errMsg,
  hashPassword,
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;
  try {
    if (req.method === "GET" && p === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(PAGE);
      return;
    }
    if (req.method === "GET" && p === "/api/me") {
      sendJson(res, 200, {
        setupNeeded: !getAuth(),
        loggedIn: validSession(sessionToken(req)),
      });
      return;
    }
    if (req.method === "POST" && p === "/api/setup") {
      if (getAuth()) return sendJson(res, 400, { error: "already set up" });
      const { password } = await readBody(req);
      if (!password || String(password).length < 6)
        return sendJson(res, 400, { error: "パスワードは6文字以上" });
      const salt = crypto.randomBytes(16);
      saveJson(AUTH_PATH, {
        salt: salt.toString("hex"),
        hash: hashPassword(String(password), salt).toString("hex"),
      });
      const token = createSession();
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Set-Cookie": `lp_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${180 * 24 * 3600}`,
      });
      res.end('{"ok":true}');
      return;
    }
    if (req.method === "POST" && p === "/api/login") {
      const ip = req.socket.remoteAddress || "?";
      if (loginLocked(ip))
        return sendJson(res, 429, { error: "試行が多すぎます。5分後にどうぞ" });
      const { password } = await readBody(req);
      if (!verifyPassword(String(password || ""))) {
        noteLoginFail(ip);
        return sendJson(res, 401, { error: "パスワードが違います" });
      }
      const token = createSession();
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Set-Cookie": `lp_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${180 * 24 * 3600}`,
      });
      res.end('{"ok":true}');
      return;
    }
    // REST API v1 (APIキー認証、パネルのセッションは不要)
    if (p.startsWith("/api/v1")) {
      if (await apiV1(req, res, url)) return;
    }

    // everything below needs a session
    if (!validSession(sessionToken(req)))
      return sendJson(res, 401, { error: "login required" });

    if (req.method === "GET" && p === "/api/accounts") {
      sendJson(
        res,
        200,
        getAccounts().map((a) => ({ id: a.id, name: a.name, mid: a.mid }))
      );
      return;
    }
    if (req.method === "POST" && p === "/api/accounts/start-login") {
      const sid = startLogin();
      sendJson(res, 200, { sid });
      return;
    }
    if (req.method === "GET" && p.startsWith("/api/login-status/")) {
      const sid = p.split("/")[3];
      const st = readLoginStatus(sid);
      if (!st) return sendJson(res, 404, { error: "no such login session" });
      sendJson(res, 200, {
        state: st.state,
        pin: st.pin || null,
        hasQr: Boolean(st.qrUrl),
        accountId: st.accountId || null,
        error: st.error || null,
      });
      return;
    }
    if (req.method === "GET" && p.startsWith("/api/login-qr/")) {
      const sid = p.split("/")[3].replace(/\.png$/, "");
      const s = loginSessions.get(sid);
      if (!s) return sendJson(res, 404, { error: "no such login session" });
      const st = loadJson(path.join(s.dir, "status.json"), {});
      if (!st.qrUrl) return sendJson(res, 404, { error: "qr not ready" });
const png = await QRCode.toBuffer(st.qrUrl, { width: 440, margin: 2 });
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Cache-Control": "no-cache",
      });
      res.end(png);
      return;
    }
    if (req.method === "GET" && p === "/api/groups") {
      const acc = findAccount(url.searchParams.get("account"));
      if (!acc) return sendJson(res, 404, { error: "account not found" });
      const { base } = await getClient(acc);
      const midsRes = await base.talk.getAllChatMids({
        request: { withMemberChats: true, withInvitedChats: false },
      });
      const mids = midsRes.memberChatMids || [];
      const groups = [];
      for (let i = 0; i < mids.length; i += 50) {
        const r = await base.talk.getChats({ chatMids: mids.slice(i, i + 50) });
        for (const c of r.chats || []) {
          const ge = c.extra && c.extra.groupExtra;
          groups.push({
            mid: c.chatMid,
            name: c.chatName || "(名前なし)",
            icon: c.picturePath || "",
            members: memberList(ge).length,
            type: c.type,
          });
        }
      }
      sendJson(res, 200, groups);
      return;
    }
    if (req.method === "GET" && p === "/api/members") {
      const acc = findAccount(url.searchParams.get("account"));
      if (!acc) return sendJson(res, 404, { error: "account not found" });
      const chat = url.searchParams.get("chat");
      const { base } = await getClient(acc);
      const r = await base.talk.getChats({ chatMids: [chat] });
      const c = (r.chats || [])[0];
      if (!c) return sendJson(res, 404, { error: "chat not found" });
      const ge = c.extra && c.extra.groupExtra;
      const memberMids = memberList(ge);
      const members = [];
      for (let i = 0; i < memberMids.length; i += 100) {
        const cr = await base.talk.getContacts({
          mids: memberMids.slice(i, i + 100),
        });
        const arr = Array.isArray(cr) ? cr : cr.contacts || [];
        for (const ct of arr)
          members.push({
            mid: ct.mid,
            name: ct.displayName || "(名前なし)",
            icon: ct.picturePath || "",
          });
      }
      sendJson(res, 200, { selfMid: acc.mid, members });
      return;
    }
    if (req.method === "POST" && p === "/api/join") {
      const { account, link } = await readBody(req);
      const acc = findAccount(account);
      if (!acc) return sendJson(res, 404, { error: "account not found" });
      const m = String(link || "").match(/ti\/g\/([A-Za-z0-9_-]+)/);
      if (!m) return sendJson(res, 400, { error: "招待リンクの形式が違います" });
      const ticketId = m[1];
      const entry = await getClient(acc);
      const found = await entry.base.talk.findChatByTicket({
        request: { ticketId },
      });
      const chat = found.chat || found;
      const chatMid = chat.chatMid;
      if (!chatMid) throw new Error("chat not found for ticket");
      entry.seq += 1;
      await entry.base.talk.acceptChatInvitationByTicket({
        request: { reqSeq: entry.seq, chatMid, ticketId },
      });
      sendJson(res, 200, { ok: true, name: chat.chatName || chatMid });
      return;
    }
    if (req.method === "POST" && p === "/api/kick") {
      const { account, chat, target } = await readBody(req);
      const acc = findAccount(account);
      if (!acc) return sendJson(res, 404, { error: "account not found" });
      if (target === acc.mid)
        return sendJson(res, 400, { error: "自分はキックできません" });
      const entry = await getClient(acc);
      entry.seq += 1;
      await entry.base.talk.deleteOtherFromChat({
        request: { reqSeq: entry.seq, chatMid: chat, targetUserMids: [target] },
      });
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === "POST" && p === "/api/kick-selected") {
      const { account, chat, targets } = await readBody(req);
      const acc = findAccount(account);
      if (!acc) return sendJson(res, 404, { error: "account not found" });
      const list = (Array.isArray(targets) ? targets : []).filter(
        (t) => t && t !== acc.mid
      );
      if (!list.length)
        return sendJson(res, 400, { error: "対象が選択されていません" });
      if (list.length > 50)
        return sendJson(res, 400, { error: "一度に選べるのは50人までです" });
      const entry = await getClient(acc);
      let ok = 0;
      const failed = [];
      for (const target of list) {
        entry.seq += 1;
        try {
          await entry.base.talk.deleteOtherFromChat({
            request: {
              reqSeq: entry.seq,
              chatMid: chat,
              targetUserMids: [target],
            },
          });
          ok += 1;
        } catch (e) {
          failed.push({ target, error: errMsg(e) });
        }
        await new Promise((r) => setTimeout(r, 300));
      }
      sendJson(res, 200, { ok, failed });
      return;
    }
    if (req.method === "POST" && p === "/api/send") {
      const { account, chat, text } = await readBody(req);
      const acc = findAccount(account);
      if (!acc) return sendJson(res, 404, { error: "account not found" });
      const t = String(text || "").trim();
      if (!t) return sendJson(res, 400, { error: "本文が空です" });
      if (t.length > 150)
        return sendJson(res, 400, { error: "150文字以内にしてください" });
      const { base } = await getClient(acc);
      await base.talk.sendMessage({ to: chat, text: t });
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === "POST" && p === "/api/leave") {
      const { account, chat } = await readBody(req);
      const acc = findAccount(account);
      if (!acc) return sendJson(res, 404, { error: "account not found" });
      const entry = await getClient(acc);
      entry.seq += 1;
      try {
        await entry.base.talk.deleteSelfFromChat({
          request: { reqSeq: entry.seq, chatMid: chat },
        });
      } catch {
        await entry.base.talk.leaveRoom({ reqSeq: entry.seq, roomId: chat });
      }
      sendJson(res, 200, { ok: true });
      return;
    }
    sendJson(res, 404, { error: "not found" });
  } catch (e) {
    sendJson(res, 500, { error: errMsg(e) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`line-panel listening on http://${HOST}:${PORT} (device: ${DEVICE})`);
});
