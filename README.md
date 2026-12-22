# YeastFactory Mobile Catalog PWA (Zero-Data Viewer)

このフォルダ（`mobile-pwa/`）は、研究データを一切含まない**スマホ専用の空カタログビューア（PWA）**です。
本体の `YeastFactory1.0.xx`（Private リポジトリ）とは `.gitignore` で分離されており、このフォルダ単体で別リポジトリとして GitHub Pages に無料公開できます。

## セキュリティ仕様
- リポジトリ内には HTML / CSS / JS の画面コードのみが含まれ、**遺伝子データ・塩基配列は 0 件**です。
- PC 側 YeastFactory の「スマホ同期 (QR)」が出力する QR コードにも**塩基配列（ATCG...）は一切含まれず**、`p + イニシャル + 番号`・遺伝子名・プライマーID・Tm・構成パーツID のみが圧縮されてスマホ本体内に保存されます。

## 別リポジトリでの GitHub Pages 公開手順（初回のみ・約2分）

1. GitHub で新しい空のリポジトリ（例: `yf-catalog`、GitHub 無料プランで Pages を使う場合は Public）を作成します。
2. この `mobile-pwa` フォルダ内で以下を実行します：
   ```powershell
   cd mobile-pwa
   git init
   git add .
   git commit -m "Initial mobile catalog PWA"
   git branch -M main
   git remote add origin https://github.com/<あなたのユーザー名>/<新リポジトリ名>.git
   git push -u origin main
   ```
3. GitHub リポジトリの **Settings → Pages → Build and deployment** で `Deploy from a branch`（`main` / `/(root)`）を選んで保存します。
4. 発行された URL（`https://<ユーザー名>.github.io/<新リポジトリ名>/`）をスマホで開いて**「ホーム画面に追加」**し、同じ URL を PC 側 YeastFactory の「スマホ PWA の公開 URL」欄に一度入力しておくと、以降はスマホの**標準カメラで QR をかざすだけ**で自動起動・同期されます。

## キャッシュ消去対策（3重の永続化）
1. **PWA 永続ストレージ (`IndexedDB` + `navigator.storage.persist()`)**: 通常起動時にオフラインで即座に表示されます。
2. **「ファイル」アプリへの実ファイル保存 (`.json`)**: 右上の保存アイコンから iPhone の「ファイル」や Android の内部ストレージに実ファイルとしてバックアップ・復元でき、ブラウザのキャッシュ全消去の影響を一切受けません。
3. **ブックマークURL保存 (`#bk=...`)**: 圧縮データを埋め込んだURLをブラウザのブックマーク自体に保存できます。

## データ更新の仕組み（ユーザー単位の全件置き換え）
- PC 側の QR は、指定したイニシャルのカタログ**全件のスナップショット**です（差分ではありません）。
- スマホで読み込むと、**そのイニシャルのタブだけが丸ごと置き換わり**、他の人のタブはそのまま残ります。
- 保管メモ（Box 2 - A5 など）は `イニシャル::pID` 単位で端末内に別保存されているため、更新しても消えません。
- PC 側で削除・名前変更したプラスミドも、次回の読み込みで正しく反映されます。

## 規定イニシャル
- 右上の保存アイコン →「自分のイニシャル（規定）」で設定します（最初の QR 読込時にはそのイニシャルが自動で設定されます）。
- 規定イニシャルのタブは ★ 付きで先頭に並び、起動時にそのタブが開きます。QR にイニシャル情報が無い場合もこのイニシャルで取り込まれます。
