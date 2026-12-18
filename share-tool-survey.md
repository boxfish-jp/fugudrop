# スマホ・Linux PC 間の共有ツール調査

調査日: 2026-12-18
目的: Discord に貼り付けて端末間を受け渡す運用を、自前のサーバーストレージ + ビュワーに置き換える。

## 結論

最初に試すなら **copyparty**。テキスト・画像・動画をひとつのフォルダに放り込み、スマホと Linux PC のブラウザから同じ画面で見られる。Python が入っていれば 1 ファイルで動き、データベースも必須ではない。

「コピーした内容をそのまま別端末で貼り付けたい」なら **SyncClipboard**。テキスト・画像・ファイルを OS のクリップボード経由で同期でき、既存の WebDAV / S3 を保存先にもできる。

「とにかく最小構成で、共有フォルダをブラウザから見たいだけ」なら **dufs**。Rust の単一バイナリで、`dufs ~/drop -A` の 1 コマンドで始まる。

## 1. まず「クリップボード」の意味を分ける

| 型 | 動き | 長所 | 短所 |
| --- | --- | --- | --- |
| 自動同期型 | OS のクリップボードを監視し、コピーした瞬間に他端末へ送る | コピー → 貼り付けの操作だけで済む | アプリが必要。画像や大きいファイルは OS / ブラウザの制限を受けやすい |
| ドロップボックス型 | ブラウザや共有シートでアップロードし、別端末で開く | 動画も大容量ファイルも扱える。端末を選ばない | 毎回アップロードとコピーの操作が入る |
| Web クリップボード型 | 専用 Web 画面に貼ると、履歴とリアルタイム更新で他端末に出る | アプリ不要。履歴が残る | OS のクリップボードには自動で入らない（コピーボタンが必要） |

Discord の運用は 2 番目。2 番目でよければ選択肢は多く、Discord を開く手間だけを消せる。

## 2. 早見表

◎ 得意 / ○ できる / △ 限定 / × 不可

| ツール | 型 | 保存先 | テキスト | 画像 | 動画 | スマホ側 | ひとこと |
| --- | --- | --- | --- | --- | --- | --- | --- |
| copyparty | 置き場 + ビュワー | サーバーのディスク | ◎ | ◎ | ◎ | ブラウザ（Android アプリ / iOS ショートカットあり） | 1 ファイルで動く。機能と手軽さのバランスが良い |
| dufs | 置き場 + ビュワー | ディスク | ○ | ○ | ○ | ブラウザ | 最小。UI は素朴 |
| Filebrowser | ファイル管理 | ディスク + BoltDB | ○ | ○ | ○ | ブラウザ | きれいな UI と共有リンク。メンテナンスモード |
| clip9 | Web クリップボード | ディスク | ◎ | ◎ | ○（ファイル） | ブラウザ / PWA / ショートカット | 履歴型。ルーム制。cloud-clipboard-go の後継 |
| Wklejka | Web クリップボード | ディスク | ◎ | ◎ | ○（ファイル） | PWA | ボード管理。英語 / ポーランド語 UI |
| SyncClipboard | OS クリップボード同期 | 公式サーバー / WebDAV / S3 | ◎ | ◎ | ◎（ファイル） | Android アプリ（iOS はショートカット） | コピー → 貼り付けが自動 |
| ClipCascade | OS クリップボード同期 | 自前サーバー | ◎ | ◎ | ○ | Android アプリ | E2E 暗号化。Java サーバー |
| KDE Connect | OS クリップボード同期 | なし（LAN 直結） | ○（テキストのみ） | × | × | Android アプリ | 画像は不可。手軽さは一番 |
| LocalSend | 一時転送 | なし（P2P） | ○ | ◎ | ◎ | ネイティブアプリ | 保存も履歴も残らない |
| PairDrop | 一時転送 | なし（P2P） | ○ | ◎ | ◎ | ブラウザ | インストール不要の AirDrop 風 |

共有リンクを作りたい場合:

| ツール | 向き | 注意 |
| --- | --- | --- |
| PicoShare | 最小のファイル共有リンク | 単一管理者。リッチなプレビューはない |
| Zipline | スクリーンショット / ShareX の受け皿、ギャラリー | PostgreSQL + AVX 必須。1 GB RAM 以上。個人の貼り場には重い |
| Gokapi | 期限・回数制限付きダウンロード | 共有リンク向け。貼り場ではない |
| Pingvin Share | WeTransfer 風 | 本家は 2025-06 にアーカイブ。Pingvin Share X を使う |

