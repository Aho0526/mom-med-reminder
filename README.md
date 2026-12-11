# 服薬リマインダーシステム mom-med-reminder

LINE Messaging API と Cloudflare Workers および Cloudflare D1 を使用した、朝・夜の服薬リマインドおよび記録システムです。外部フレームワークに依存せず、Cloudflare Workers 標準の Web API と TypeScript のみで構成しています。

## 通知スケジュール仕様

すべての時間帯で 30 分おきに通知を送信し、各時間帯の最終枠では最終確認用のメッセージを送ります。

- 朝枠 JST `07:30` - `09:00` : `07:30`, `08:00`, `08:30`, `09:00`
- 夜枠 通常時 JST `20:00` - `22:30` : `20:00`, `20:30`, `21:00`, `21:30`, `22:00`, `22:30`
- 夜枠 飲み会時 JST `23:00` - `01:00` : `23:00`, `23:30`, `00:00`, `00:30`, `01:00`

日付は深夜 25 時までを同一日として扱うため、JST `04:00` で切り替わります。朝と夜の受付判定は JST `16:00` で切り替わります。

## リッチメニューのアクション仕様

リッチメニューは以下の 3 ボタンでテキストを送信する構成を想定しています。

1. `飲んだ` : 現在の時間帯に応じて朝または夜の服薬を記録し、当日のそれ以降の通知を停止します。
2. `今日は飲み会` : 当日の夜枠を飲み会モードに切り替え、通知時間帯を `23:00` - `01:00` に変更します。
3. `取り消し` : 直前に行った服薬記録または飲み会設定を取り消します。誤操作防止のため、連続タップは 3 秒間ガードされ、16 時以降は朝の記録を取り消し対象から保護します。

## セットアップ手順

### 1. 依存関係とデータベース初期化

```bash
npm install
npm run typecheck
npm test
npm run db:init:local
npm run db:init:remote
```

### 2. シークレット登録

```bash
npx wrangler secret put LINE_CHANNEL_ACCESS_TOKEN
npx wrangler secret put LINE_CHANNEL_SECRET
```

### 3. LINE Developers / 公式アカウント設定

1. LINE Developers コンソールの Webhook URL にデプロイ済み Workers URL を設定し、Webhook の利用を有効にします。
2. LINE Official Account Manager の応答設定で「あいさつメッセージ」と「応答メッセージ」をオフ、「Webhook」をオンにします。
3. リッチメニューにテキストアクションとして `飲んだ`、`今日は飲み会`、`取り消し` の 3 ボタンを設定します。

### 4. 対象ユーザー ID の登録

```bash
npx wrangler tail
```

上記を実行した状態で対象ユーザーに公式アカウントを友だち追加してもらい、ログに出力された `userId` を確認して以下で登録します。

```bash
npx wrangler secret put TARGET_USER_ID
```
