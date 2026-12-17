# PubKit

[English](README.md)

公式 API を通じて X、Bluesky、Threads、Instagram の投稿・キュレーション・アーカイブを行う CLI・ライブラリーです。送信前のオフライン検証とローカルへのアーカイブ同期にも対応します。

PubKit は、予測可能な JSON 出力、API クォータ消費前の厳密なオフライン事前検証、複数投稿スレッドにおける部分失敗レシート、プライバシーに配慮した自動メディア最適化、投稿ごとのメディア重複排除を備えた Git で扱いやすい Canonical JSON ローカルアーカイブを必要とする自動化パイプライン、スクリプト、エージェント向けに設計されています。

> **公式 API のみを使用：** PubKit は 4 つのプラットフォームすべてでドキュメント化された公式 HTTP API と直接通信します。Web スクレイピングやブラウザ自動化、プラットフォームごとの肥大化した SDK 依存ツリーは一切ありません。配布形式は、単体で動作するポータブル CLI アーカイブ（macOS Apple Silicon および Windows x64）と Node.js / TypeScript ソースリポジトリの両方に対応しています。

## PubKit を選ぶ理由

各プラットフォームの SDK（Threads と Instagram に至っては公式の Node 向け投稿 SDK 自体がありません）は生のエンドポイントをラップするだけで、運用上の安全対策はスクリプトやエージェント側で毎回作り直す必要があります。PubKit は投稿・キュレーション・アーカイブのレイヤーに特化し、プラットフォーム横断で一貫した保証を提供します。

- **最小限で直接的な公式 API 対応：** X、Bluesky、Threads、Instagram に共通の薄い HTTP トランスポートを備え、構造化エラーコード、機密情報のマスキング、タイムアウト・中断（abort）の伝播、レート制限ヘッダーの解析を統一的に扱います。
- **オフライン事前検証：** API を呼び出す前に、`post --dry-run` または `thread --dry-run` で重み付き文字数制限、X の従量課金（Pay-Per-Use）URL 割増料金、Bluesky の書記素・バイト数・ファセット規則、Meta のアスペクト比やハッシュタグ制約を検出します。
- **標準搭載の送信メディア最適化・メタデータ除去：** 同梱の `sharp` と pure-GPLv3 FFmpeg `9.1`（OS 側の FFmpeg インストール不要）を使い、ディスク上の元ファイルを変更せずにアップロード前の画像・動画を自動で最適化・メタデータ除去します。
- **事前検証済みスレッドと部分失敗レシート：** 複数投稿スレッドでは 1 件目の投稿前に全項目の本文・ファセット・制約を検証し、途中で失敗した場合は完了分を含む構造化レシートを返します。ローテーションする OAuth / JWT トークンは原子的な `0600` の `--session-file` に保存します。
- **Git で扱いやすい冪等なローカル同期：** `sync` と `refresh-metrics` はキーを再帰的にソートした Canonical JSON を書き出し、バイト単位で同一なら書き込みをスキップし、`media_key`・`cid`・`media_id` による HTTP リクエストゼロのメディア重複排除を行います。

## クイックスタート

### 方法 A：単体ポータブルバイナリー（Node.js 不要）