## 3. 候補の詳細

### 3.1 copyparty

- 形: Python 1 ファイルで動くポータブルファイルサーバー。MIT。データベースは任意（インデックス有効時のみ SQLite）。
- ブラウザ UI: 画像ギャラリー、動画プレイヤー、テキストビューア（シンタックスハイライト）、テキスト / Markdown エディタ、サムネイル、内容 / パス / サイズ / 日付 / タグ検索。
- アップロード: ドラッグ & ドロップ、`Ctrl+V`、up2k（中断再開・チャンク単位のチェックサム・重複排除・実質サイズ無制限）。スマホのブラウザからも普通に使える。
- その他: WebDAV / SFTP / FTP / SMB も同時に提供。QR コード表示、Android アプリ、iPhone ショートカット。
- 合う理由: 「テキストも画像も動画も、同じ場所に置いて、どの端末からも見る」という要求をほぼそのまま満たす。Discord のように複数のアプリを開かなくてよい。
- 注意: 多機能なので UI は情報密度が高い。細かい設定は CLI / 設定ファイル。動画サムネイルには FFmpeg があるとよい。既定では認証なしなので、インターネットに出すなら必ず認証を付ける。

起動の最小例:

```bash
mkdir -p ~/drop && cd ~/drop
# copyparty-sfx.py を https://copyparty.eu/ から取得
python3 /path/to/copyparty-sfx.py
# ブラウザで http://<PCのIP>:3923
```

### 3.2 dufs

- 形: Rust の単一バイナリ。MIT。設定ファイルもデータベースも不要。
- できること: 静的配信、アップロード、テキストの作成 / 編集 / 検索、レジューム付きアップロード、WebDAV、Basic 認証、HTTPS。
- 合う理由: 最短で「共有フォルダの Web ビュワー」を作れる。画像・動画はブラウザ標準のプレイヤーで開ける。
- 注意: 履歴や「貼り場」の概念はない。UI はファイル一覧そのもの。認証と HTTPS を有効にしない限り LAN 限定で使う。

```bash
mkdir -p ~/drop
dufs ~/drop -A
# スマホ / PC で http://<PCのIP>:5000
```

`-A` は全操作許可。LAN 用。

### 3.3 Filebrowser

- 形: Go の単一バイナリ + 埋め込み BoltDB。Apache-2.0。
- できること: ユーザー管理、共有リンク（期限・パスワード）、画像 / 動画 / テキスト / PDF のプレビュー、TUS によるレジュームアップロード。
- 合う理由: UI が分かりやすく、複数ユーザーや共有リンクまで欲しい場合にちょうどよい。
- 注意: プロジェクトはメンテナンスモードで、大きな機能追加は見込まない。スマホではタップ領域が小さく、プレビューより管理寄りという指摘がある。

### 3.4 clip9 / Wklejka（Web クリップボード）

clip9:

- 形: Rust サーバー。単一バイナリ / Docker。MIT。cloud-clipboard-go の後継（2026-10 に移行）。
- できること: テキスト・画像・ファイルをルーム単位で共有。WebSocket でリアルタイム更新、履歴、PWA、全体 / ルーム別パスワード、共有リンク、ファイル期限。
- 注意: 新しめのプロジェクト。ドキュメントは中国語が中心なので、UI の言語対応は導入時に確認する。ファイルの期限とサイズ上限を必ず設定する。

```bash
docker run -d --name clip9 --init \
  -p 9501:9501 \
  -v /path/to/data:/app/server-node/data \
  ghcr.io/jonnyan404/clip9:latest
# http://<サーバー>:9501
```

Wklejka:

- 形: Node.js の単一プロセス。Docker。MIT。PWA。
- できること: テキスト / 画像 / ファイル、ボード、検索、種類フィルタ、期限、ピン、QR、一括削除。英語 / ポーランド語 UI。
- 注意: 小規模プロジェクトなので、導入前にリリース頻度を確認する。

### 3.5 SyncClipboard

