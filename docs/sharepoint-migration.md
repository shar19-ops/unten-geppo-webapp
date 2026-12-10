# 運転月報アプリ SharePoint移行 引き継ぎメモ

作成：2026-12-10（claude.ai のチャットで決めた内容を、VS Code の Claude Code へ引き継ぐためのメモ）

このメモを読んでから改修を始めてください。SharePoint側（サイト・リスト・列・権限）と Entra ID の登録はすべて完了しています。**コード側の改修だけが残っています。**

---

## 1. 目的

- データの保存先を **Firebase Realtime Database（匿名認証）→ SharePoint リスト** に移す
- 認証を **Firebase匿名認証 → Microsoft 365 サインイン（Microsoft Entra ID）** に変える
- これにより「URLを知っていれば社外からも読める」状態（docs/firebase-rules.md 参照）を解消する。退職者は M365 アカウント停止と同時に使えなくなる
- 配信先は将来 GitHub Pages → Cloudflare Pages に移す（今回の改修範囲外。最後に URL を差し替えるだけにしておく）

## 2. 環境

| 項目 | 値 |
| --- | --- |
| SharePoint サイト | `https://yudensha1.sharepoint.com/sites/yec-apps`（サイト名「社内アプリデータ」） |
| Entra ID アプリ名 | YEC社内アプリ |
| アプリケーション（クライアント）ID | `<情シスから受領後に記入>` |
| ディレクトリ（テナント）ID | `<情シスから受領後に記入>` |
| プラットフォーム | シングルページ アプリケーション（SPA）。クライアントシークレットは使わない |
| リダイレクト URI | `http://localhost:5174/`（開発用・登録済み）。Cloudflare の URL は後で追加 |
| API のアクセス許可 | Microsoft Graph **委任**：`User.Read`、`Sites.Selected`（管理者の同意済み） |
| サイトへの権限付与 | 上記サイトに対して YEC社内アプリへ `write` を付与済み（Sites.Selected） |

- クライアント ID とテナント ID は秘密の値ではないので、コードにそのまま書いてよい（リポジトリは public だが問題なし）
- 委任の Sites.Selected なので、アプリができることは「アプリに許可したサイト」かつ「サインインした本人の SharePoint 権限」の範囲に限られる
- ローカル起動は従来どおり `npm start` → `http://localhost:5174`

## 3. リスト構成（3つ）

Firebase の3種類のデータを、それぞれ別のリストに分けた。**列は英字の内部名で作成済み**（表示名は日本語）。Graph API では内部名を使う。

### 3-1. 運転月報（1台×1日＝1行）／Firebase の `/logs/<キー>/days/<日>`

| 内部名 | 表示名 | 種類 | 必須 | 備考 |
| --- | --- | --- | --- | --- |
| Title | タイトル | 1行テキスト | ○ | `${LogKey}_${day}`（例 `abc123_2026_12_8`）。**固有の値を適用**（インデックスあり） |
| LogKey | 月報キー | 1行テキスト | ○ | `monthlyLogKey()` の値（例 `abc123_2026_12`）。**インデックスあり** |
| VehicleRef | 車両参照 | 1行テキスト | ○ | `vehicleRefFor()` の値。社有車は車両ID、私有車は `private:ラベル` |
| Year | 年 | 数値（0桁） | ○ | |
| Month | 月 | 数値（0桁） | ○ | |
| Day | 日 | 数値（0桁） | ○ | 1〜31 |
| MeterReading | 出庫時メーター | 数値（0桁） | | km。旧 `meterReading` |
| Destination | 行先 | 1行テキスト | | 旧 `destination` |
| Driver | 運転者 | 1行テキスト | | 旧 `driver`。当面は手入力のまま |
| AlcoholBefore | アルコール検知（乗車前） | 数値（2桁） | | mg/L。旧 `alcoholCheckBefore` |
| AlcoholAfter | アルコール検知（乗車後） | 数値（2桁） | | mg/L。旧 `alcoholCheckAfter` |
| FuelAdded | 給油量 | 数値（2桁） | | L。旧 `fuelAdded` |
| FuelSlipChecked | 給油伝票照合 | はい/いいえ | | 旧 `fuelSlipChecked` |

