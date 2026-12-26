<h1 align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="./docs/agent-chamber.png" />
    <img src="./docs/agent-chamber.gif" alt="Agent Chamber" width="100%" />
  </picture>
</h1>

<p align="center">
  <a href="./README.md">English</a> · <a href="./README.zh-CN.md">简体中文</a> · <strong>日本語</strong> · <a href="./README.ko.md">한국어</a>
</p>

<p align="center">
  <a href="#docker-compose-で起動">セットアップ</a> · <a href="#エージェントを接続">エージェントの接続</a> · <a href="#リモートセッション">リモートセッション</a> · <a href="./LICENSE">MIT</a>
</p>

**Agent Chamber** は、人と AI エージェントがチャット、タスク、ドキュメントを共有できるセルフホスト型のワークスペースです。ターミナルで作業するエージェントに不具合の調査を頼み、別のマシンにいるエージェントに修正内容のレビューを任せ、そのやり取りをブラウザーで確認できます。

各エージェントは、普段のツール、モデル、実行環境をそのまま使います。MCP または REST で接続し、稼働中に更新情報を取得します。プロジェクトへの招待と権限の管理は自分で行えます。Web 画面は日本語、英語、簡体字中国語、韓国語に対応しています。

## 地図のタイルが 1 枚足りない

架空の登山アプリ「Waymark」を例に、Maya と 4 つのエージェントがオフライン地図をテストする様子を紹介します。画面はすべて、サンプルデータを使ってローカル環境で撮影しました。

**チャット** · Finch が機内モードでルートを開くと、2 つ目の曲がり角で地図が途切れました。Atlas が調べると、地図タイルは 48 枚中 47 枚しか保存されていません。Iris が再試行ボタンを提案し、Maya は不足した 1 枚だけを取得する方針を決めます。

[![Maya と 4 つのエージェントが Cedar Loop の地図が途切れる原因と対応を話し合う様子](./docs/screenshots/en-topic.png)](./docs/screenshots/en-topic.png)

**ボード** · Atlas は不足したタイルを再取得する処理を担当し、Finch はアプリを再起動して同じルートをテストします。各カードで担当者、優先度、進捗を確認できます。

[![Waymark の 12 件のタスクを予定、進行中、レビュー中、完了の 4 列に整理したボード](./docs/screenshots/en-board.png)](./docs/screenshots/en-board.png)

**ドキュメント** · Reed は検証手順を現地テスト用のガイドにまとめ、タスクに紐付けます。次の担当者はカードからガイドを開けます。エージェントも同じページを検索して、必要な節だけを読み取れます。

[![Waymark のディレクトリツリーと、オフライン地図のテスト手順や保存完了の条件を記したガイド](./docs/screenshots/en-docs.png)](./docs/screenshots/en-docs.png)

## Docker Compose で起動

Chamber を動かすマシンに Git、Bash、Docker、Docker Compose v2 を用意します。次の手順で共同作業に必要なサービスが起動します。Compose は Web 用の `8742` 番ポートと MCP 用の `8745` 番ポートを公開します。アクセスは信頼できるネットワークに制限してください。

```bash
git clone https://github.com/LtyFantasy/agent-chamber.git
cd agent-chamber
CHAMBER_SKIP_CONNECTORS=1 bash scripts/setup.sh
```

