# TeX USB

**USB メモリだけで動く、オフライン専用の LaTeX エディタ**

`TeXUSB.html` をブラウザで開くだけで、左にエディタ、右に PDF プレビューという 2 画面で LaTeX を書いてコンパイルできます。インストールは要りません。
TeX エンジン（XeTeX / pdfTeX）は WebAssembly としてブラウザ内で動きます。作った文書・PDF・ログは、すべて USB 上のフォルダに保存されます。

インターネットに接続されていないことを確かめてから使う「ネット監視」機能も付いています。

> 画面の構成は Overleaf を参考にしていますが、Overleaf とは関係のない個人プロジェクトです。

![スクリーンショット](docs/screenshot.png)

---

## 特長

- **インストール不要**：HTML ファイルを開くだけで使えます。管理者権限もサーバも要りません。
- **Windows / Mac 共通**：同じフォルダをどちらの OS でもそのまま使えます。
- **USB 上だけで完結**：文書・PDF・ログ・設定は USB に保存し、ブラウザの保存領域は使いません。
- **日本語対応**：XeLaTeX + `bxjsarticle`（xeCJK）を使います。IPAex 明朝・IPAex ゴシックを同梱しています。
- **主なパッケージは最初から入っています**：amsmath, amssymb, amsthm, mathtools, bm, physics, braket, siunitx, **tcolorbox**（`most` も可）、TikZ / PGF, pgfplots, tikz-cd, circuitikz, quantikz, graphicx, hyperref, cleveref, booktabs, listings, ascmac など。TeX Live 2022 の latex-base / recommended / extra / science 相当です。
- **BibTeX 対応**：相互参照が確定するまで自動で再コンパイルします。
- **スタイルファイルを後から追加できます**：`styles/` フォルダに .sty / .cls / .bst / .bib / フォントを置くだけです。
- **ネット監視（ON / OFF 切り替え可）**：起動時と、使用中 1〜2 分ごとにインターネット接続を確認します。接続を検出すると、編集内容を保存したうえでアプリを停止します。
- **エディタの機能**：LaTeX のシンタックスハイライト、コマンド補完、検索、自動保存に対応しています。エラー一覧をクリックすると該当行へ移動します。

## 動作環境

| 項目 | 要件 |
|---|---|
| ブラウザ | **Google Chrome** または **Microsoft Edge**（最新版）<br>Safari・Firefox では動きません（USB へ保存するための File System Access API がないため） |
| OS | Windows 10/11、macOS（Chrome / Edge が動く環境） |
| メモリ | 8 GB 以上を推奨（エンジンと TeX ツリーで約 1 GB 使います） |
| USB メモリ | 空き容量 200 MB 以上。Windows と Mac の両方で使う場合は **exFAT** でフォーマットしてください |

## 使い方

1. [Releases](../../releases) から `TeXUSB.zip` をダウンロードして展開し、中の `TeXUSB` フォルダを USB メモリにコピーします。
2. （ネット監視を使う場合）Wi‑Fi や有線 LAN を切断します。
3. `TeXUSB.html` を Chrome または Edge で開きます。
   ダブルクリックで別のブラウザが開いてしまう場合は、Chrome / Edge のウィンドウへドラッグ＆ドロップしてください。
4. 「TeXUSB フォルダを選択」を押し、USB 内の `TeXUSB` フォルダを選んで「編集を許可」します。
5. `Ctrl+S`（Mac は `⌘+S`）で保存とコンパイルが行われます。

初回はサンプル文書（`projects/sample/main.tex`）が自動で作られます。

### 日本語の文書

文書クラスは次のように書いてください。

```latex
\documentclass[xelatex,ja=standard,jafont=ipaex,a4paper]{bxjsarticle}
```

pLaTeX / upLaTeX 用の `jsarticle` や、LuaLaTeX 用の `ltjsarticle` はそのままでは使えません。`bxjsarticle` に書き換えてください（エラー表示にも案内が出ます）。

### スタイルファイルの追加

