# RapLab

スマホで作るビートとラップ。https://raplab.app

## 機能
- トラック：ドラム打ち込み・パッド演奏、鍵盤とピアノロール、ミキサー、WAV書き出し
- 音源読込＋波形エディタ（区間ループ・逆再生・速度・小節合わせ）
- AI耳コピ（Spotify Basic Pitch）／鼻歌→AI
- YouTube：埋め込み再生で区間ループ・速度変更、概要欄からフリー音源の公式配布リンクとクレジットを自動検出
- リリック（追加機能）：小節ごとの作詞、モーラ数、韻の自動色分け、韻サーチ、セクション録音

## 構成
- `public/` … アプリ本体（静的ファイル）。PWA対応（manifest / sw.js）
- `worker/index.js` … Cloudflare Worker。`/api/yt` で YouTube Data API を中継（キーはシークレット `YT_API_KEY`）
- `wrangler.jsonc` … Cloudflare 設定（静的アセット＋Worker、カスタムドメイン raplab.app）

## 開発
```
npm install
npx wrangler dev      # http://localhost:8787
```
ローカルでAPIキーを使うときは `.dev.vars` に `YT_API_KEY=...` を書く（Gitには上げない）。

## ライセンス表記
- Basic Pitch（Spotify, Apache-2.0）… `public/basic-pitch.js`, `public/model/`
- kuromoji.js（Apache-2.0）と IPADIC … `public/kuromoji/`
- 韻辞書 `public/rhyme.json` は IPADIC（mecab-ipadic）の語彙から生成
