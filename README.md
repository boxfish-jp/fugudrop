# fugudrop

S3ストレージのフロントエンドアプリ。
チャットUIもしくはRest API経由でファイルやテキスト、メッセージを投稿閲覧できます。

![WebUI](page.png)

## 動作環境

- Node.js 22.12 以上。
- Nixがあれば望ましい

## 起動

```bash
npm install
npm run build
node dist/server.js
```

Nixの場合
```
nix run github:boxfish-jp/fugudrop
```

どちらも環境変数の設定が必要です。
詳細は環境変数の欄を見てください。

`http://localhost:8080` でWebビュワーが開けます。


## API ドキュメント

`/docs` に Scalar の API リファレンス、`/openapi.json` に OpenAPI 3.1 の仕様書があります。Scalar は CDN からスクリプトを読むため、オフラインでは表示できません。

## Nix

flake を有効にした Nix 環境なら、依存を揃えたシェルとパッケージを直接使えます。

```bash
nix develop          # Node.js 22・curl・Biome の入ったシェル
nix build            # ./result/bin/fugudrop
nix run              # ビルドして起動
```

`nix flake check` で lint・format・テストをまとめて検査できます。

NixOS では module を読み込んで systemd サービスとして動かせます。

```nix
{
  inputs.fugudrop.url = "github:boxfish-jp/fugudrop";

  imports = [ inputs.fugudrop.nixosModules.default ];

  services.fugudrop = {
    enable = true;
    openFirewall = true;
    environmentFile = "/etc/fugudrop.env";
  };
}
```

`/etc/fugudrop.env`（0600 root）に S3 の設定を置きます。

```bash
S3_ENDPOINT=http://s3.example.internal:7070
S3_BUCKET=my-bucket
S3_PREFIX=fugudrop/
S3_ACCESS_KEY_ID=...
S3_SECRET_ACCESS_KEY=...
```

主なオプション: `host`、`port`、`dataDir`（既定 `/var/lib/fugudrop`）、`environmentFile`、`user`、`group`、`openFirewall`。

`environmentFile` は文字列（例 `"/etc/fugudrop.env"`）で渡してください。パスリテラルにすると秘密ファイルが Nix store にコピーされます。`dataDir` を `/home` 以下にすると `ProtectHome = true` と衝突するので、既定の `/var/lib/fugudrop` のままが無難です。`user` / `group` を既定以外にする場合は、そのユーザー / グループを事前に作成してください。

## 環境変数

| 変数 | 既定値 | 説明 |
| --- | --- | --- |
| `PORT` | `8080` | 待ち受けるポート |
| `HOST` | `0.0.0.0` | 待ち受けるアドレス。スマホから使うなら `0.0.0.0` のままでよい（LAN IP も含まれる）。LAN IP を指定すると `localhost` では繋がらない |
| `DATA_DIR` | `./data` | アップロード中の一時ファイル用。既定値は起動時のカレントディレクトリ基準 |
| `MAX_UPLOAD_MB` | `1024` | 1 ファイルの上限（MB） |
| `RETENTION_DAYS` | `0` | 0 より大きい場合に、この日数より古いメッセージとファイルを削除する（0 は無期限、負値・数値以外は起動エラー） |
| `S3_ENDPOINT` | なし | S3 互換ストレージのエンドポイント。未指定なら AWS の既定 |
| `S3_REGION` | `us-east-1` | S3 のリージョン |
| `S3_BUCKET` | 必須 | S3 バケット名。未設定なら起動エラー |
| `S3_PREFIX` | `fugudrop/` | S3 上のキーの前置き |
| `S3_ACCESS_KEY_ID` | `AWS_ACCESS_KEY_ID` | S3 のアクセスキー |
| `S3_SECRET_ACCESS_KEY` | `AWS_SECRET_ACCESS_KEY` | S3 のシークレットキー |
| `S3_FORCE_PATH_STYLE` | `true` | パススタイルのアドレス指定。`false` で仮想ホスト形式 |

`RETENTION_DAYS` を 0 より大きくすると、起動時と 1 時間ごとに古いメッセージとファイルを削除します。

## S3 ストレージ

S3 互換ストレージが必須になっています。
メッセージ履歴・最後に発行したメッセージ ID・アップロードファイルはすべて S3 に保存します。`S3_BUCKET` が未設定なら起動時にエラーになります。

`DATA_DIR` はアップロード中の一時ファイルに使います。常時保存するデータは S3 側だけです。アップロード中は最大 1 ファイル分（`MAX_UPLOAD_MB`）の空き容量が `DATA_DIR` に必要です。

開発時も S3 互換サーバー（versitygw / MinIO など）が必要です。

前提:

- バケットは作成済みであること。
- サーバーから `S3_ENDPOINT` に到達できること。スマホはサーバーに届けばよく、S3 へはサーバーだけが到達できればよい。
- versitygw などを使う場合、バケットは WebUI から、または aws CLI で作成する。例: `aws --endpoint-url "$S3_ENDPOINT" s3 mb "s3://$S3_BUCKET"`。

```bash
S3_ENDPOINT=http://s3.example.internal:7070 \
S3_BUCKET=my-bucket \
S3_PREFIX=fugudrop/ \
S3_ACCESS_KEY_ID=... \
S3_SECRET_ACCESS_KEY=... \
node dist/server.js
```

`.env` は自動では読まれません。dotenv 形式で置いた場合は `node --env-file=.env dist/server.js` で起動します。

## 保存先

- `S3_PREFIX/messages/<12桁ゼロ埋めid>.json`、`S3_PREFIX/last-id`、`S3_PREFIX/files/<uuid>`。
- アップロード中の一時ファイルは `DATA_DIR/tmp` に置き、完了・失敗・中断時に消す。
- `last-id` は最後に発行したメッセージ ID を記録し、削除後も ID を再利用しないために使う。