[GitHub Releases](https://github.com/nao7sep/pubkit/releases/latest) からお使いのプラットフォーム向けポータブルアーカイブをダウンロードします。

- **macOS（Apple Silicon、`arm64`）：** `pubkit-<version>-mac.zip`
- **Windows（`x64`）：** `pubkit-<version>-win.zip`

各アーカイブには実行に必要な一式（`pubkit` / `pubkit.exe`、同梱の pure-GPLv3 `ffmpeg` `9.1`、`sharp`）が含まれています。

> **初回起動時のセキュリティ通知について（未署名ビルド）：** リリースバイナリーは**未署名**です（macOS はアドホック署名のみで Apple Developer ID なし、Windows は Authenticode 証明書なし）。
> - **macOS：** 展開後、展開先ディレクトリから Gatekeeper の検疫属性を削除してください（`xattr -dr com.apple.quarantine pubkit-<version>-mac`）。あるいは `./pubkit` を一度実行してから、**システム設定 → プライバシーとセキュリティ**で**このまま開く**をクリックします。
> - **Windows：** 初回起動時に Microsoft Defender SmartScreen の警告が表示された場合は、**詳細情報** → **実行** をクリックします。

アーカイブを展開し、展開したフォルダー内から直接実行します。

```bash
./pubkit --help
./pubkit x post --dry-run --text "Hello from PubKit!"
```

Windows PowerShell の場合：

```powershell
.\pubkit.exe --help
.\pubkit.exe x post --dry-run --text "Hello from PubKit!"
```

### 方法 B：ソースからビルド（Node.js / TypeScript）

ソースからのビルドには次の環境が必要です。

- **Node.js `>=24.15.0`**（組み込みの `fetch` と `util.parseArgs` を使用。`npm run package:binary` を実行する場合は `--build-sea` 対応の公式 **Node.js `>=26`** が必要です）。
- `pubkit` と同階層に配置した兄弟リポジトリ [`appkit-ts`](https://github.com/nao7sep/appkit-ts) のチェックアウト（`file:../appkit-ts`）。

両リポジトリを並べてクローンし、`appkit-ts` のビルド、依存関係のインストール、固定バージョンの pure-GPLv3 FFmpeg `9.1` バイナリーの取得（macOS Apple Silicon で約 29 MB、Windows x64 で約 119 MB の zip を SHA-256 検証してローカルにキャッシュ。対応ビルドターゲットは `darwin-arm64` と `win32-x64`）、および `pubkit` のビルドを行います。

```bash
git clone https://github.com/nao7sep/appkit-ts.git
git clone https://github.com/nao7sep/pubkit.git
cd appkit-ts && npm install && npm run build
cd ../pubkit && npm install && npm run fetch:ffmpeg && npm run build
```

`node dist/cli.js` で CLI を直接起動できます（`npm link` を実行すると `PATH` 上で `pubkit` として呼び出せます）。

### 1. オフライン事前検証を実行する（認証情報不要）

```bash
node dist/cli.js x post --dry-run --text "Hello from PubKit!"
node dist/cli.js bluesky post --dry-run --text "Hello from PubKit!" --lang en
```

すべてのプラットフォームでオフラインの `post --dry-run`（X、Bluesky、Threads では `thread --dry-run` も含む）に対応しており、API を呼び出す前にプラットフォーム固有の文字数ルール、URL や絵文字の重み付け、メディア制約、正規化後のペイロードを確認できます。

### 2. 認証情報を設定して認証付きコマンドを実行する

PubKit は**アカウントごとに 1 つの JSON 認証ファイル**（`pubkit/<platform>-credentials@1`）を使用し、`--credentials <path>` または `PUBKIT_<PLATFORM>_CREDENTIALS_FILE` で渡します。正確なスキーマと `obf:` シークレットエンコードは [docs/credentials-format.md](docs/credentials-format.md) を参照してください。

```bash
# 認証済みアカウントの情報を取得
node dist/cli.js x me --credentials /path/to/x-account.json

# 投稿を送信（実際に投稿する場合は --dry-run を外す）
node dist/cli.js bluesky post \
  --credentials /path/to/bsky-account.json \
  --session-file /path/to/bsky.session.json \
  --text "Shipping deterministic CLI tools." \
  --lang en \
  --dry-run

# 投稿・メタデータ・メディアを Git で扱いやすいローカルアーカイブへ同期
node dist/cli.js threads sync \
  --credentials /path/to/threads-account.json \
  --session-file /path/to/threads.session.json \
  --dir /path/to/archive/threads
```

各プラットフォームの全コマンドとオプション一覧は、組み込みのヘルプで確認できます。

```bash
node dist/cli.js --help
node dist/cli.js x --help
node dist/cli.js x sync --help
```

## 対応プラットフォーム

| プラットフォーム | 認証方式 | 主な機能 | プラットフォーム側の主な制限 |
| --- | --- | --- | --- |
| **X** (`x`) | OAuth 1.0a ユーザーコンテキスト + App Bearer（任意） | `me`、`post`、`thread`、`delete`、`get`、`sync`、`refresh-metrics`、`search`（recent と `--archive`）、`list-tweets`、`resolve-user` | X API は取得したリソース数に応じた読み取り課金とリクエストごとの書き込み課金が発生します。`non_public_metrics` / `organic_metrics` の対象は投稿後 30 日以内です。 |
| **Bluesky** (`bluesky`) | アプリパスワード + DID / PDS 自動検出 | `resolve`、`identity`、`post`（画像）、`thread`（画像および JSON / ライブラリー経由のローカル MP4 動画）、`delete`、`get`、`sync`（無劣化 `getBlob`）、`refresh-metrics`、`search`、`feed`、`list-feed` | ログインのレート制限を避けるには `--session-file` を渡して JWT を再利用してください。`delete` の対象は `app.bsky.feed.post` に限定されます。 |
| **Threads** (`threads`) | OAuth 2.0 + 60 日トークンの事前更新 | `me`、`post`、`thread`、`delete`、`sync`（投稿と返信）、`refresh-metrics`、`account-insights`、`search`、`profile` | Meta の開発モードでは `search` は自身のテスター投稿のみに限定され、`profile` には App Review / アドバンスアクセスが必要です。`saves` は取得できません（`null`）。 |
| **Instagram** (`instagram`) | Facebook ログイン（`graph.facebook.com` + `rupload.facebook.com`） | `post`（写真 + `--first-comment`、カルーセル、ローカル MP4/MOV の `reel` および `trial-reel`）、`delete`、`sync`、`refresh-metrics`（統合 `views`）、`account-insights`、`discover-profile`、`hashtag-search` | `trial-reel` にはフォロワー 1,000 人以上、`hashtag-search` には Meta App Review（`Instagram Public Content Access`）が必要です。 |

## 送信メディアの最適化とメタデータ除去

ローカルファイルのバイナリーアップロードに対応するすべてのプラットフォーム（**X** の画像・動画、**Bluesky** の画像・外部リンクサムネイル・動画、**Instagram** のローカル Reels・カルーセル動画）において、PubKit はディスク上の元ファイルを変更せずに既定でメディアを最適化・サニタイズします。

- **画像（`sharp` によるメモリー内処理）：** EXIF の向き情報をピクセルへ焼き込んで正立させ、埋め込み ICC プロファイル（Display P3 など）を単体で有効な sRGB へ変換したうえで、EXIF・XMP・IPTC・ICC メタデータ（GPS 座標や撮影日時を含む）をすべて削除します。拡大はせず `3840 × 3840` ピクセル以内に収めて WebP（`quality 82`、`effort 4`、`smartSubsample`、`alphaQuality 100`）でエンコードし、プラットフォームのバイト上限（Bluesky `2 MB`、Bluesky 外部リンクサムネイル `1 MB`、X `5 MB` など）を超える場合は画質を `82` に固定したまま長辺上限を `1/8` 刻み（`3360 → 2880 → 2400 → 1920 → 1440 → 960` px）で段階的に縮小します。アニメーション GIF・アニメーション WebP・APNG は無加工のまま通過し、Bluesky では変換後の静止画サイズから `aspectRatio` を自動設定します。
- **動画（FFmpeg `9.1` による無劣化ストリームコピー）：** 再生時間と解像度を検査したうえで、アップロード直後に削除される非公開（`0700`）の一時ディレクトリへ `-map_metadata -1 -map_metadata:s:v -1 -map_metadata:s:a -1 -map_chapters -1 -map 0:V -map 0:a? -c copy -movflags +faststart` で再多重化し、再エンコードせずにコンテナ全体・ストリーム単位の GPS 情報、タイムスタンプ、映像・音声以外のトラックを除去します。
- **無加工送信のオプトアウト（`--raw-media` / `rawMedia: true`）：** CLI（`post`、`thread`）で `--raw-media` を指定するか、ライブラリー入力で `rawMedia: true` を渡すと、リサイズ・色空間変換・メタデータ削除・FFmpeg 実行をすべてバイパスし、元のファイルバイト列をそのままアップロードします。

## ローカルアーカイブの保存レイアウト

`sync` と `refresh-metrics` は、再帰的にキーをソートした決定的な Canonical JSON（インデント 2 スペース、LF 改行、末尾改行あり）をバイト単位の同一性判定付きアトミック書き込みで出力するため、変更のないアーカイブでは Git の差分が発生しません。

`--dir <root>` を指定すると、次の標準レイアウトが自動構成されます。

```text
<root>/
├── posts/<YYYY>/<MM>/<id>.json       # 正規化された投稿本文と構造（揮発性の fetchedAt を含まない）
├── meta/<YYYY>/<MM>/<id>.json        # 揮発性のメトリクスとメディア記録（posts/ とは分離）
├── media/<YYYY>/<MM>/<postId>.<ext>  # フラット配置された取得メディア（mediaId != postId の場合は <postId>-<mediaId>.<ext>）
└── sync-state.json                   # 同期ウォーターマークと既知 ID（アカウント・取得範囲ごとに分離）
```

保存先は項目ごとに個別指定することもできます（`--posts-dir`、`--metadata-dir`、`--state-file`、`--media-dir`、`--images-dir`、`--videos-dir`、`--grouping flat`、`--no-download-media`）。`posts/` と `meta/` は別々のディレクトリに分けて指定する必要があります。

## TypeScript ライブラリーとしての利用

PubKit は統合エントリーポイント（`pubkit`）に加え、プラットフォーム別のサブパスエクスポート（`pubkit/x`、`pubkit/bluesky`、`pubkit/threads`、`pubkit/instagram`）を提供しています。

```ts
import { loadBlueskyCredentials, SessionStore } from "pubkit";
import { BlueskyClient, validateBlueskyPost } from "pubkit/bluesky";

const credentials = await loadBlueskyCredentials("/path/to/bsky-account.json");
const sessionStore = new SessionStore({
  platform: "bluesky",
  sessionFile: "/path/to/bsky.session.json",
});

const client = new BlueskyClient({ credentials, sessionStore });
const check = validateBlueskyPost({ text: "Hello from PubKit!", langs: ["en"] });
if (check.valid) {
  const result = await client.sync({ dir: "/path/to/archive/bluesky" });
  console.log(result.written, result.mediaDownloaded);
}
```

## セキュリティと診断機能

- **認証情報の保護：** POSIX 環境では認証ファイルと `--session-file` ファイルのパーミッションを `chmod 600` に保ってください（PubKit は有効なフォーマットヘッダーを確認したあと、`stderr` に警告を出力し、グループや他ユーザーから読み取れる状態のファイルを自動で `chmod 600` に引き締めます）。ローテーションするセッショントークンは静的な認証ファイルを書き換えず、原子的な `--session-file` に分離して保存します。
- **構造化ログ：** `--log-file <path>` を指定すると、Universal JSON Lines 形式の診断ログを追記します（POSIX 環境では `0600`）。登録されたシークレット、OAuth パラメーター、Bearer / OAuth ヘッダー、機密クエリーパラメーターは自動でマスキングされ、投稿本文やキャプションなどのユーザーコンテンツはログに記録されません。
- **決定的な終了コード：** `0` 成功、`1` 実行時 / API エラー、`2` 引数または検証エラー、`3` 認証エラー、`4` レート制限、`5` 部分失敗（スレッド途中の失敗や同期時の個別項目エラーなど）、`130` 中断（`SIGINT` / `SIGTERM`）。

## ドキュメント

- [docs/credentials-format.md](docs/credentials-format.md) — 4 プラットフォームすべての認証ファイルスキーマと `obf:` エンコード仕様
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) — 同梱実行ファイルおよびランタイムパッケージ（`FFmpeg`、`sharp` / `libvips`、`AppKit-TS`、`Node.js`）のライセンスとソース入手先
- [CHANGELOG.md](CHANGELOG.md) — リリース履歴

## 開発

```bash
npm run fetch:ffmpeg   # pure-GPLv3 FFmpeg 9.1 をダウンロード・検証して vendor/ffmpeg/ へ配置
npm run typecheck      # src/ と tests/ の型チェックを実行
npm run build          # dist/ を出力し、dist/cli.js に実行権限を付与
npm test               # 型チェック、ビルド、オフラインテストスイートを実行
npm run package:binary # dist-release/ に単体ポータブルアーカイブを生成（--build-sea 対応の Node >=26 が必要）
npm run test:live      # オプトインのライブスモークテストを実行（明示的な環境変数と実アカウントが必要）
npm run test:full      # オフラインテスト（npm test）とライブスモークテストの両方を実行
```

## ライセンス

[GNU General Public License v3.0 or later (GPL-3.0-or-later)](LICENSE) © 2026 Yoshinao Inoguchi — 同梱の FFmpeg `9.1`、`sharp`（`libvips`）、`AppKit-TS`、Node.js ランタイムのライセンス表記およびソース入手先は [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) を参照してください。

## リンク

- **GitHub：** [nao7sep/pubkit](https://github.com/nao7sep/pubkit)
- **開発者：** Yoshinao Inoguchi
- **メール：** [yoshinao@inoguchi.com](mailto:yoshinao@inoguchi.com)
- **X：** [@nao7sep](https://x.com/nao7sep)