- 形: サーバー（ASP.NET Core）+ クライアント。MIT。
- できること: テキスト・画像・ファイルを OS のクリップボードで同期。履歴、検索、お気に入り、タグ。画像形式の互換性も面倒を見る。
- 保存先: 公式サーバー（Docker、既定 5033）、既存の WebDAV、S3 互換ストレージ、デスクトップクライアント内蔵サーバー。
- クライアント: Windows / macOS / Linux / Android。iOS はショートカット。
- 合う理由: 「Discord を開かずに、コピーしたものを別端末で貼る」を最も直接的に実現する。
- 注意: サーバーは HTTPS の後ろに置く。Android 10 以降はバックグラウンドのクリップボード読み取りが制限される。Android のクリップボード上限を超える画像はコピーに失敗することがある（README にも記載）。

```bash
docker run -d --name=syncclipboard-server \
  -p 5033:5033 \
  -e SYNCCLIPBOARD_USERNAME=your_username \
  -e SYNCCLIPBOARD_PASSWORD=your_password \
  -v /data/syncclipboard-server:/app/data \
  --restart unless-stopped \
  jericx/syncclipboard-server:latest
```

### 3.6 ClipCascade

- 形: Java 21 サーバー（Docker / JAR）+ クライアント。GPL-3.0。
- できること: テキスト・画像・ファイルのクリップボード同期。E2E 暗号化、サーバー経由 / P2P の両モード、端末ごとの送受信方向の設定。Android / Linux / Windows / macOS。
- 注意: Java サーバーは他の選択肢よりやや重い。コミュニティサーバーも使えるが、自前で立てる前提で考える。

### 3.7 KDE Connect

- 形: LAN 内のデバイス連携アプリ。サーバー不要。Android アプリ + Linux 側（Plasma / GSConnect）。
- できること: テキストのクリップボード同期、通知、ファイル送信、リモート入力など。
- 注意: クリップボード同期はテキストのみで、画像は不可。Android 10 以降は手動で「Send clipboard」を押す場面がある。ファイル転送はクリップボードとは別機能。

### 3.8 LocalSend / PairDrop（サーバーなし）

LocalSend:

- 全 OS（Windows / macOS / Linux / Android / iOS）のネイティブアプリ。Apache-2.0。
- 同じ LAN 内で P2P 転送。アカウント不要、サーバー不要、HTTPS で暗号化。
- 注意: インターネット越しは不可。受信側に保存されるだけで、あとから別端末で見る「置き場」にはならない。

PairDrop:

- ブラウザだけで動く AirDrop 風。GPL-3.0。WebRTC の P2P。
- LAN 内のほか、公開ルーム / 端末ペアリングでインターネット越しも可。自前ホストもできる。
- 注意: シグナリングサーバーへの信頼は残る。ファイルは保存されない。

### 3.9 その他の小規模候補

- **DassieDrop**: Python 標準ライブラリ中心の永続ドロップゾーン。テキストとファイル、ユーザー / ワークスペース管理。LAN 向け。
- **Upgopher**: Go の単一バイナリ。ファイル管理 + 共有クリップボード（テキスト / スクリーンショット）。MIT。
- **XiaoMaoShare**: Node.js 零依存の LAN 共有。テキスト / 画像 / 任意ファイル、ブラウザ内プレビュー、4 GB まで。中国語 UI。
- **yunpaste**: Docker Compose 型。フォルダ、検索、お気に入り、ゴミ箱、写真 / 動画 / PDF / Office のプレビュー、共有リンク。機能は多いが構成は重め。中国語 UI。
- **sudipmandal/clipboard**: Docker + SQLite の小さな貼り場。テキスト / 画像 / ファイル、3 秒ごとの自動更新、保持期間の設定。GPL-3.0。

## 4. 構成例

### 4.1 最小構成（まず試す）

```text
Linux PC: dufs ~/drop -A
   ↑
スマホ / PC: http://<PCのIP>:5000
```

- 同じ Wi-Fi 内だけで使う。
- 画像・動画はブラウザで開く。テキストはブラウザ上で作成・編集。
- 物足りなくなったら copyparty に移行。

### 4.2 本命構成（長く使う）

```text
自宅サーバー / VPS: copyparty（1 ファイル）+ ~/drop
   ↑ Tailscale / WireGuard（外から使う場合）
スマホ: ブラウザをホーム画面に追加
Linux PC: ブラウザ、または ~/drop を直接見る
```

- 外から使うなら、ポートを開けずに Tailscale / Headscale / WireGuard で入るのが楽で安全。
- 不特定の人にも見せるなら、Caddy などで HTTPS + 認証を付ける。
- 動画が増えるなら、`~/drop` を既存の NAS / 大きいディスクに置く。

### 4.3 クリップボード同期構成

