# Smartphone Tilt Controller → PC Viewer (WebSocket)

このリポジトリは、スマホの傾きセンサーでPC上のキャラクターを操作するシンプルなデモです。弾は撃ちません。操作のみです。

## 構成

- `server.js` — 依存なしのミニWebサーバー + WebSocketサーバー（Node.js単体）
- `index.html` — スマホ側コントローラー（傾き送信 + センタリング）
- `viewer.html` — PC側ビューア（Canvas上に機体を表示し、傾きで移動）

## 使い方

1. Node.jsを用意（v16+推奨）。
2. プロジェクト直下で以下を実行：

   ```bash
   node server.js
   ```

3. PCブラウザで `http://localhost:3000/` または `http://<PCのLAN IP>:3000/` を開きます。
   - これがビューア画面（`viewer.html`）です。

4. スマホで同じLAN内から `http://<PCのLAN IP>:3000/controller` を開きます。
   - 「接続して開始」を押し、センサー権限を許可してください。
   - 必要なら「センタリング」でニュートラル位置を調整できます。

5. PC側・スマホ側で同じ `Room`（任意の文字列）を入力すると、その組で接続できます。

## 備考

- WebSocketはサーバー内でルーム＆役割（viewer/controller）を簡易判定し、中継のみを行います。
- 傾きは `gamma(左右)` と `beta(前後)` を送信し、PC側で移動速度に変換しています。
- ビューアでは矢印キーでも移動できるため、動作確認に使えます。

## AWS へデプロイ（us-east-1）

AWS CLI を使って EC2 にワンコマンド配置できます。自分の端末で AWS 認証済みである前提です。

1) 依存（awscli v2, zip）を用意し、ルートで実行:

```
bash scripts/deploy-ec2.sh
```

完了すると、以下のようなURLが表示されます。

- Viewer: `http://<public-dns>:3000/`
- Controller: `http://<public-dns>:3000/controller`

後片付けコマンド（スクリプトの最後に表示）で、EC2/SG/S3を削除できます。
