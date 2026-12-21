# Share Chat

スマホと Linux PC の間で、テキストとファイルをやり取りするための 1 ルーム共有チャットです。アカウントは不要で、サーバーに履歴を保存します。

テキストは 400 文字までチャットに直接送れます。それを超えると自動で `.txt` ファイルとして送られます。

サーバー側のテキスト上限は 2 MiB です。それ以上の内容はファイルとして添付してください。

テキストファイルはチャット内で先頭 100 KiB までプレビューできます。

このアプリ自体は認証を持ちません。`0.0.0.0` で待ち受けるため、同じネットワークの誰でも読み書きできます。`HOST` を `127.0.0.1` か Tailscale の IP にして、必要ならファイアウォールや VPN で制限してください。インターネットに直接公開しないでください。

このサーバー自身は HTTP のみです。HTTPS は前段のリバースプロキシか VPN で終端してください。

## 動作環境

- Node.js 22.12 以上。
- Linux で動作確認済み。
- 実行時は `hono`、`@hono/node-server`、`@aws-sdk/client-s3` を使う。ビルドには `typescript` と `@types/node` を使う。

## 起動

```bash
npm install
npm run build
node dist/server.js
```

`http://localhost:8080` を開きます。

## Nix

flake を有効にした Nix 環境なら、依存を揃えたシェルとパッケージを直接使えます。

```bash
nix develop          # Node.js 22 と curl の入ったシェル
nix build            # ./result/bin/share-chat
nix run              # ビルドして起動
```

Home Manager では module を読み込んで user service として動かせます。

```nix
{
  inputs.share-chat.url = "path:/path/to/share";

  imports = [ inputs.share-chat.homeModules.default ];

  services.share-chat = {
    enable = true;
    # port = 8080;
    environmentFile = "${config.home.homeDirectory}/.config/share-chat/env";
  };
}
```

`~/.config/share-chat/env`（0600）に S3 の設定を置きます。

```bash
S3_ENDPOINT=http://s3.example.internal:7070
S3_BUCKET=my-bucket
S3_PREFIX=share-chat/
S3_ACCESS_KEY_ID=...
S3_SECRET_ACCESS_KEY=...
```

主なオプション: `host`、`port`、`dataDir`（既定 `~/.local/share/share-chat`）、`environmentFile`。

`dataDir` は `systemd.user.tmpfiles` で作られます。`environmentFile` は文字列で渡してください（パスリテラルだと秘密ファイルが Nix store にコピーされます）。ログインしていなくても動かすなら `loginctl enable-linger <user>` を実行してください。

ファイアウォールは Home Manager では管理できないため、NixOS 側の設定に書きます。

- `HOST=127.0.0.1`（PC 内だけ）: ポート開放は不要。
- LAN からスマホで使う（`HOST=0.0.0.0`）: `networking.firewall.allowedTCPPorts = [ 8080 ];`（`port` を変えたならその番号）。
- Tailscale 経由: `networking.firewall.trustedInterfaces = [ "tailscale0" ];` にするか、同じく 8080 番を開ける。

## スマホからの使い方

1. スマホと PC を同じネットワークにつなぎます。
2. PC の IP アドレスを確認します。

   ```bash
   hostname -I
   # 192.168.1.23
   ```

3. 信頼できる LAN では、スマホのブラウザで `http://<PCのIPアドレス>:8080` を開きます。
4. ブラウザのメニューから「ホーム画面に追加」すると、アプリのように起動できます。

つながらない場合は、PC のファイアウォールで 8080 番ポートが許可されているか確認してください。

外出先から使う場合は、Tailscale などの VPN か、HTTPS を終端するリバースプロキシの内側に置いてください。

## 環境変数

