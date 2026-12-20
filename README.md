# cashflow-app

銀行口座ごとに「何日時点でいくら残るか」を把握するための、本人専用キャッシュフローWebアプリです。
36か月先まで口座別・日別で残高見込みを計算し、月別表示は日別予定の集計として出します。
定期予定は36か月分を実体化し、個別回だけ金額を上書きできます。
カード利用は全件明細を記録し、利用予定金額から消し込んで「使える残り額」と翌月支払い見込みを表示します。

- フロントエンド: Vite + React + TypeScript（SPA / PWA、スマホ・PCレスポンシブ）
- API: Hono（Cloudflare Workers）
- DB: Cloudflare D1（SQLite）
- 認証: Cloudflare Access（本人だけ許可）＋ API側で許可メールアドレスを検証
- 定期実行: Cron（定期予定の補充と、最低残高を下回る見込みの通知判定）
- バックアップ: R2へのJSONエクスポートを想定（雛形のみ）

> このリポジトリはPublic前提です。実データ・口座情報・秘密情報は絶対にコミットしないでください。
> デモデータはすべて架空のものです。

## ローカル開発

```bash
mise install   # mise.toml の bun を導入（mise利用時）
bun install
bun run test          # Vitest（残高計算・営業日・定期生成・カード消込）
bun run typecheck
bun run build
bun run dev       # Vite dev server（/api は localhost:8787 へプロキシ）
```

APIをローカルで動かす場合（Cloudflareアカウントは不要です。ローカルD1を使います）:

```bash
bun run db:migrate:local   # 初回のみ: ローカルD1にテーブルを作成
# 任意: 架空のデモデータを入れる
bunx wrangler d1 execute cashflow-db --local --file=db/seed-demo.sql
bun run dev:worker         # フロントをビルドしてAPI起動（localhost:8787、ローカル用に認証バイパス）
bun run dev                # 別ターミナルでフロント（/api を 8787 へプロキシ）
```

`bun run dev:worker` は `--var ENVIRONMENT:development` 付きで起動するため、ローカルでは
Cloudflare Accessヘッダの検証をバイパスします（`wrangler.toml` の `ENVIRONMENT = "production"` は
デプロイ用なので変更しないでください）。

画面がデモモードのままの場合は、次を確認してください。

- `curl http://localhost:8787/api/health` が `{"ok":true}` を返すか
- `curl http://localhost:8787/api/accounts` が401なら認証バイパスが効いていません
  （`bun run dev:worker` で起動しているか確認）
- 500ならローカルD1のマイグレーション未適用の可能性があります（`bun run db:migrate:local`）

APIに接続できない場合、画面は仮データのデモモードで表示され、その旨が画面上部に出ます。

ローカル開発では `ENVIRONMENT` が `production` 以外のとき、Accessヘッダの検証をバイパスします。
**デプロイ環境では必ず `ENVIRONMENT = "production"` にしてください。**
本番でバイパスが有効になると、URLを知る誰でもAPIにアクセスできてしまいます。

## Cloudflareへのデプロイ

1. 独自ドメインをCloudflareに追加する
2. D1データベースを作成し、`wrangler.toml` の `database_id` を置き換える
   ```bash
   bunx wrangler d1 create cashflow-db
   bun run db:migrate:remote
   ```
3. `wrangler.toml` の `ALLOWED_EMAIL` を本人のメールアドレスに変更する
4. カスタムドメインの `[[routes]]` を有効化する（`wrangler.toml` 内のコメント参照）
5. デプロイする
   ```bash
   bun run deploy   # bun run build && wrangler deploy
   ```
6. Cloudflare Zero Trust で、アプリのドメインに対して Access アプリケーションを作成し、
   本人のメールアドレスだけを許可するポリシーを付ける
7. スマホでホーム画面に追加し、Accessのセッションが切れたときに再ログインへ戻れることを確認する

