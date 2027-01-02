# grok-acp-provider

Alma ACP provider plugin for [xAI Grok CLI](https://x.ai/cli) (`grok`, "Grok Build TUI", `Grok CLI 1.0.122`). It registers `grok agent stdio` as a native ACP model provider in Alma, keeps models and reasoning-effort levels in sync, and summarizes local session usage (tokens & cost) from `~/.grok/sessions/**/usage.json`.

## Features

- **Auto provider sync**: creates/updates the `grok-acp` provider (`Grok CLI (ACP)`) in Alma, launching Grok CLI through the bundled zero-dependency launcher (`grok-launcher.mjs`).
- **Model & reasoning-effort discovery**: calls Alma's `/api/providers/:id/models/fetch` (which runs `grok agent stdio` `initialize` + `session/new`) so every model and its `acpEffortLevels` (e.g. `grok-4.7` → `low/high/medium/xhigh`) are captured automatically. On first sync all discovered models are enabled (toggle with `autoEnableNewModels`).
- **Login & plan check**: probes `grok agent stdio` (`initialize` + `session/new`) and reads the `_x.ai/settings/update` notification (`subscription_tier_display`, e.g. `Free`; `allow_access`). Also inspects `~/.grok/auth.json` expiry (never the token itself) to warn about expired cached credentials.
- **Local usage summary**: aggregates `~/.grok/sessions/**/usage.json` session records into today / last 7 days / all-time tokens, cost (USD, from `costUsdTicks / 1e9`) and model calls, shown in the composer status bar, the side panel, and the `acp-quota-hub` panel.
- **Plan quota note**: Grok CLI's `grok usage --json` (plan limits) is only available on the daemon route in this build; on the shell route it prints ``can't show your plan's usage here yet. Run /usage inside grok instead.`` So the plugin reports local usage and points you to `/usage` inside the Grok TUI for remaining plan limits.
- **No daily check-in**: Grok CLI does not ship a daily check-in / claim command, so no `checkin` command is registered.
- **Quota hub integration**: registers `grok-acp-provider.refreshQuota` (plus `sync` / `authStatus` / `test`), so `acp-quota-hub` discovers and renders a "Grok CLI" card automatically.

## Files

- `manifest.json` — plugin metadata, commands, settings
- `main.ts` — plugin entry (commands, status bar, side panel)
- `grok-launcher.mjs` — zero-dependency launcher that locates `grok` / `grok.exe` and runs it with forwarded args

## Commands

| Command | Description |
| --- | --- |
| `Sync Grok ACP Provider & Models` | Create/update `grok-acp` provider and discover models + effort levels |
| `Check Grok Login Status` | `grok agent stdio` `initialize` + `session/new` probe + auth cache check |
| `Test Grok ACP Connection` | Calls Alma `/api/providers/grok-acp/test` |
| `Configure Grok ACP Options` | Quick-pick for permission mode / model auto-enable |
| `Remove Grok ACP Provider` | Deletes the managed provider from Alma |
| `Show Grok Login & Usage` | Opens the side panel and refreshes |
| `Refresh Grok Login & Usage` | Refreshes login state, plan tier + local usage snapshot |

## Settings

| Key | Default | Description |
| --- | --- | --- |
| `providerId` | `grok-acp` | Provider ID registered in Alma |
| `providerName` | `Grok CLI (ACP)` | Display name in Settings → Providers / model picker |
| `binaryPath` | (auto) | Optional override: path to `grok` / `grok.exe` / install dir |
| `permissionMode` | `auto` | Passed to `grok --permission-mode <mode> agent stdio` (`auto` / `default` / `acceptEdits` / `dontAsk` / `bypassPermissions` / `plan`; `config` omits the flag and inherits `~/.grok/config.toml`) |
| `autoSyncOnStartup` | `true` | Ensure provider exists and refresh models on Alma startup |
| `autoEnableNewModels` | `true` | Enable all discovered models when none (or only `default`) are enabled |
| `showQuotaStatusBar` | `true` | Show login status + today's usage in the composer status bar (turn off when using `acp-quota-hub`) |
| `quotaRefreshIntervalMinutes` | `10` | Periodic refresh interval in minutes (`0` disables) |

## Requirements

- Alma ≥ 0.4 with plugin support
- Node.js ≥ 18.20.8 on PATH
- Grok CLI installed via the official installer (`curl -fsSL https://x.ai/cli/install.sh | bash`; Windows default `%USERPROFILE%\.grok\bin\grok.exe`) and logged in (`grok login`)

## Install

### Option A — Alma URL install

Alma → **Settings → Plugins → Install → URL**:

```text
https://github.com/linw212/alma-acp-plugins/tree/main/grok-acp-provider
```

### Option B — installer script

```powershell
# Windows
.\install.ps1 -Plugins grok-acp-provider -Sync
```

```bash
# macOS / Linux
bash ./install.sh --plugins grok-acp-provider --sync
```

### Option C — manual copy

Copy this folder to `~/.config/alma/plugins/grok-acp-provider/` (Windows: `%USERPROFILE%\.config\alma\plugins\grok-acp-provider\`), then run **Refresh** and enable the plugin in Alma → Settings → Plugins.

## Notes

- `permissionMode` / `binaryPath` changes automatically re-run sync so the provider `acpArgs` stay up to date; they also trigger a quota refresh.
- Changing the provider's `acpCommand` / `acpArgs` does not invalidate Alma's 10-minute per-thread ACP session cache; start a new chat (or restart Alma) to pick up new launch args.
- Usage numbers come from local Grok session records (`~/.grok/sessions/**/usage.json`), so they reflect calls recorded on this machine only.
- Plan-level remaining quota / rate-limit windows are not exposed by `grok usage --json` on the shell route; run `/usage` inside the Grok TUI to see them.
