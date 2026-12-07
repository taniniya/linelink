// api-v1.mjs — LineLink REST API (v1)
// Web画面とは別の操作経路。プログラムや curl から叩くための API。
// 認証: APIキー (ヘッダ `X-API-Key: <key>` または `Authorization: Bearer <key>`)
// キーの作り方: `node api-key.mjs` (表示は1回だけ、保存はハッシュのみ)
//   または環境変数 LINELINK_API_KEY に直接キーを設定してもよい。
// 設計方針: Web版と同じ範囲だけを公開する (単発送信のみ、連投なし、全員一括キックなし)。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const API_VERSION = "1.1.0";
const MAX_TEXT = 150;
const MAX_BULK = 50;

function sha256(s) {
  return crypto.createHash("sha256").update(String(s)).digest();
}

export function createApiV1(ctx) {
  const { dir, getAccounts, findAccount, getClient, memberList, sendJson, readBody, errMsg, hashPassword } =
    ctx;
  const KEY_PATH = path.join(dir, "api-key.json");

  function loadStoredKey() {
    try {
      return JSON.parse(fs.readFileSync(KEY_PATH, "utf8"));
    } catch {
      return null;
    }
  }
  function keyConfigured() {
    return Boolean(process.env.LINELINK_API_KEY || loadStoredKey());
  }
  function checkKey(provided) {
    if (!provided) return false;
    const envKey = process.env.LINELINK_API_KEY;
    if (envKey) {
      return crypto.timingSafeEqual(sha256(provided), sha256(envKey));
    }
    const stored = loadStoredKey();
    if (!stored || !stored.salt || !stored.hash) return false;
    const h = hashPassword(String(provided), Buffer.from(stored.salt, "hex"));
    return crypto.timingSafeEqual(h, Buffer.from(stored.hash, "hex"));
  }
  function providedKey(req) {
    const h = req.headers["x-api-key"];
    if (typeof h === "string" && h) return h;
    const a = req.headers.authorization || "";
    const m = a.match(/^Bearer\s+(.+)$/i);
    return m ? m[1] : null;
  }

  function resolveAccount(id) {
    const acc = findAccount(id) || getAccounts().find((a) => a.mid === id);
    return acc || null;
  }
  async function contactsByMids(base, mids) {
    const out = [];
    for (let i = 0; i < mids.length; i += 100) {
      const cr = await base.talk.getContacts({ mids: mids.slice(i, i + 100) });
      const arr = Array.isArray(cr) ? cr : cr.contacts || [];
      for (const ct of arr)
        out.push({
          mid: ct.mid,
          name: ct.displayName || "(名前なし)",
          icon: ct.picturePath || "",
          statusMessage: ct.statusMessage || "",
        });
    }
    return out;
  }
  async function nextSeq(entry) {
    entry.seq += 1;
    return entry.seq;
  }

  // ------------------------------------------------------------ routing
  async function handle(req, res, url) {
    const p = url.pathname;
    if (!p.startsWith("/api/v1")) return false;

    if (req.method === "GET" && p === "/api/v1/health") {
      sendJson(res, 200, { ok: true, version: API_VERSION, apiKeyConfigured: keyConfigured() });
      return true;
    }
    if (req.method === "GET" && p === "/api/v1/openapi.json") {
      sendJson(res, 200, OPENAPI);
      return true;
    }

    if (!keyConfigured())
      return sendJson(res, 503, {
        error: "APIキーが未設定です。サーバー側で `node api-key.mjs` を実行するか、環境変数 LINELINK_API_KEY を設定してください",
      }), true;
    if (!checkKey(providedKey(req)))
      return sendJson(res, 401, { error: "invalid or missing API key" }), true;

    const seg = p.split("/").filter(Boolean); // [api, v1, accounts, :id, ...rest]
    try {
      if (req.method === "GET" && p === "/api/v1/accounts") {
        sendJson(res, 200, {
          accounts: getAccounts().map((a) => ({ id: a.id, name: a.name, mid: a.mid, device: a.device || "" })),
        });
        return true;
      }
      if (seg[2] !== "accounts" || !seg[3]) return sendJson(res, 404, { error: "not found" }), true;
      const acc = resolveAccount(decodeURIComponent(seg[3]));
      if (!acc) return sendJson(res, 404, { error: "account not found" }), true;
      const rest = seg.slice(4);
      const entry = await getClient(acc);
      const base = entry.base;

      // ---- account level ----
      if (req.method === "GET" && rest.length === 0) {
        sendJson(res, 200, { id: acc.id, name: acc.name, mid: acc.mid, device: acc.device || "" });
        return true;
      }
      if (req.method === "GET" && rest[0] === "profile" && rest.length === 1) {
        const prof = await base.talk.getProfile();
        sendJson(res, 200, {
          mid: prof.mid || acc.mid,
          name: prof.displayName || acc.name,
          icon: prof.picturePath || "",
          statusMessage: prof.statusMessage || "",
        });
        return true;
      }
      if (req.method === "POST" && rest[0] === "join" && rest.length === 1) {
        const { link } = await readBody(req);
        const m = String(link || "").match(/ti\/g\/([A-Za-z0-9_-]+)/);
        if (!m) return sendJson(res, 400, { error: "招待リンクの形式が違います" }), true;
        const ticketId = m[1];
        const found = await base.talk.findChatByTicket({ request: { ticketId } });
        const chat = found.chat || found;
        if (!chat.chatMid) throw new Error("chat not found for ticket");
        await base.talk.acceptChatInvitationByTicket({
          request: { reqSeq: await nextSeq(entry), chatMid: chat.chatMid, ticketId },
        });
        sendJson(res, 200, { ok: true, chatMid: chat.chatMid, name: chat.chatName || chat.chatMid });
        return true;
      }
      if (req.method === "POST" && rest[0] === "messages" && rest.length === 1) {
        const { to, text } = await readBody(req);
        const t = String(text || "").trim();
        if (!to) return sendJson(res, 400, { error: "to が必要です" }), true;
        if (!t) return sendJson(res, 400, { error: "本文が空です" }), true;
        if (t.length > MAX_TEXT) return sendJson(res, 400, { error: `${MAX_TEXT}文字以内にしてください` }), true;
        await base.talk.sendMessage({ to: String(to), text: t });
        sendJson(res, 200, { ok: true });
        return true;
      }

      // ---- contacts ----
      if (rest[0] === "contacts") {
        if (req.method === "GET" && rest.length === 1) {
          if (url.searchParams.get("userid")) {
            const c = await base.talk.findContactByUserid({
              userid: url.searchParams.get("userid"),
            });
            const contact = c && (c.contact || c);
            sendJson(res, 200, {
              contact: contact
                ? { mid: contact.mid || "", name: contact.displayName || "", icon: contact.picturePath || "" }
                : null,
            });
            return true;
          }
          const ids = await base.talk.getAllContactIds();
          const mids = Array.isArray(ids) ? ids : ids.mids || ids.contactIds || [];
          const contacts = await contactsByMids(base, mids.map(String));
          sendJson(res, 200, { contacts });
          return true;
        }
        if (req.method === "GET" && rest.length === 2) {
          const list = await contactsByMids(base, [decodeURIComponent(rest[1])]);
          if (!list.length) return sendJson(res, 404, { error: "contact not found" }), true;
          sendJson(res, 200, { contact: list[0] });
          return true;
        }
      }
      if (req.method === "GET" && rest[0] === "blocked" && rest.length === 1) {
        const ids = await base.talk.getBlockedContactIds();
        const mids = (Array.isArray(ids) ? ids : ids.mids || ids.blockedContactIds || []).map(String);
        sendJson(res, 200, { blocked: await contactsByMids(base, mids) });
        return true;
      }
      if (req.method === "POST" && (rest[0] === "block" || rest[0] === "unblock") && rest.length === 1) {
        const { target } = await readBody(req);
        if (!target) return sendJson(res, 400, { error: "target が必要です" }), true;
        const seq = await nextSeq(entry);
        if (rest[0] === "block") await base.talk.blockContact({ reqSeq: seq, id: String(target) });
        else await base.talk.unblockContact({ reqSeq: seq, id: String(target) });
        sendJson(res, 200, { ok: true });
        return true;
      }
      if (req.method === "GET" && rest[0] === "friend-requests" && rest.length === 1) {
        const r = await base.talk.getFriendRequests();
        sendJson(res, 200, { friendRequests: r || [] });
        return true;
      }

      // ---- chats ----
      if (rest[0] === "chats") {
        if (req.method === "GET" && rest.length === 1) {
          const invited = url.searchParams.get("invited") === "1";
          const midsRes = await base.talk.getAllChatMids({
            request: { withMemberChats: !invited, withInvitedChats: invited },
          });
          const mids = (invited ? midsRes.invitedChatMids : midsRes.memberChatMids) || [];
          const chats = [];
          for (let i = 0; i < mids.length; i += 50) {
            const r = await base.talk.getChats({ chatMids: mids.slice(i, i + 50) });
            for (const c of r.chats || [])
              chats.push({
                mid: c.chatMid,
                name: c.chatName || "(名前なし)",
                icon: c.picturePath || "",
                type: c.type,
                members: memberList(c.extra && c.extra.groupExtra).length,
              });
          }
          sendJson(res, 200, { chats });
          return true;
        }
        const chatId = decodeURIComponent(rest[1] || "");
        if (!chatId) return sendJson(res, 404, { error: "chat not found" }), true;

        if (req.method === "GET" && rest.length === 2) {
          const r = await base.talk.getChats({ chatMids: [chatId] });
          const c = (r.chats || [])[0];
          if (!c) return sendJson(res, 404, { error: "chat not found" }), true;
          sendJson(res, 200, {
            chat: {
              mid: c.chatMid,
              name: c.chatName || "(名前なし)",
              icon: c.picturePath || "",
              type: c.type,
              memberMids: memberList(c.extra && c.extra.groupExtra),
            },
          });
          return true;
        }
        if (req.method === "GET" && rest[2] === "members" && rest.length === 3) {
          const r = await base.talk.getChats({ chatMids: [chatId] });
          const c = (r.chats || [])[0];
          if (!c) return sendJson(res, 404, { error: "chat not found" }), true;
          const mids = memberList(c.extra && c.extra.groupExtra);
          sendJson(res, 200, { selfMid: acc.mid, members: await contactsByMids(base, mids) });
          return true;
        }
        if (req.method === "GET" && rest[2] === "messages" && rest.length === 3) {
          const count = Math.min(Math.max(Number(url.searchParams.get("count") || 30) || 30, 1), 100);
          const raw = await base.talk.getRecentMessagesV2({ messageBoxId: chatId, messagesCount: count });
          const messages = [];
          for (const m of raw || []) {
            let msg = m;
            try {
              if (base.e2ee && typeof base.e2ee.decryptE2EEMessage === "function")
                msg = (await base.e2ee.decryptE2EEMessage(m)) || m;
            } catch {}
            messages.push({
              id: String(msg.id ?? ""),
              from: msg.from || null,
              to: msg.to || null,
              createdTime: msg.createdTime != null ? String(msg.createdTime) : null,
              contentType: msg.contentType ?? null,
              text: msg.text ?? null,
            });
          }
          sendJson(res, 200, { messages });
          return true;
        }
        if (req.method === "POST" && rest[2] === "messages" && rest.length === 3) {
          const { text } = await readBody(req);
          const t = String(text || "").trim();
          if (!t) return sendJson(res, 400, { error: "本文が空です" }), true;
          if (t.length > MAX_TEXT) return sendJson(res, 400, { error: `${MAX_TEXT}文字以内にしてください` }), true;
          await base.talk.sendMessage({ to: chatId, text: t });
          sendJson(res, 200, { ok: true });
          return true;
        }
        if (req.method === "POST" && rest[2] === "kick" && rest.length === 3) {
          const { target } = await readBody(req);
          if (!target) return sendJson(res, 400, { error: "target が必要です" }), true;
          if (target === acc.mid) return sendJson(res, 400, { error: "自分はキックできません" }), true;
          await base.talk.deleteOtherFromChat({
            request: { reqSeq: await nextSeq(entry), chatMid: chatId, targetUserMids: [String(target)] },
          });
          sendJson(res, 200, { ok: true });
          return true;
        }
        if (req.method === "POST" && rest[2] === "kick-selected" && rest.length === 3) {
          const { targets } = await readBody(req);
          const list = (Array.isArray(targets) ? targets : []).filter((t) => t && t !== acc.mid).map(String);
          if (!list.length) return sendJson(res, 400, { error: "対象が選択されていません" }), true;
          if (list.length > MAX_BULK)
            return sendJson(res, 400, { error: `一度に選べるのは${MAX_BULK}人までです` }), true;
          let ok = 0;
          const failed = [];
          for (const target of list) {
            try {
              await base.talk.deleteOtherFromChat({
                request: { reqSeq: await nextSeq(entry), chatMid: chatId, targetUserMids: [target] },
              });
              ok += 1;
            } catch (e) {
              failed.push({ target, error: errMsg(e) });
            }
            await new Promise((r) => setTimeout(r, 300));
          }
          sendJson(res, 200, { ok, failed });
          return true;
        }
        if (req.method === "POST" && rest[2] === "invite" && rest.length === 3) {
          const { target } = await readBody(req);
          if (!target) return sendJson(res, 400, { error: "target が必要です" }), true;
          await base.talk.inviteIntoChat({
            reqSeq: await nextSeq(entry),
            chatMid: chatId,
            targetUserMids: [String(target)],
          });
          sendJson(res, 200, { ok: true });
          return true;
        }
        if (req.method === "POST" && rest[2] === "invite" && rest[3] === "cancel" && rest.length === 4) {
          const { target } = await readBody(req);
          if (!target) return sendJson(res, 400, { error: "target が必要です" }), true;
          await base.talk.cancelChatInvitation({
            request: { reqSeq: await nextSeq(entry), chatMid: chatId, targetUserMids: [String(target)] },
          });
          sendJson(res, 200, { ok: true });
          return true;
        }
        if (req.method === "POST" && rest[2] === "accept" && rest.length === 3) {
          await base.talk.acceptChatInvitation({
            request: { reqSeq: await nextSeq(entry), chatMid: chatId },
          });
          sendJson(res, 200, { ok: true });
          return true;
        }
        if (req.method === "POST" && rest[2] === "reject" && rest.length === 3) {
          await base.talk.rejectChatInvitation({
            request: { reqSeq: await nextSeq(entry), chatMid: chatId },
          });
          sendJson(res, 200, { ok: true });
          return true;
        }
        if (req.method === "POST" && rest[2] === "leave" && rest.length === 3) {
          try {
            await base.talk.deleteSelfFromChat({
              request: { reqSeq: await nextSeq(entry), chatMid: chatId },
            });
          } catch {
            await base.talk.leaveRoom({ reqSeq: await nextSeq(entry), roomId: chatId });
          }
          sendJson(res, 200, { ok: true });
          return true;
        }
      }
      return sendJson(res, 404, { error: "not found" }), true;
    } catch (e) {
      return sendJson(res, 502, { error: errMsg(e) }), true;
    }
  }
  return handle;
}

