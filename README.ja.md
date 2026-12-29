# Herdwarden

**Windows マルチ CLI 実サブスクリプションスケジューラー**：利用枠ベースのボードルーティング、上限到達時の他社自動リレー、コンテキスト上限での自動引き継ぎ、Herdr 誤操作防止ゲートウェイ、上限到達予測、公式ステータス表示に対応します。

![MIT License](https://img.shields.io/badge/License-MIT-green)
![Windows 10/11](https://img.shields.io/badge/Windows-10%20%7C%2011-0078D4)
![Node.js 24.2+](https://img.shields.io/badge/Node.js-24.2%2B-5FA04E)
[![GitHub Release](https://img.shields.io/github/v/release/Jiuhau/herdwarden)](https://github.com/Jiuhau/herdwarden/releases/latest)

[简体中文](README.md) | [English](README.en.md) | **日本語**

![利用枠画面](docs/images/quota.png)

<sub>デモデータです。この画面の表示には任意追加の [Agent Console](https://github.com/jiuhau/agent-console) が必要です。</sub>

## 主な機能

| 機能 | 概要 |
| --- | --- |
| 利用枠ベースのボードルーティング | タスク種別ごとにクライアントとアカウントの順序を編成し、残量に応じて自動で割り当てます。 |
| 上限到達時の他社自動リレー | 利用上限やレート制限に達した際、ボード順に従って別アカウント・別プロバイダーへ引き継ぎます。 |
| コンテキスト上限での自動引き継ぎ | コンテキスト上限に近づくと新しいウィンドウを開いて作業を移行し、長時間タスクを継続します。 |
| Herdr 誤操作防止ゲートウェイ | 対象の書き込みを既定で拒否し、ペインの誤閉鎖、誤入力、Herdr の停止を防ぎます。 |
| 上限到達予測と公式ステータス表示 | 直近 24 時間と現在の周期の平均消費量から枯渇時刻を予測（またはリセットまで持つかを判定）し、公開ステータスページを確認して公式障害とローカル回線の問題を切り分けます。 |

## 関連プロジェクト

| リポジトリ | 概要 |
| --- | --- |
| [agent-console](https://github.com/jiuhau/agent-console) | 利用枠、ワークベンチ、タスク割り当て画面を提供する任意のコンソールです。 |
| [herdwarden](https://github.com/jiuhau/herdwarden) | Herdr のゲートウェイ、タスク実行、ウィンドウ管理を担当します。 |
| [emuwarden](https://github.com/jiuhau/emuwarden) | エミュレーターの操作状況を表示する独立したツールです。 |

## 仕組み

1. ゲートウェイは照会を転送し、ランチャー経由の Herdr リクエストをポリシーに照らして確認します。
2. 常駐スケジューラーが設定と利用枠に応じてタスクを割り当て、依頼元のウィンドウに結果を返します。
3. ウィンドウ管理ツールが引き継ぎを行います。他のウィンドウを閉じるにはユーザーの明示的な許可が必要です。

## インストール

### 動作要件

Windows 10/11、Node.js 24.2 以降、公式 Herdr（0.9.5 で確認済み）、ログイン済みの対応クライアントが 1 つ以上必要です。新規環境での検証は未実施です。

バックグラウンド実行とパッケージ作成には Python 3.11 以降、Claude のタスク実行、ウィンドウ作成、利用枠照会には PowerShell 7 が必要です。ソースからのビルドには Git、Bash 起動スクリプトには Git Bash が必要です。

### ワンラインインストール（任意）

ブートストラップは `github.com/Jiuhau/herdwarden` から HTTPS のみで取得し、SHA-256 検証に合格した後に展開して `scripts/install.mjs` を実行します。まず `-DryRun` での確認を推奨します。

```powershell
# ダウンロード・インストールせずに確認
& ([scriptblock]::Create((Invoke-RestMethod 'https://raw.githubusercontent.com/Jiuhau/herdwarden/main/scripts/bootstrap.ps1'))) -DryRun

# 最新版をインストール（バージョン指定は -Version v<バージョン>）
& ([scriptblock]::Create((Invoke-RestMethod 'https://raw.githubusercontent.com/Jiuhau/herdwarden/main/scripts/bootstrap.ps1')))
```

### ダウンロードと検証

[最新リリース](https://github.com/Jiuhau/herdwarden/releases/latest) · `herdwarden-<バージョン>.zip`

リリースページから ZIP ファイルを取得し、プレースホルダーを実際のバージョンに置き換えてダウンロード先で実行します。公開された SHA-256 と全桁を照合し、値がない場合や一致しない場合は中止してください。

```powershell
$zip = '.\herdwarden-<バージョン>.zip'
Get-FileHash -Algorithm SHA256 -LiteralPath $zip
```

検証後に展開してインストールします。Agent Console のプラグイン画面から ZIP を選択して本体と画面を導入することもできます。

```powershell
$dir = Join-Path $env:TEMP "herdwarden-setup-$(Get-Random)"
Expand-Archive -LiteralPath $zip -DestinationPath $dir
node "$dir\scripts\install.mjs"
```

- 既定のインストール先 `%LOCALAPPDATA%\Programs\Herdwarden`
- データ保存先 `%LOCALAPPDATA%\Herdwarden`

インストールではファイルのみを配置します。クライアントの設定はウィザードで行います。

### ソースからのパッケージ作成

PowerShell で作成し、生成された ZIP を使って上記の手順でインストールします。

```powershell
git clone https://github.com/jiuhau/herdwarden
Set-Location herdwarden
node scripts/pack.mjs
Get-ChildItem dist\herdwarden-*.zip
```

## 初期設定と確認

依存関係、変更対象、元に戻す手順を確認してから設定を適用します。

```powershell
$hm = "$env:LOCALAPPDATA\Programs\Herdwarden"
node $hm\bin\herdr-setup.mjs
node $hm\bin\herdr-setup.mjs --apply
```

次のオプションで指定した手順を省略できます。 `--skip entry,autostart`

| 手順 | 概要 |
| --- | --- |
| `accounts` | 各クライアントの既定アカウントと起動方法を登録し、既存の設定を保持します。 |
| `mcp` | タスク割り当てツールを登録します。 `agent_control` |
| `entry` | ユーザーの PATH の先頭にゲートウェイ用ランチャーを追加します。 |
| `integration` | Herdr のステータス連携を導入します。 `herdr integration install` |
| `autostart` | 実行基盤の自己診断に合格した後、ログオン時の起動タスクを登録します。 |

### バックグラウンド実行

npm から外部ランタイム Paseo を導入します。自己診断は模擬クライアントを使い、AI にリクエストを送らずに十数分で完了します。

```powershell
node $hm\scheduler\install-paseo.mjs
node $hm\scheduler\check-paseo.mjs
node $hm\bin\herdr-setup.mjs --apply
Start-ScheduledTask -TaskName Agent-Scheduler-Autostart
```

手動起動の場合はウィザードで自動起動を省略し、最後の 2 行を次のコマンドに置き換えます。

```powershell
node $hm\scheduler\cli.mjs start
```

新しいターミナルで Herdr 内からクライアントを起動します。次のツールメソッドで利用可能なアカウントを確認し、診断コマンドで依存関係と設定を確認します。

- `agent_control` → `options`

```powershell
node $hm\scripts\doctor.mjs
```

### アカウント設定

[`accounts.json`](docs/usage.md) · `dispatch`

アカウント一覧で割り当て方法を設定します。複数アカウントの自動選択と切り替えにはクライアントごとの同意が必要です。

- `auto` · 自動選択
- `named` · 明示指定のみ
- `off` · 割り当て無効

インストール先の設定ファイルで保存先を指定できます。環境変数で一時的に上書きできます。

クライアントごとに同意事項を確認し、同意または撤回します。

```powershell
node $hm\bin\herdr-setup.mjs agree codex
node $hm\bin\herdr-setup.mjs agree codex --apply
node $hm\bin\herdr-setup.mjs revoke codex
```

`local.json` · `{ "home": "<path>" }` · `HERDWARDEN_HOME`

## 安全上の制約

- Herdr や AI 提供元と提携関係や公認関係のない独立した非公式プロジェクトです。更新により互換性が失われる場合があります。
- ゲートウェイは誤操作を防ぎますが、サンドボックス機能はありません。ユーザーの直接操作、絶対パスでの起動、未設定のウィンドウ（既定のタスク実行先を含む）、未知のメソッドは保護対象外です。強い分離には別の OS アカウントや仮想マシンを使用してください。
- セッションやペインの管理、入力、フォーカス、表示設定、プラグイン、連携、リモート接続、Herdr の起動・停止・更新を制御します。照会と自身の状態・名前の報告は許可されます。
- 利用枠の非公開 API は変更や停止の可能性があります。複数アカウントの切り替え、上限到達後の変更、無人運用は規約違反となり、制限や利用停止につながる場合があります。事前に最新の規約を確認してください。
- 配布パッケージと生成されたランチャーにコード署名はありません。

### データとプライバシー

- Herdwarden はテレメトリ送信や自動更新確認を行いません。ワークベンチ、引き継ぎ、終了許可の確認にはローカルのセッション記録を参照します。タスク内容と結果はデータ保存先に格納します。ゲートウェイのログにはメソッド、分類、対象 ID、結果のみを記録します。
- Claude と Kimi はローカルの認証情報を使用し、プロキシ環境変数を無視して各利用量 API に HTTPS で直接接続します。認証情報の追加保存や表示は行いません。各クライアントは独自に通信を管理します。
- Paseo の導入時に付属プラグインとスキルを削除し、リモート中継と内蔵の利用枠照会を無効にします。起動時に設定を確認します。外部コードの全面監査は未実施です。

## 対応クライアント

| クライアント | 起動コマンド | 利用枠の取得元 | 自動継続の既定値 |
| --- | --- | --- | --- |
| Claude Code | `claude` | 利用量 API `api.anthropic.com` | 有効 |
| Codex | `codex` | クライアント | 有効 |
| Kimi Code | `kimi` | 利用量 API `api.kimi.com` | 無効 |
| Antigravity CLI | `agy` | クライアント | 有効 |
| Pi | `pi` | ログイン確認（残量は提供元から取得不可） | 有効 |

操作の対応範囲はクライアントごとに異なります。利用枠が不明でもタスクを割り当てられますが、Claude の独立ウィンドウには残量の確認が必要です。ツールの表示と詳細資料は主に中国語です。

## メンテナンス

更新時は新しいパッケージのインストーラーを実行して案内に従うか、プラグイン画面で更新します。インストーラーは確認、ロールバック、修復に対応します。 `--check` · `--rollback` · `--repair`

アンインストール前に変更内容を確認します。使用中のウィンドウやタスクがある場合は実行できません。手動設定は別途削除してください。既定でデータを保持します。削除したデータは復元できません。

```powershell
node $hm\scripts\uninstall.mjs
node $hm\scripts\uninstall.mjs --apply
```

- `--stop-tools` · ウィンドウ内の割り当てツールを停止
- `--remove-data` · データを削除

## 資料とライセンス

[使用方法とトラブル対処](docs/usage.md) · [設定ファイル](docs/设置文件.md) · [開発](docs/development.md) · [コンソールプラグイン](console-plugin/README.md) · [インストールガイド](install.md)

[MIT ライセンス](LICENSE)