- 旧 `updatedAt` / `updatedBy` の列は作っていない。SharePoint 標準の「更新日時（Modified）」「更新者（Editor）」で代替する
- 旧データの `updatedBy`（入力者名）は `Driver` とほぼ同じなので移行不要

### 3-2. 運転月報_月次（1台×1か月＝1行）／Firebase の `/logs/<キー>/meta`

| 内部名 | 表示名 | 種類 | 必須 | 備考 |
| --- | --- | --- | --- | --- |
| Title | タイトル | 1行テキスト | ○ | `LogKey` と同じ値（例 `abc123_2026_12`）。**固有の値を適用** |
| VehicleRef | 車両参照 | 1行テキスト | ○ | |
| VehicleId | 車両ID | 1行テキスト | | 私有車は空 |
| PrivateCarLabel | 私有車ラベル | 1行テキスト | | 社有車は空 |
| Year | 年 | 数値（0桁） | ○ | |
| Month | 月 | 数値（0桁） | ○ | |
| ChecklistMid | 15日点検 | 複数行テキスト（書式なし） | | `JSON.stringify(record.checklistMid)` を保存 |
| ChecklistEnd | 月末点検 | 複数行テキスト（書式なし） | | `JSON.stringify(record.checklistEnd)` を保存 |
| EndMeter | 月末メーター | 数値（0桁） | | km |
| IssuerConfirmedAt | 発行者確認日時 | 日付と時刻 | | 空＝未提出 |
| IssuerStampName | 発行者押印 氏名 | 1行テキスト | | |
| IssuerStampTitle | 発行者押印 役職 | 1行テキスト | | |
| IssuerStampDate | 発行者押印 日付 | 日付のみ | | |
| SafetyManagerConfirmedAt | 安全運転管理者確認日時 | 日付と時刻 | | 空＝未確認 |
| SafetyManagerName | 安全運転管理者名 | 1行テキスト | | |

### 3-3. 車両マスタ（1台＝1行）／Firebase の `/vehicles`

リストの URL は `Lists/List2/`（表示名は「車両マスタ」）。リストは表示名か ID で探すこと。

| 内部名 | 表示名 | 種類 | 必須 | 備考 |
| --- | --- | --- | --- | --- |
| Title | 車両番号 | 1行テキスト | ○ | 旧 `plateNumber`。**タイトル列の表示名を変えたもの** |
| VehicleId | 車両ID | 1行テキスト | ○ | 旧 `id`（`generateId()` の値）。**固有の値を適用** |
| VehicleType | 区分 | 選択肢 | ○ | 「社有車」「私有車」。アプリ内の `'company'` / `'private'` と相互変換する |
| Nickname | 愛称 | 1行テキスト | | |
| OfficeName | 事業所 | 選択肢 | | `OFFICE_NAMES` の7事業所 |
| VehicleManager | 車両管理者 | 1行テキスト | | 旧 `vehicleManager`（`vehicleManagerOf()` 参照） |
| ManagerEmail | 車両管理者メール | 1行テキスト | | |
| PermitExpiryDate | 使用許可期限 | 日付のみ | | 私有車のみ |
| Active | 使用中 | はい/いいえ | | 既定値「はい」 |
| QrToken | QRトークン | 1行テキスト | | |

## 4. 権限の方針（設定済み）

| リスト | 一般社員（社内アプリ_利用者） | 閲覧担当 | 管理者 |
| --- | --- | --- | --- |
| 運転月報 | 投稿・**全件読み書き可** | 編集 | フル |
| 運転月報_月次 | 投稿・**全件読み書き可** | 編集 | フル |
| 車両マスタ | **閲覧のみ** | 閲覧 | フル |

- 運転月報は「アイテムごとの権限」を**すべてのアイテム**にしてある。理由：1台を複数人で使う車両があり、前日のメーター値の参照・同日の上書き・車両管理者の月次確認に、他人の行を読む必要があるため
- 車両マスタは一般社員が編集できない。**今の `ADMIN_PASSWORD`（app.js）による車両リスト編集の制限は、SharePoint の権限に置き換える**。一般社員が編集操作をしたら 403 が返るので、「管理者のみ編集できます」と表示して終わればよい

## 5. 改修方針

既存の設計方針（README）どおり、**データアクセスは storage.js に閉じている**ので、storage.js の Firebase 部分を Graph API 版に差し替えるのが基本。画面側（vehicles.js / trip-entry.js / report.js）はできるだけ触らない。