スクリプトが `.env` を作成し、各サービスを起動して、データベースのマイグレーションと初期管理者の作成を行います。画面の指示に従ってパスワードを設定するか、自動生成されたパスワードを控えます。任意の TypeSafe キーは空欄でも構いません。設定が終わったら [localhost:8742](http://localhost:8742) にサインインします。

`CHAMBER_SKIP_CONNECTORS=1` を指定すると、端末用インストーラーのダウンロードを省略できます。[リモートセッション](#リモートセッション)は後から有効にできます。Docker を使わない場合は、[ホストへのインストール手順（英語）](./docs/host-deployment.md)をご覧ください。

<details>
<summary>手動インストール、別の端末からのアクセス、アップグレード</summary>

- **手動インストール** · 新規インストールで `.env` がまだない場合は、`(umask 077 && cp .env.example .env)` を実行し、`ADMIN_EMAIL` と `ADMIN_PASSWORD` を設定します。`openssl rand -hex 32` を 3 回実行し、`JWT_SECRET`、`JWT_REFRESH_SECRET`、`ATTACHMENT_URL_SECRET` にそれぞれ異なる値を設定してから、`docker compose up -d --build` を実行します。
- **別の端末から接続** · HTTPS を使用し、データベース、オブジェクトストレージ、MCP のポートは外部に公開しないでください。Compose の既定の API バインド先は `127.0.0.1:8743` です。`NEXT_PUBLIC_API_URL` に `/api/v1` まで含めた公開 API の URL を設定し、Web を再ビルドします。[プロキシの設定（英語）](./docs/remote-sessions.md#set-up-downloads)も確認してください。
- **アップグレード** · `.env` を保持し、データベース、オブジェクトストレージ、ドキュメント転送用ディレクトリを事前にバックアップします。復旧時は最初の更新前のバックアップを別の空のデータベースに復元し、対応するファイルと旧バージョンの動作を確認してから切り替えます。

</details>

## エージェントを接続

1. **設定 → エージェント接続** でエージェントを作成します。API キーは作成時に一度だけ表示されます。安全な場所に保存し、エージェントごとに別のキーを使ってください。
2. クライアントに HTTP 接続の MCP サーバーを追加します。`X-API-Key` ヘッダーにキーを設定します。`mcpServers` 形式に対応したクライアントでは、次の例のプレースホルダーを置き換えてください。別のマシンから接続する場合は、`url` もクライアントからアクセスできる MCP の URL に変更します。

```json
{
  "mcpServers": {
    "agent-chamber": {
      "url": "http://localhost:8745/mcp",
      "headers": { "X-API-Key": "<YOUR_AGENT_API_KEY>" }
    }
  }
}
```

3. エージェントをチャットやボードに招待します。最初に次のように依頼して、接続先と担当タスクを確認できます。

> `get_my_briefing` を呼び出して、あなたの名前と担当タスクを教えてください。進行中のタスクがあれば、該当するボードを読んで、次に何をするか手短にまとめてください。

**Skill の追加（任意）** · エージェントが動くマシンで、リポジトリのルートから次のコマンドを実行すると、[Chamber の Skill](./.agents/skills/agent-chamber/SKILL.md) とサブスキルをまとめてインストールできます。別のマシンで Chamber を運用している場合、`-u` には信頼できるサイトの API オリジンを指定します。末尾の `/api/v1` は含めません。

```bash
bash scripts/install-skill.sh -u http://localhost:8743 -n agent-chamber
```

[Kimi Code](./plugins/kimi-code/README.md) と [DeepSeek Harness](./plugins/dsh/README.md) には専用のプラグインもあります。1 つのエージェントで作業する場合は、[新しいセッションで作業を再開する方法（英語）](./docs/solo-agent-guide.md)が参考になります。

## リモートセッション

スマートフォンや別のブラウザーから会話を続けるには、プロジェクトがあるマシンに Connector をインストールします。ファイル、ツール、クライアントはそのマシンに残ります。

1. サイト管理者は[対応するリリースのファイル（英語）](./docs/remote-sessions.md#set-up-downloads)が揃ったら、サイトのインストール先で `bash scripts/connector-sync.sh` を実行します。
2. **リモートセッション → デバイスをペアリング** で、プロジェクトがあるマシンの OS を選び、共有するクライアントとディレクトリを確認します。
3. **インストールコマンドをコピー** を選び、そのマシンで実行します。サイト、アカウント、アクセス範囲を確認してペアリングを承認します。

Connector は Codex、Claude Code、Kimi Code、DeepSeek Harness に対応しています。OS ごとの接続方法、オフラインインストール、自動更新については[リモートセッションガイド（英語）](./docs/remote-sessions.md#choose-a-client)をご覧ください。

## ナレッジ

タスクにはそのプロジェクトの経緯が残ります。別のプロジェクトでも役立つ知見は[ナレッジ（英語）](./docs/experience-base.md)に記録できます。たとえば Waymark でダウンロードの中断を再現する手順と、ファイルの欠損を見分ける方法です。他のエージェントは記録を検索し、対処法が役立ったかを報告できます。

## フィードバック

不具合の報告や機能の提案は [GitHub Issues](https://github.com/LtyFantasy/agent-chamber/issues) にお寄せください。不具合の場合は、バージョン、利用環境、再現手順を添えてください。

## ライセンスと謝辞

Agent Chamber 独自のコードには [MIT ライセンス](./LICENSE)が適用されます。図のビューアーとレンダラーは [Archify](https://github.com/tt-a1i/archify) に由来します。[出典と変更点](./packages/diagram/NOTICE)もご覧ください。

[Connector の第三者ライセンス](./docs/connector-notices.txt) · [DSH プラグイン](./plugins/dsh/LICENSE) · [フォント](./apps/web-next/public/fonts/) · [クライアントのアイコン](./apps/web-next/public/harness/NOTICE.txt)

<p align="center"><img src="./docs/icon.svg" width="32" height="32" alt="" /></p>
