# Herdwarden

**Windows multi-CLI real-subscription scheduler**: quota-aware board routing, automatic cross-provider relay on limits, context-limit window handoffs, a Herdr write-guard gateway, exhaustion forecasts, and official provider status indicators.

![MIT License](https://img.shields.io/badge/License-MIT-green)
![Windows 10/11](https://img.shields.io/badge/Windows-10%20%7C%2011-0078D4)
![Node.js 24.2+](https://img.shields.io/badge/Node.js-24.2%2B-5FA04E)
[![GitHub Release](https://img.shields.io/github/v/release/Jiuhau/herdwarden)](https://github.com/Jiuhau/herdwarden/releases/latest)

[简体中文](README.md) | **English** | [日本語](README.ja.md)

![Quota dashboard](docs/images/quota.png)

<sub>Demo data. This view requires the optional [Agent Console](https://github.com/jiuhau/agent-console).</sub>

## Capabilities

| Capability | Description |
| --- | --- |
| Quota-aware board routing | Orders clients and accounts per task type on the dispatch board using live remaining quota. |
| Cross-provider limit relay | Automatically relays tasks to fallback accounts or providers when a limit or throttle is hit. |
| Context-limit window handoffs | Opens a fresh window and hands off work as context approaches its limit to keep long tasks moving. |
| Herdr write-guard gateway | Blocks guarded writes by default to prevent accidental pane closure, input or shutdown. |
| Exhaustion forecast & official status | Estimates time to exhaustion (or confirms a window lasts until reset) from the average usage of the last 24 hours and the current cycle, and polls public provider status pages to separate outages from local network issues. |

## Companion projects

| Repository | Description |
| --- | --- |
| [agent-console](https://github.com/jiuhau/agent-console) | Optional console with quota, workbench and dispatch views. |
| [herdwarden](https://github.com/jiuhau/herdwarden) | Herdr gateway, scheduling and window management. |
| [emuwarden](https://github.com/jiuhau/emuwarden) | Standalone utility for emulator activity indicators. |

## How it works

1. The gateway forwards queries and checks Herdr requests routed through the launcher against policy.
2. The scheduler assigns tasks using account settings and available quota, then returns results to the requesting window.
3. Window tools manage handoffs. Closing another window requires explicit user approval.

## Installation

### Requirements

Windows 10/11, Node.js 24.2+, upstream Herdr (tested with 0.9.5) and at least one supported client signed in. A clean Windows installation remains untested.

Background dispatch and packaging require Python 3.11+. Claude dispatch, window creation and quota checks require PowerShell 7. Building from source requires Git. Bash launch scripts require Git Bash.

### Quick one-line install (optional)

The bootstrap script downloads exclusively over HTTPS from `github.com/Jiuhau/herdwarden`, enforces SHA-256 verification, extracts the archive, and runs `scripts/install.mjs`. Preview with `-DryRun` first.

```powershell
# Preview without downloading or installing
& ([scriptblock]::Create((Invoke-RestMethod 'https://raw.githubusercontent.com/Jiuhau/herdwarden/main/scripts/bootstrap.ps1'))) -DryRun

# Install latest (or pass -Version v<version>)
& ([scriptblock]::Create((Invoke-RestMethod 'https://raw.githubusercontent.com/Jiuhau/herdwarden/main/scripts/bootstrap.ps1')))
```

### Download and verification

[Latest release](https://github.com/Jiuhau/herdwarden/releases/latest) · `herdwarden-<version>.zip`

Download the archive from the release page. Replace the placeholder with the actual version and run the following commands in the download directory. Compare the entire SHA-256 digest with the published value. Stop if it is missing or differs.

```powershell
$zip = '.\herdwarden-<version>.zip'
Get-FileHash -Algorithm SHA256 -LiteralPath $zip
```

After verification, extract and install the archive. Alternatively, install the program and views from the ZIP using the Agent Console plugin page.

```powershell
$dir = Join-Path $env:TEMP "herdwarden-setup-$(Get-Random)"
Expand-Archive -LiteralPath $zip -DestinationPath $dir
node "$dir\scripts\install.mjs"
```

- Default installation directory `%LOCALAPPDATA%\Programs\Herdwarden`
- Data directory `%LOCALAPPDATA%\Herdwarden`

Installation deploys files only. The setup wizard manages client configuration.

### Build from source

Build in PowerShell and use the resulting ZIP for the installation steps above.

```powershell
git clone https://github.com/jiuhau/herdwarden
Set-Location herdwarden
node scripts/pack.mjs
Get-ChildItem dist\herdwarden-*.zip
```

## Setup and validation

Preview dependencies, file changes and reversal steps before applying the configuration.

```powershell
$hm = "$env:LOCALAPPDATA\Programs\Herdwarden"
node $hm\bin\herdr-setup.mjs
node $hm\bin\herdr-setup.mjs --apply
```

Skip selected steps with the following option. `--skip entry,autostart`

| Step | Description |
| --- | --- |
| `accounts` | Register a default account and launcher per client, preserving existing settings. |
| `mcp` | Register the dispatch tool `agent_control` |
| `entry` | Prepend gateway launchers to the user PATH. |
| `integration` | Install Herdr status integration. `herdr integration install` |
| `autostart` | Register a logon task after the scheduler backend passes its checks. |

### Background dispatch

Install the third-party Paseo runtime from npm. The self-test takes roughly 10–20 minutes and uses mock clients without sending AI requests.

```powershell
node $hm\scheduler\install-paseo.mjs
node $hm\scheduler\check-paseo.mjs
node $hm\bin\herdr-setup.mjs --apply
Start-ScheduledTask -TaskName Agent-Scheduler-Autostart
```

For manual startup, skip autostart in the wizard and replace the last two lines with the following command.

```powershell
node $hm\scheduler\cli.mjs start
```

Start a client inside Herdr in a new terminal. Check eligible accounts with the tool method below and run diagnostics to verify dependencies and configuration.

- `agent_control` → `options`

```powershell
node $hm\scripts\doctor.mjs
```

### Account configuration

[`accounts.json`](docs/usage.md) · `dispatch`

Set dispatch policy in the account list. Automatic selection and rotation across accounts require consent per client.

- `auto` · Automatic selection
- `named` · Explicit selection only
- `off` · Dispatch disabled

Set the data path in the installation directory’s configuration file or override it temporarily with the environment variable.

Review the consent notice for each client before confirming or revoking consent.

```powershell
node $hm\bin\herdr-setup.mjs agree codex
node $hm\bin\herdr-setup.mjs agree codex --apply
node $hm\bin\herdr-setup.mjs revoke codex
```

`local.json` · `{ "home": "<path>" }` · `HERDWARDEN_HOME`

## Safety boundaries

- This independent, unofficial project has no affiliation with or endorsement from Herdr or AI providers. Upgrades may affect compatibility.
- The gateway prevents accidental operations. It provides no sandbox. Direct user actions, absolute paths, unconfigured windows (including dispatched windows by default) and unknown methods bypass protection. Use separate OS accounts or virtual machines for strong isolation.
- Guarded operations include session and pane management, input, focus, display settings, plugins, integrations, remote connections and Herdr startup, shutdown and updates. Queries and reporting an agent’s own status and name are allowed.
- Undocumented quota interfaces can change or fail. Account rotation, switching after hitting limits and unattended operation may breach provider terms and lead to throttling or suspension. Review current terms before use.
- The archive and generated launchers are unsigned.

### Data and privacy

- Herdwarden has no telemetry or automatic update checks. The workbench, handoffs and closure authorization read local session records. Task content and results are stored in the data directory. Gateway logs contain only methods, categories, target IDs and outcomes.
- Claude and Kimi quota checks use local credentials over direct HTTPS to their respective usage endpoints, ignoring proxy environment variables. Credentials are neither copied to storage nor printed. Clients manage their own network requests.
- Paseo installation removes bundled plugins and skills, disables remote relay and built-in quota checks, and verifies the settings at startup. Third-party code has not been fully audited.

## Supported clients

| Client | Launcher | Quota source | Automatic continuation by default |
| --- | --- | --- | --- |
| Claude Code | `claude` | Usage endpoint `api.anthropic.com` | On |
| Codex | `codex` | Client | On |
| Kimi Code | `kimi` | Usage endpoint `api.kimi.com` | Off |
| Antigravity CLI | `agy` | Client | On |
| Pi | `pi` | Login check (remaining quota unavailable) | On |

Available operations vary by client. Dispatch can proceed with unknown quota, but independent Claude windows require confirmed remaining quota. Tool messages and detailed guides are primarily in Chinese.

## Maintenance

For updates, run the new package’s installer and follow its prompts, or update through the plugin page. The installer supports checking, rollback and repair. `--check` · `--rollback` · `--repair`

Preview removal first. Active windows or background tasks block removal. Remove manual configuration separately. Data is retained by default. Data deletion is irreversible.

```powershell
node $hm\scripts\uninstall.mjs
node $hm\scripts\uninstall.mjs --apply
```

- `--stop-tools` · Stop dispatch tools in windows
- `--remove-data` · Delete data

## Documentation and license

[Usage and troubleshooting](docs/usage.md) · [Configuration](docs/设置文件.md) · [Development](docs/development.md) · [Console plugin](console-plugin/README.md) · [Installation guide](install.md)

[MIT License](LICENSE)