Cron（毎日22:00 UTC）は `wrangler.toml` の `[triggers]` で設定済みです。
定期予定を36か月先まで補充し、最低残高を下回る見込みが新たに発生・悪化したときだけ通知レコードを作ります。
Web Pushの送信は未実装です（`push_subscriptions` テーブルと通知一覧画面は用意済み）。

R2バックアップは雛形のみです。有効化する場合は `wrangler.toml` の `[[r2_buckets]]` の
コメントを外し、バケットを**非公開**のままにしてください。エクスポートには残高情報が含まれます。

## 初期データの投入方法

初期データ（口座の開始残高、定期項目、カード設定など）は、完成したアプリをブラウザで開き、
画面から入力する運用を想定しています。

- 口座・分類: API（`POST /api/accounts`, `POST /api/categories`）または今後の管理画面から登録
- 定期項目: 「定期ルール」画面から登録すると36か月分の予定が生成されます
- 単発の入出金・振替: 「入出金入力」「振替入力」画面から登録
- カード利用明細: 「カード消込」画面の一括入力に「日付・店名・金額」を貼り付けると、
  件数・合計・重複候補をプレビューしてから取り込めます。
  マネーフォワード等の画面を開いた状態で、MuseのChrome拡張機能にこの一括入力画面へ
  入力してもらう運用を想定しています。カード支払い自体の取引は利用明細として取り込まないでください。

Excelからの移行（未来分と開始時点残高のみ）は別途、要確認リスト付きの取り込みとして実装予定です。

## 金額改定（未来分の一括上書き）

給与の評価改定や住宅ローンの金利変更などで、すでに36か月分生成済みの予定を
途中から新しい金額に変えたい場合は、「定期ルール」画面の
「金額改定（未来分を一括上書き）」を使います。

1. 対象ルール、適用開始日、新しい金額を入力する
2. 「プレビュー」で、金額が変わる件数・保護されて変わらない件数（内訳付き）と
   先頭数件の旧金額→新金額を確認する
3. 「この内容で適用する」で、適用開始日以降の名目日の予定が一括上書きされる

過去分・実績・確定・個別上書きした回は変更されません。適用開始日より前の未来分も
そのまま残ります。改定内容は金額履歴（`recurrence_rule_amounts`）に記録されるため、
その後の36か月補充でも新しい金額で生成されます。適用開始日より後に別の改定が
記録されている場合は、後の改定が優先されます。

APIでは `POST /api/recurrence-rules/:id/amounts/preview`（変更なしのプレビュー）と
`POST /api/recurrence-rules/:id/amounts`（改定の記録＋適用開始日以降の再生成）を使います。

## 設計メモ

- 入出金予定は `transactions` 1表に集約し、振替は出金・入金口座を持つ1行で表します。
  日別残高・月別集計・不足判定はすべて同じ行集合への集計なので、表示同士が食い違いません。
- 残高は保存せず、口座ごとの基準日・基準残高から計算します。
- 休日ずれは項目ごとに「前営業日 / 翌営業日 / ずらさない」を選べます。
  日本の祝日（振替休日・国民の休日・春分/秋分を含む）と12月31日〜1月3日の銀行休業日を判定します。
  祝日ルールは固定日・第○曜日・特定日・有効期間で持てるため、特定年だけ祝日が変わるケースにも対応できます。
- 修繕積立金は別枠の累計だけを表示し、口座残高には含めません。
- 参考情報（税の目安など）は残高計算に入れず、明示的な操作で概算予定へ変換します。変換済みは二重変換できません。
- 計算ロジックは `src/shared/` の純粋関数として切り出し、Vitestでテストしています。

## ディレクトリ

```
src/            React UI
src/shared/     残高計算・営業日判定・定期生成・カード消込の純粋ロジックとテスト
worker/         Hono API（Cloudflare Workers）
migrations/     D1マイグレーションSQL
db/             デモ用シード（架空データのみ）
public/         PWAマニフェスト・Service Worker・アイコン
```

## ライセンス

Apache-2.0
