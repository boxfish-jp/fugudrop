# Share Chat

スマホと Linux PC の間で、テキストとファイルをやり取りするための 1 ルーム共有チャットです。アカウントは不要で、サーバーに履歴を保存します。

既定ではパスワードなしで `0.0.0.0` を待ち受けるため、同じネットワークの誰でもアクセスできます。共有 Wi-Fi やインターネットに出す場合は `SHARE_PASSWORD` を設定し、HTTPS 経由で使ってください。HTTPS は経路を暗号化するもので、アクセス制限ではありません。

このサーバー自身は HTTP のみです。HTTPS は前段のリバースプロキシか VPN で終端してください。

## 動作環境

- Node.js 22.12 以上。
- Linux で動作確認済み。
- 実行時は `hono` と `@hono/node-server` を使う。ビルドには `typescript` と `@types/node` を使う。

## 起動

```bash
npm install
npm run build
node dist/server.js
```

`http://localhost:8080` を開きます。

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
| `DATA_DIR` | `./data` | メッセージとファイルの保存先。既定値は起動時のカレントディレクトリ基準 |
| `SHARE_PASSWORD` | なし | 設定すると API とファイルに認証が必要になる |
| `MAX_UPLOAD_MB` | `1024` | 1 ファイルの上限（MB） |
| `RETENTION_DAYS` | `0` | 0 より大きい場合に、この日数より古いメッセージとファイルを削除する（0 は無期限、負値・数値以外は起動エラー） |
| `TRUST_PROXY` | `false` | 単一の信頼できるリバースプロキシ配下で `true` にする。`true` のときだけ `X-Forwarded-For` の右端を IP として使い、`X-Forwarded-Proto` を Secure cookie の判定に使う |

`TRUST_PROXY` は単一の信頼できるリバースプロキシを想定しています。多段プロキシや、不特定のクライアントが `X-Forwarded-*` を付けられる環境では `true` にしないでください。

例:

```bash
SHARE_PASSWORD=change-me DATA_DIR="$HOME/share-chat-data" node dist/server.js
# http://localhost:8080
```

`RETENTION_DAYS` を 0 より大きくすると、起動時と 1 時間ごとに古いメッセージとファイルを削除します。必要なデータは `DATA_DIR` ごとバックアップしてください。
