# そろばんオンラインバトル（試作品）

## 起動方法
1. Node.js 18以降を用意
2. このフォルダで `npm install`
3. `npm start`
4. ブラウザで `http://localhost:3000` を開く

## Renderへの公開
- New Web ServiceでGitHubリポジトリを接続
- Runtime: Node
- Build Command: `npm install`
- Start Command: `npm start`
- Renderが設定するPORT環境変数を利用します

このプロジェクトは学習・動作確認用の初期試作品です。公開前に保護者と確認し、認証・不正対策・入力検証・通信切断時の処理などを追加してください。