const OPENAPI = {
  openapi: "3.0.3",
  info: {
    title: "LineLink API",
    version: API_VERSION,
    description:
      "自分のLINEアカウント (PC版LINEとしてログイン) を操作するためのREST API。認証は X-API-Key ヘッダ、または Authorization: Bearer。",
  },
  security: [{ apiKey: [] }],
  components: {
    securitySchemes: {
      apiKey: { type: "apiKey", in: "header", name: "X-API-Key" },
    },
  },
  paths: {
    "/api/v1/health": { get: { summary: "死活確認 (認証不要)" } },
    "/api/v1/accounts": { get: { summary: "登録アカウント一覧" } },
    "/api/v1/accounts/{account}": { get: { summary: "アカウント情報" } },
    "/api/v1/accounts/{account}/profile": { get: { summary: "自分のプロフィール" } },
    "/api/v1/accounts/{account}/join": { post: { summary: "招待リンクでグループに参加 {link}" } },
    "/api/v1/accounts/{account}/messages": { post: { summary: "任意の宛先へ単発送信 {to, text}" } },
    "/api/v1/accounts/{account}/contacts": { get: { summary: "友だち一覧 (?userid= でLINE ID検索)" } },
    "/api/v1/accounts/{account}/contacts/{mid}": { get: { summary: "連絡先の詳細" } },
    "/api/v1/accounts/{account}/blocked": { get: { summary: "ブロック中一覧" } },
    "/api/v1/accounts/{account}/block": { post: { summary: "ブロック {target}" } },
    "/api/v1/accounts/{account}/unblock": { post: { summary: "ブロック解除 {target}" } },
    "/api/v1/accounts/{account}/friend-requests": { get: { summary: "友だちリクエスト一覧" } },
    "/api/v1/accounts/{account}/chats": { get: { summary: "参加中チャット一覧 (?invited=1 で招待中)" } },
    "/api/v1/accounts/{account}/chats/{chat}": { get: { summary: "チャット詳細 (メンバーmid一覧付き)" } },
    "/api/v1/accounts/{account}/chats/{chat}/members": { get: { summary: "メンバー一覧 (名前・アイコン付き)" } },
    "/api/v1/accounts/{account}/chats/{chat}/messages": {
      get: { summary: "最近のメッセージ取得 (?count=30, 最大100)" },
      post: { summary: "このチャットへ単発送信 {text}" },
    },
    "/api/v1/accounts/{account}/chats/{chat}/kick": { post: { summary: "1人をキック {target}" } },
    "/api/v1/accounts/{account}/chats/{chat}/kick-selected": {
      post: { summary: "選択したメンバーをキック (最大50) {targets:[mid,...]}" },
    },
    "/api/v1/accounts/{account}/chats/{chat}/invite": { post: { summary: "メンバーを招待 {target}" } },
    "/api/v1/accounts/{account}/chats/{chat}/invite/cancel": { post: { summary: "招待を取り消し {target}" } },
    "/api/v1/accounts/{account}/chats/{chat}/accept": { post: { summary: "このチャットへの招待を受ける" } },
    "/api/v1/accounts/{account}/chats/{chat}/reject": { post: { summary: "このチャットへの招待を断る" } },
    "/api/v1/accounts/{account}/chats/{chat}/leave": { post: { summary: "このチャットから退出" } },
  },
};
