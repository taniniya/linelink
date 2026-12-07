// api-key.mjs — LineLink REST API のキーを発行/破棄する
// 使い方:
//   node api-key.mjs          → 新しいキーを発行 (キーの表示はこの1回だけ)
//   node api-key.mjs revoke   → キーを破棄して API を無効化
// 保存されるのは salt + ハッシュだけ (api-key.json)。キーそのものは保存されません。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const KEY_PATH = path.join(DIR, "api-key.json");

if (process.argv[2] === "revoke") {
  try {
    fs.unlinkSync(KEY_PATH);
  } catch {}
  console.log("APIキーを破棄しました (REST API は無効になりました)");
  process.exit(0);
}

const key = "llk_" + crypto.randomBytes(24).toString("hex");
const salt = crypto.randomBytes(16);
const hash = crypto.pbkdf2Sync(key, salt, 200000, 32, "sha256");
fs.writeFileSync(KEY_PATH, JSON.stringify({ salt: salt.toString("hex"), hash: hash.toString("hex") }));

console.log("新しいAPIキーを発行しました。この表示は1回だけです:");
console.log("");
console.log("  " + key);
console.log("");
console.log("使い方: curl -H \"X-API-Key: " + key + "\" http://localhost:3005/api/v1/accounts");
console.log("キーファイルはリクエストごとに読まれるので、再起動なしでそのまま使えます。");
