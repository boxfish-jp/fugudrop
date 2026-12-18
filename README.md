# Share Chat

スマホと Linux PC の間で、テキストとファイルをやり取りするための 1 ルーム共有チャットです。アカウントは不要で、サーバーに履歴を保存します。

## 動作環境

- Node.js 22 以上。
- Linux で動作確認済み。
- 実行時の依存なし。ビルドには `typescript` と `@types/node` を使う。

## 起動

```bash
npm install
npm run build
node dist/server.js
```

`http://localhost:8080` を開きます。

## スマホからの使い方

1. スマホと PC を同じネットワークにつなぎます。
2. スマホのブラウザで `http://<PCのIPアドレス>:8080` を開きます。
3. ブラウザのメニューから「ホーム画面に追加」すると、アプリのように起動できます。

外出先から使う場合は、Tailscale などの VPN か、HTTPS を終端するリバースプロキシの内側に置いてください。

## 環境変数

| 変数 | 既定値 | 説明 |
| --- | --- | --- |
| `PORT` | `8080` | 待ち受けるポート |
| `HOST` | `0.0.0.0` | 待ち受けるアドレス |
| `DATA_DIR` | `./data` | メッセージとファイルの保存先 |
| `SHARE_PASSWORD` | なし | 設定すると API とファイルに認証が必要になる |
| `MAX_UPLOAD_MB` | `1024` | 1 ファイルの上限（MB） |
| `RETENTION_DAYS` | `0` | 0 以外なら、この日数より古いメッセージとファイルを削除する |

例:

```bash
SHARE_PASSWORD=change-me PORT=9000 DATA_DIR=/srv/share-chat node dist/server.js
```

`RETENTION_DAYS` を 0 以外にすると、起動時と 1 時間ごとに古いメッセージとファイルを削除します。必要なデータは `DATA_DIR` ごとバックアップしてください。