| 変数 | 既定値 | 説明 |
| --- | --- | --- |
| `PORT` | `8080` | 待ち受けるポート |
| `HOST` | `0.0.0.0` | 待ち受けるアドレス。スマホから使うなら `0.0.0.0` のままでよい（LAN IP も含まれる）。LAN IP を指定すると `localhost` では繋がらない |
| `DATA_DIR` | `./data` | ローカルモードの保存先。S3 モードでも一時ファイルに使う。既定値は起動時のカレントディレクトリ基準 |
| `MAX_UPLOAD_MB` | `1024` | 1 ファイルの上限（MB） |
| `RETENTION_DAYS` | `0` | 0 より大きい場合に、この日数より古いメッセージとファイルを削除する（0 は無期限、負値・数値以外は起動エラー） |
| `S3_ENDPOINT` | なし | S3 互換ストレージのエンドポイント。未指定なら AWS の既定 |
| `S3_REGION` | `us-east-1` | S3 のリージョン |
| `S3_BUCKET` | なし | 設定すると S3 モード。未設定ならローカルモード |
| `S3_PREFIX` | `share-chat/` | S3 上のキーの前置き |
| `S3_ACCESS_KEY_ID` | `AWS_ACCESS_KEY_ID` | S3 のアクセスキー |
| `S3_SECRET_ACCESS_KEY` | `AWS_SECRET_ACCESS_KEY` | S3 のシークレットキー |
| `S3_FORCE_PATH_STYLE` | `true` | パススタイルのアドレス指定。`false` で仮想ホスト形式 |

例:

```bash
DATA_DIR="$HOME/share-chat-data" node dist/server.js
# http://localhost:8080
```

`RETENTION_DAYS` を 0 より大きくすると、起動時と 1 時間ごとに古いメッセージとファイルを削除します。

## S3 モード

`S3_BUCKET` を設定すると、メッセージ履歴・最後に発行したメッセージ ID・アップロードファイルを S3 互換ストレージに保存します。未設定ならローカルモードです。

S3 モードでも `DATA_DIR` はアップロード中の一時ファイルに使います。常時保存するデータは S3 側だけです。アップロード中は最大 1 ファイル分（`MAX_UPLOAD_MB`）の空き容量が `DATA_DIR` に必要です。

前提:

- バケットは作成済みであること。
- サーバーから `S3_ENDPOINT` に到達できること。スマホはサーバーに届けばよく、S3 へはサーバーだけが到達できればよい。
- versitygw などを使う場合、バケットは WebUI から、または aws CLI で作成する。例: `aws --endpoint-url "$S3_ENDPOINT" s3 mb "s3://$S3_BUCKET"`。

```bash
S3_ENDPOINT=http://s3.example.internal:7070 \
S3_BUCKET=my-bucket \
S3_PREFIX=share-chat/ \
S3_ACCESS_KEY_ID=... \
S3_SECRET_ACCESS_KEY=... \
node dist/server.js
```

`.env` は自動では読まれません。dotenv 形式で置いた場合は `node --env-file=.env dist/server.js` で起動します（`npm run start:env` も同じ）。

- Tailscale 経由で別ホストの S3 を使う場合は、そのホスト名を `S3_ENDPOINT` にする。同じホストなら `http://127.0.0.1:7070`。
- 認証情報は環境変数か、実行環境の IAM ロール（EC2 など）や AWS の既定認証情報チェーンで渡す。リポジトリや `.env` をコミットしない。
- パススタイルが既定（`S3_FORCE_PATH_STYLE=true`）。MinIO などではこのままで動く。
- `S3_PREFIX` はこのアプリ専用にする（起動時の孤児掃除が配下の未参照オブジェクトを削除する）。
- `.env.example` に設定例がある。

## 保存先

- ローカルモード（既定）: `DATA_DIR/messages/<12桁ゼロ埋めid>.json`、`DATA_DIR/last-id`、`DATA_DIR/files/<uuid>`。
- S3 モード: `S3_PREFIX/messages/<12桁ゼロ埋めid>.json`、`S3_PREFIX/last-id`、`S3_PREFIX/files/<uuid>`。
- どちらのモードでも、アップロード中の一時ファイルは `DATA_DIR/tmp` に置き、完了・失敗・中断時に消す。
- `last-id` は最後に発行したメッセージ ID を記録し、削除後も ID を再利用しないために使う。

必要なデータは、ローカルモードなら `DATA_DIR`、S3 モードならバケットの `S3_PREFIX` をバックアップしてください。

複数インスタンスで同じ `DATA_DIR` や `S3_PREFIX` を共有しないでください。

## ショートカット

iOS の共有シートから送る手順は [docs/ios-shortcut.md](docs/ios-shortcut.md) に書いています。