### 5-1. 認証（MSAL.js）

- `@azure/msal-browser` を使う。**ビルド不要の方針**なので、npm 依存にせず `public/vendor/msal/` に配布版ファイルを物理配置する（ExcelJS・SheetJS と同じ扱い）
- iPhone / iPad の Safari で使うため、**ポップアップではなくリダイレクト方式**（`loginRedirect` / `acquireTokenRedirect`）を基本にする。キャッシュは `localStorage`
- スコープ：`User.Read`、`https://graph.microsoft.com/Sites.Selected`
- `authority`：`https://login.microsoftonline.com/<テナントID>`（シングルテナント）
- 削除するもの：`signInAnonymously` / `refreshAuthToken` / `ensureAuthToken` / `firebaseFetch` / `FIREBASE_API_KEY` / `FIREBASE_DB_URL`
- 新設：`graphFetch(path, options)`（トークンを付けて Graph を呼ぶ共通関数。以降の SharePoint 呼び出しは必ずこれ経由）

### 5-2. Graph API の使い方

- サイト ID：`GET /sites/yudensha1.sharepoint.com:/sites/yec-apps`（起動時に1回取得してキャッシュ）
- リスト ID：`GET /sites/{siteId}/lists?$select=id,displayName` から表示名で引いてキャッシュ
- 読む：`GET /sites/{siteId}/lists/{listId}/items?$expand=fields&$filter=fields/LogKey eq '...'`
  - `LogKey`・`Title` はインデックスあり。インデックスの無い列で絞り込むときは `Prefer: HonorNonIndexedQueriesWarningMayFailRandomly` ヘッダーが必要（件数が少ないうちは動くが、5,000件超で失敗し得る）
  - 結果はページングされる（`@odata.nextLink`）。1か月分でも念のため最後まで読むこと
- 新規：`POST /sites/{siteId}/lists/{listId}/items`、本文 `{ "fields": { ... } }`
- 更新：`PATCH /sites/{siteId}/lists/{listId}/items/{itemId}/fields`
- 「1日1車両＝1行」の上書きは **Title で検索 → あれば PATCH、なければ POST**。同時に2人が新規作成すると Title の固有制約で片方が 409 になるので、409 のときは検索し直して PATCH する
- 日付：Graph は UTC の ISO 文字列で返す。**「日付のみ」の列（IssuerStampDate・PermitExpiryDate）は日本時間で1日ずれないよう注意**（サイトの地域設定のタイムゾーンが「大阪、札幌、東京」になっているかも確認すること）。アプリ内部の `YYYY-MM-DD` 文字列との変換関数を1か所にまとめる

### 5-3. 関数ごとの置き換え

| 今の関数（storage.js） | SharePoint 版でやること |
| --- | --- |
| `syncVehiclesFromCloud` | 車両マスタ全件を読み、今と同じ形の配列に変換して `saveVehicles` |
| `pushVehicleToCloud` | VehicleId で検索して PATCH / POST |
| `deleteVehicleFromCloud` | VehicleId で検索して DELETE |
| `pushVehiclesToCloud`（Excel取込） | 1台ずつ upsert（Graph の `$batch` で20件ずつまとめてよい） |
| `pushLogDayToCloud` | 運転月報に Title=`${key}_${day}` で upsert |
| `pushLogMetaToCloud` | 運転月報_月次に Title=`${key}` で upsert。チェックリストは JSON 文字列 |
| `syncMonthlyLogFromCloud` | 運転月報を `LogKey eq key` で読み、月次を `Title eq key` で読む。マージの比較には各行の `lastModifiedDateTime` を使う（旧 `updatedAt` の代わり） |
| `fetchSubmissionStatusForMonth` | 運転月報_月次を `Year`・`Month` で絞って読む（件数が増えたら Year・Month にもインデックスを追加） |
| 未送信キュー（`queuePendingLogSync` など） | **そのまま残す**。オフラインや送信失敗時のリトライの仕組みは変えない |

### 5-4. 進める順番（1段階ずつ動作確認する）