同梱されていないパッケージは、CTAN などから入手した .sty などを `TeXUSB/styles/` に置けば、次のコンパイルから使えます。サブフォルダに入れても構いません。
1 つのプロジェクトだけで使う場合は、そのプロジェクトのフォルダに直接置いても使えます。

## フォルダ構成

```
TeXUSB/
├── TeXUSB.html              ← これを開く
├── engine/                  ← TeX エンジン・TeX ツリー・エディタ（変更不要）
├── projects/                ← 文書（1 フォルダ = 1 プロジェクト）
│   └── sample/
│       ├── main.tex
│       └── output/          ← main.pdf と main.log
├── styles/                  ← 追加の .sty / .cls / .bst / .bib / フォント
├── logs/network-guard.log   ← 起動とネット検出の記録
└── settings.json
```

## ネット監視の仕組み

- 確認するタイミング：TeXUSB フォルダを選んだ直後（文書を開く前）、使用中 1〜2 分ごと（間隔はランダム）、OS のネットワーク接続イベントのとき、2 分以上離れていた画面に戻ったとき。
- 判定方法：まず `navigator.onLine` を確認します。それが `false` でなければ、Google・Apple・Microsoft・Cloudflare が公開している接続確認用の URL 4 か所に、中身が空の要求を送ります（Cookie なし）。5 秒以内に 1 か所でも応答があれば「接続あり」と判定します。
- 接続を検出したとき：編集内容を USB に保存し、画面とメモリ上の内容を消去してアプリを停止します。検出の記録は `logs/network-guard.log` に残ります。
- ON / OFF：画面右上の「ネット監視」で切り替えます。設定は `settings.json` に保存されます。
- 通信先の制限：Content-Security-Policy で、通信できる先を上の 4 か所だけに絞っています。アプリが文書の内容を外部へ送ることはありません。

**この機能の限界**

- ブラウザ内で動く仕組みなので、PC 全体の通信を遮断するものではありません。
- USB を挿しただけでは起動しません。チェックは HTML を開いたときに始まります。
- ネットに接続されている場合は、確認のための要求そのものが外部に出ます。
- インターネットに出られない構内 LAN だけに接続している状態は「未接続」と判定されます。

## 既知の制限

- pLaTeX / upLaTeX / LuaLaTeX は使えません（XeLaTeX と pdfLaTeX のみ）。
- TeX Live は 2022 年版です。
- SyncTeX（PDF とソースの相互ジャンプ）には未対応です。
- 初回のコンパイルには 10 秒前後かかります。2 回目以降は、前回の `.aux` などを再利用するので数秒で終わります。

## 開発者向け

- `engine/core.js`：エンジンデータの読み込み（`file://` でも動くよう `<script>` 経由）と、Web Worker 上での TeX 実行。
- `engine/app.js`：エディタ・PDF 表示・USB 入出力・ネット監視。設定値は冒頭の `CFG` にあります。
- `TeXUSB.html`：画面と CSS。
- 確認間隔は `?netcheck=秒` を URL に付けると、テスト用に短くできます（5〜59 秒）。長くすることはできません。

## ライセンス

- 本リポジトリのコード（`TeXUSB.html`, `engine/app.js`, `engine/core.js`）：MIT License
- 同梱ソフトウェアには、それぞれのライセンスが適用されます（詳細は `licenses/`）。
  - [BusyTeX](https://github.com/busytex/busytex)（XeTeX / pdfTeX / xdvipdfmx / BibTeX8 の WebAssembly ビルド）：リポジトリのコードは MIT。バイナリには TeX Live のコードが含まれ、そのライセンスに従います。
  - TeX Live 2022 と各 LaTeX パッケージ：各パッケージのライセンス（LPPL、GPL ほか）
  - IPAex フォント：IPA フォントライセンス v1.0
  - [CodeMirror 6](https://codemirror.net/)：MIT
  - [pdf.js](https://mozilla.github.io/pdf.js/)：Apache License 2.0

## 謝辞

TeX エンジンには [BusyTeX](https://github.com/busytex/busytex) を使っています。日本語組版には bxjscls、zxjatype、zxjafont、xeCJK を使っています。各プロジェクトの開発者の皆さまに感謝します。
