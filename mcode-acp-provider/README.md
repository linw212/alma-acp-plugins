# MiniMax Code ACP Provider

An Alma plugin that manages **`mcode acp`** (MiniMax Code CLI) as a native Alma **`type: "acp"`** model provider (`mcode-acp`), preserving native ACP sessions, reasoning effort controls (`thinkingEffort`), model discovery, and live Token Plan quota & credit balance display.

## Prerequisites

1. Install MiniMax Code CLI (`@minimax-ai/code`).
2. Authenticate in a terminal (required for managed login / Token Plan quota):
   ```bash
   mcode login
   ```
3. Verify configured providers:
   ```bash
   mcode provider list
   ```

## Why This Plugin Uses `mcode-launcher.mjs`

MiniMax Code installs versioned releases under `~/.minimax-code/releases/<version>/` and points `~/.minimax-code/current` to the active version. Invoking `mcode.cmd` directly on Windows requires a shell wrapper and pins poorly to release upgrades.

`mcode-launcher.mjs` solves both cleanly:
- Dynamically resolves `~/.minimax-code/current` (and honors `install.json`'s `prefix` / `releasesDirectory`), so **`mcode update` upgrades are picked up automatically** without reconfiguring Alma.
- Runs `@minimax-ai/code/cli.js` directly in-process via `import()` with zero extra wrapper process and zero Windows `.cmd` quoting issues.
- Because `mcode acp` natively accepts Alma's ACP `initialize` payload without `clientInfo`, **no JSON-RPC bridge patching is needed**.

## Smart Model Auto-Enable Scope

`mcode acp` exposes all official `minimax/*` models plus any custom providers configured in `~/.minimax/config.yaml` (which can exceed 100 models). On initial sync (when no models or only fallback `"default"` are enabled), `autoEnableScope` keeps the chat model picker focused while leaving every discovered model available to toggle in **Settings → Providers**:

- `minimax-and-default` *(default)* — Official `minimax/*` models plus your active `defaultModel` from `config.yaml`.
- `minimax-only` — Only official `minimax/*` models.
- `all` — Every discovered model.

## Quota & Balance Display

Because Alma's built-in `/api/quotas` panel only aggregates native providers, this plugin provides its own UI:

- **Composer Status Bar (`mcode-acp-provider:quota`)** — Displays your 5-hour Token Plan remaining quota when subscribed (e.g. `MCode 5h: 剩余 82%`), or your account credit balance when not subscribed (e.g. `MCode 余额: 7,129.39`). Hovering shows a multiline breakdown (5h/week/video quotas, reset time, credit balance, auth mode, model source, default model, local session count); clicking opens the side panel and refreshes.
- **Side Panel (`mcode-acp-provider:quota-panel`)** — Shows Token Plan progress bars (5h, weekly, video) or subscription hint, the **Daily Check-in** 7-day cycle card (streak, `D1`–`D7` progress, **立即签到** button), highlighted credit balance KPI, account status metadata, and quick action buttons (**刷新额度**, **同步模型**, **检查登录**, **测试连接**).

## Daily Check-in

MiniMax Code includes a native 7-day cycle daily check-in reward system (Credits). This plugin integrates it directly:

- **One-click command (`mcode-acp-provider.checkin`)** & **Side Panel card** — Claims today's Credits and immediately refreshes your credit balance in the same runtime session.
- **Passive status sync** — Normal quota refreshes read the 7-day check-in panel (`GET /minimax-cloud/api/v1/signin/status`) so the panel and status bar tooltip stay up to date.
- **Auto daily check-in (`autoDailyCheckin`, default `true`)** — Automatically claims once per local calendar day on Alma startup and across day boundaries (deduplicated via local storage so restarts never spam notifications).

### How It Fetches Quota Safely

On each refresh, the plugin spawns a short-lived `quota-probe.mjs` helper that loads MiniMax Code's own runtime in `surface: "inspection"` mode, calls `getAccountStatus(undefined, { includeMembership: true, forceRefresh: true })`, emits a strictly sanitized JSON summary (no tokens, API keys, emails, or usernames), shuts down the runtime, and exits immediately. All CLI and quota operations run through a shared serial queue to avoid contention on `~/.minimax/auth/auth.lock`.

## Commands

Open the Command Palette (`Ctrl+K` / `Cmd+K`) and search for **MiniMax Code ACP**:

- **Sync MiniMax Code ACP Provider & Models** (`mcode-acp-provider.sync`) — Creates or updates the native ACP provider and discovers models & effort options.
- **Check MiniMax Code Login & Provider Status** (`mcode-acp-provider.authStatus`) — Runs `mcode provider list` (redacted) and probes `mcode acp` `/status`.
- **Test MiniMax Code ACP Connection** (`mcode-acp-provider.test`) — Verifies Alma can initialize a MiniMax Code ACP session.
- **Configure MiniMax Code ACP Options** (`mcode-acp-provider.configure`) — Quick-pick presets for PTC mode (`default` / `--ptc` / `--no-ptc`) and initial model auto-enable scope.
- **Remove MiniMax Code ACP Provider** (`mcode-acp-provider.remove`) — Deletes the managed provider from Alma (after confirmation).
- **Show MiniMax Code Quota & Balance** (`mcode-acp-provider.quota`) — Opens the quota & balance side panel and refreshes.
- **Refresh MiniMax Code Quota & Balance** (`mcode-acp-provider.refreshQuota`) — Refreshes quota & balance in the background (with a toast summary unless called with `{ silent: true }`).
- **MiniMax Code Daily Check-in** (`mcode-acp-provider.checkin`) — Claims today's MiniMax Code daily check-in Credits and refreshes account balance.

## Configuration

Available under **Settings → Plugins → MiniMax Code ACP Provider**:

| Key | Default | Description |
| --- | --- | --- |
| `providerId` | `mcode-acp` | Provider ID registered in Alma |
| `providerName` | `MiniMax Code (ACP)` | Display name in Alma Settings → Providers and model picker |
| `binaryPath` | `""` | Optional override path to `mcode` executable or `@minimax-ai/code/cli.js` |
| `profile` | `""` | Optional `--profile <name>` (`~/.minimax-<name>`), blank for `~/.minimax` |
| `ptcMode` | `default` | `default` (inherit `config.yaml`), `on` (`--ptc`), or `off` (`--no-ptc`) |
| `configPath` | `""` | Optional `--config <path>` passed to `mcode acp` |
| `autoSyncOnStartup` | `true` | Automatically ensure provider exists and refresh models on startup |
| `autoEnableNewModels` | `true` | Automatically enable discovered models on initial sync |
| `autoEnableScope` | `minimax-and-default` | Initial auto-enable filter (`minimax-and-default`, `minimax-only`, `all`) |
| `showQuotaStatusBar` | `true` | Show MiniMax Code quota / balance in the chat composer status bar |
| `quotaRefreshIntervalMinutes` | `10` | Auto-refresh interval in minutes (`0` to disable periodic refresh) |
| `autoDailyCheckin` | `true` | Automatically claim daily check-in Credits once per day on startup and across day boundaries |

> **Note:** Disabling or reloading this plugin does **not** delete the managed `mcode-acp` provider. Use the **Remove MiniMax Code ACP Provider** command if you want to remove it.

## Sharing via GitHub

Push this folder (`manifest.json`, `main.ts`, `mcode-launcher.mjs`, `quota-probe.mjs`, `README.md`) to a GitHub repository. Others can install it in Alma via **Settings → Plugins → Install → GitHub URL**.