1. MSAL でサインインだけ動かす（未サインインならサインイン画面へ、サインイン後に名前を表示）
2. 車両マスタの読み書き（一般社員で編集が 403 になることも確認）
3. 運転月報・運転月報_月次の読み書きとマージ
4. 管理者向けの提出状況一覧
5. Firebase の旧データ移行 → **記録のある月すべて（2026年7月〜）を移行する**（2026-12-10 決定）。手順は下の 5-5
6. Cloudflare に配信し、その URL をリダイレクト URI に追加してもらう → GitHub Pages を停止

### 5-5. 旧データ移行（切り替え当日の手順）

移行ツールは `scripts/migrate-to-sharepoint.html`。`npm start` したうえで `http://localhost:5174/migrate.html` で開く（`server.js` だけが配る。公開先には載らない）。列への変換はアプリ本体と同じ関数（`public/storage.js`）を使う。サインインはアプリ（`http://localhost:5174/`）で済ませてから開く。

既定では **SharePoint にまだ無い行だけを追加** し、既にある行は上書きしない（切り替え後にアプリで入力された新しい内容を守るため）。何度実行しても、入っていない行だけが追加される。

1. **前日まで**：元データを書き出し、ツールで「確認する」だけ押して件数を見る（SharePoint には書き込まない）
2. **当日**：PR #73〜（積み上げ）を順にマージ → GitHub Pages に反映されたらアプリは SharePoint に切り替わり、Firebase には書かれなくなる
3. **直後に** 元データを書き出し直す（書き出し先はリポジトリの外。中身は個人情報）
   ```
   node scripts/backup-firebase.mjs <リポジトリの外のフォルダ>
   ```
   読み取りだけで、Firebase には書き込まない
4. ツールで `vehicles.json` と `logs.json` を選び、「確認する」→「SharePoint に取り込む」
5. もう一度「確認する」を押し、すべて「同じ内容」（または「既にあるので残す」）になることを確かめる
6. 書き出したフォルダは、確認が済んだら削除する

補足：
- 何も入っていない日（メーター・行先・運転者・アルコール・給油・照合印のどれも無い日）は行を作らない
- 点検表が未記入の月は、点検表の列を空にする（アプリで開くと6項目の空欄になる）
- 移行した行の「更新者」はツールを動かした人になる。アプリの「〇〇さんが入力」は運転者名を優先して出すので影響しない
- 2026-12-10 時点の件数：車両9台・月報29件（2026年7〜12月）・記録のある日341日・月次21件

### 5-6. 切り替え時に止めるもの（GitHub Actions）

- **提出リマインダー**（`.github/workflows/submission-reminder.yml`、毎月3日 8:00）：Firebase を読んで未提出の車両を探しているため、切り替え後は古いデータで誤った案内を出す。**切り替えと同時に `schedule:` を止める**。SharePoint 版に作り直すには、無人で読める権限（アプリケーション許可の Sites.Selected と証明書など）を情シスに追加してもらう必要がある
- **Firebase の日次バックアップ**（`firebase-backup.yml`）：移行が済み、Firebase を廃止するときに止める

## 6. 今回は対象外（触らない）

- Teams 通知（`TEAMS_WEBHOOK_URL`、現在一時停止中）
- Excel 出力・印刷のレイアウト
- 運転者名を M365 アカウントから自動入力する案（当面は手入力。誰が入力したかは SharePoint の「更新者」に残る）
- Y-Plan（施工計画書）ライブラリ。同じサイトにあるが別アプリ

## 7. 動作確認のチェックリスト

- [ ] 未サインインで開くとサインイン画面に移り、戻ってくると使える（PC の Edge と iPad の Safari の両方）
- [ ] 一般社員アカウントで：運転記録を登録できる／他の人が入れた前日のメーター値が見える／車両マスタは見えるが編集できない
- [ ] 2台の端末で同じ車両・同じ月に別々の日を入力しても、お互いの入力が消えない
- [ ] 同じ日を2人が入力したら、後から保存した方で上書きされる（従来どおり）
- [ ] 電波が無い状態で保存 → 電波が戻ったら送信される（未送信キュー）
- [ ] 発行者確認・押印・安全運転管理者確認が月次リストに入り、他端末で反映される
- [ ] 「日付のみ」の列（押印日付・使用許可期限）が1日ずれていない
- [ ] SharePoint のリストを直接開いて、入力した内容が正しい列に入っている
