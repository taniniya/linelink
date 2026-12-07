# LineLink REST API (v1)

Web画面とは別に、curl やプログラムから操作するための REST API です。
Web版と同じアカウント・同じ範囲の操作ができます（単発送信のみ。連投や全員一括キックはありません）。

## 認証

APIキーが必要です。まずサーバー側でキーを発行します（表示は1回だけ、保存はハッシュのみ）:

```bash
node api-key.mjs            # 発行
node api-key.mjs revoke     # 破棄してAPIを無効化
```

環境変数 `LINELINK_API_KEY` に直接キーを設定しても使えます（ファイルより優先）。

リクエストではどちらかのヘッダで送ります:

```
X-API-Key: llk_xxxxxxxxxxxx
Authorization: Bearer llk_xxxxxxxxxxxx
```

## 基本

- ベースURL: `http://<host>:3005/api/v1`
- `{account}` はパネルに登録したアカウントの **id** でも **LINEのmid** でもOK
- レスポンスは全部 JSON。エラーは `{ "error": "..." }` + HTTPステータス
- 仕様書 (OpenAPI JSON) は認証不要で `GET /api/v1/openapi.json` から取得できます

```bash
KEY=llk_xxxxxxxxxxxx
BASE=http://localhost:3005/api/v1

curl -s $BASE/health
curl -s -H "X-API-Key: $KEY" $BASE/accounts
```

## エンドポイント一覧

| メソッド | パス | 内容 |
| --- | --- | --- |
| GET | `/health` | 死活確認（認証不要） |
| GET | `/openapi.json` | OpenAPI仕様（認証不要） |
| GET | `/accounts` | 登録アカウント一覧 |
| GET | `/accounts/{account}` | アカウント情報 |
| GET | `/accounts/{account}/profile` | 自分のプロフィール |
| POST | `/accounts/{account}/join` | 招待リンクで参加 `{link}` |
| POST | `/accounts/{account}/messages` | 任意の宛先へ単発送信 `{to, text}`（150文字まで） |
| GET | `/accounts/{account}/contacts` | 友だち一覧（`?userid=` でLINE ID検索） |
| GET | `/accounts/{account}/contacts/{mid}` | 連絡先の詳細 |
| GET | `/accounts/{account}/blocked` | ブロック中一覧 |
| POST | `/accounts/{account}/block` | ブロック `{target}` |
| POST | `/accounts/{account}/unblock` | ブロック解除 `{target}` |
| GET | `/accounts/{account}/friend-requests` | 友だちリクエスト一覧 |
| GET | `/accounts/{account}/chats` | 参加中チャット一覧（`?invited=1` で招待中） |
| GET | `/accounts/{account}/chats/{chat}` | チャット詳細（メンバーmid一覧付き） |
| GET | `/accounts/{account}/chats/{chat}/members` | メンバー一覧（名前・アイコン付き） |
| GET | `/accounts/{account}/chats/{chat}/messages` | 最近のメッセージ（`?count=30`、最大100） |
| POST | `/accounts/{account}/chats/{chat}/messages` | このチャットへ単発送信 `{text}` |
| POST | `/accounts/{account}/chats/{chat}/kick` | 1人をキック `{target}` |
| POST | `/accounts/{account}/chats/{chat}/kick-selected` | 選択キック（最大50人） `{targets: [mid, ...]}` |
| POST | `/accounts/{account}/chats/{chat}/invite` | メンバーを招待 `{target}` |
| POST | `/accounts/{account}/chats/{chat}/invite/cancel` | 招待を取り消し `{target}` |
| POST | `/accounts/{account}/chats/{chat}/accept` | このチャットへの招待を受ける |
| POST | `/accounts/{account}/chats/{chat}/reject` | このチャットへの招待を断る |
| POST | `/accounts/{account}/chats/{chat}/leave` | このチャットから退出 |

## 例

```bash
# グループ一覧
curl -s -H "X-API-Key: $KEY" $BASE/accounts/$ACC/chats

# メンバー一覧
curl -s -H "X-API-Key: $KEY" $BASE/accounts/$ACC/chats/$CHAT/members

# メッセージ送信 (1回のみ)
curl -s -X POST -H "X-API-Key: $KEY" -H 'Content-Type: application/json' \
  -d '{"text":"こんにちは"}' $BASE/accounts/$ACC/chats/$CHAT/messages

# 1人をキック
curl -s -X POST -H "X-API-Key: $KEY" -H 'Content-Type: application/json' \
  -d '{"target":"u1234..."}' $BASE/accounts/$ACC/chats/$CHAT/kick

# 最近のメッセージを50件
curl -s -H "X-API-Key: $KEY" "$BASE/accounts/$ACC/chats/$CHAT/messages?count=50"
```

## 注意

- E2EE（Letter Sealing）のチャットでは、メッセージ取得で本文が復号できない場合があります（その場合は `text: null` になります）。
- APIキーはトークンと同じくらい強い権限を持ちます。漏らさないようにしてください。漏れたと思ったら `node api-key.mjs revoke` して再発行してください。
- Web版と同じく、LAN / VPN の中だけで使ってください。