```text
SyncClipboard サーバー（Docker, 5033）
   ↑
Android アプリ / Linux クライアント / (iOS はショートカット)
```

- 既に WebDAV（Nextcloud など）や S3 があるなら、サーバーを増やさずそこを保存先にできる。
- WebDAV / S3 の場合、履歴の同期はなく「リアルタイムの 1 枚」だけになる。

### 4.4 貼り場の履歴が欲しい場合

```text
clip9 / Wklejka（Docker）
   ↑
スマホ / PC のブラウザ（PWA）
```

- Discord のチャンネルに近い。テキストは即時、画像はプレビュー、ファイルは期限付き。
- 端末をまたぐ「履歴」が欲しいならこれ。

## 5. 選び方

1. **コピーしたら自動で他端末に貼りたい**
   - Android + Linux → SyncClipboard、ClipCascade、KDE Connect（テキストのみ）。
   - iPhone → SyncClipboard のショートカット、またはブラウザ型。
2. **Discord のように置いて、あとで開きたい**
   - 動画も画像も雑に置く → copyparty。
   - とにかく最小 → dufs。
   - UI と共有リンク → Filebrowser。
   - 貼り場の履歴 → clip9 / Wklejka。
3. **その場で 1 回送れればいい**
   - アプリを入れる → LocalSend。
   - 入れたくない → PairDrop。
4. **他人にもリンクを渡したい**
   - PicoShare（最小）、Zipline（ギャラリー）、Gokapi（期限付き）、Pingvin Share X（WeTransfer 風）。

## 6. 注意点

- **認証と HTTPS**: copyparty / dufs は既定で誰でも触れる状態になり得る。インターネットに出さないか、必ず認証 + TLS を付ける。
- **ネットワーク**: 自宅サーバーへ外から入るだけなら Tailscale / Headscale / WireGuard が最短。公開するなら Caddy + Basic 認証など。
- **スマホのクリップボード制限**: Android 10 以降はバックグラウンド読み取りが制限される。iOS もクリップボードアクセスに制約があり、ショートカット運用になる。画像は「貼り付け」より「共有シート / ファイル選択」の方が確実。
- **動画のコーデック**: ブラウザが再生できるのは MP4 / H.264 など一部。iPhone の HEVC や MOV は再生できないことがある。その場合はダウンロードしてプレイヤーで見る。
- **容量**: 動画はすぐ GB 単位になる。期限（clip9 / PicoShare）、サイズ上限、定期的な削除を決めておく。
- **バックアップ**: サーバー 1 台のディスクはバックアップではない。restic / borg などで別の場所へ。
- **S3 / WebDAV の認証情報**: SyncClipboard を S3 / WebDAV に向ける場合、専用のバケット / プレフィックスに限定する。クリップボードにはパスワードや OTP が入り得る。
- **小規模プロジェクト**: 星の数が少ないものは、リリース頻度と未解決 Issue を見てから採用する。

## 7. リンク

- copyparty: https://github.com/9001/copyparty / https://copyparty.eu/
- dufs: https://github.com/sigoden/dufs
- Filebrowser: https://github.com/filebrowser/filebrowser
- clip9: https://github.com/Jonnyan404/clip9
- Wklejka: https://github.com/krbob/wklejka
- SyncClipboard: https://github.com/Jeric-X/SyncClipboard / https://syncclipboard.top/
- ClipCascade: https://github.com/Sathvik-Rao/ClipCascade
- KDE Connect: https://kdeconnect.kde.org/
- LocalSend: https://localsend.org/
- PairDrop: https://pairdrop.net/ / https://github.com/schlagmichdoch/PairDrop
- PicoShare: https://github.com/mtlynch/picoshare
- Zipline: https://github.com/diced/zipline
- Pingvin Share: https://github.com/stonith404/pingvin-share
- Gokapi: https://github.com/Forceu/Gokapi
- DassieDrop: https://github.com/vossie/DassieDrop
- Upgopher: https://github.com/wanetty/upgopher
- XiaoMaoShare: https://github.com/xiaomaoJT/XiaoMaoShare
- yunpaste: https://github.com/Newterry/yunpaste
- sudipmandal/clipboard: https://github.com/sudipmandal/clipboard
- Syncthing（フォルダ同期のみ）: https://syncthing.net/
- Nextcloud（全部入り）: https://nextcloud.com/
- Immich（写真 / 動画のみ）: https://immich.app/
