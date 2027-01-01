# trae-acp-provider

Alma ACP provider plugin for [TRAE CLI](https://www.trae.ai) (`traecli` / `traex`, `TRAE CLI 0.228.0`). It registers `traecli acp serve` as a native ACP model provider in Alma, keeps models and reasoning-effort levels in sync, and reads the account's Credits balance / plan from TRAE CLI's local app-server.

## Features

- **Auto provider sync**: creates/updates the `trae-acp` provider (`TRAE CLI (ACP)`) in Alma, launching TRAE CLI through the bundled zero-dependency launcher (`trae-launcher.mjs`).
- **Model & reasoning-effort discovery**: calls Alma's `/api/providers/:id/models/fetch` (which runs `traecli acp serve` `initialize` + `session/new`) so every model and its `acpEffortLevels` (e.g. `low/high/xhigh`) are captured automatically. On first sync all discovered models are enabled (toggle with `autoEnableNewModels`).
- **Login & Credits check**: spawns `traecli app-server --listen stdio://` locally and calls `account/read` + `account/rateLimits/read` to obtain login state, account kind, Credits balance, personal/agent plan and any rate-limit windows. ACP `session/new` confirms the server is ready.
- **Quota hub integration**: registers `trae-acp-provider.refreshQuota` (plus `sync` / `authStatus` / `test`), so `acp-quota-hub` discovers and renders a "TRAE CLI" card automatically.
- **No daily check-in**: TRAE CLI does not ship a daily check-in / claim endpoint, so no `checkin` command is registered.

## Files

- `manifest.json` — plugin metadata, commands, settings
- `main.ts` — plugin entry (commands, status bar, side panel)
- `trae-launcher.mjs` — zero-dependency launcher that locates `traex` / `traecli` and runs it with forwarded args

## Commands

| Command | Description |
| --- | --- |
| `Sync TRAE ACP Provider & Models` | Create/update `trae-acp` provider and discover models + effort levels |
| `Check TRAE Login Status` | app-server `account/read` + `account/rateLimits/read` + ACP `session/new` probe |
| `Test TRAE ACP Connection` | Calls Alma `/api/providers/trae-acp/test` |
| `Configure TRAE ACP Options` | Quick-pick for permission mode / model auto-enable |
| `Remove TRAE ACP Provider` | Deletes the managed provider from Alma |
| `Show TRAE Login & Credits` | Opens the side panel and refreshes |
| `Refresh TRAE Login & Credits` | Refreshes login state + Credits/plan snapshot |

## Settings

| Key | Default | Description |
| --- | --- | --- |
| `providerId` | `trae-acp` | Provider ID registered in Alma |
| `providerName` | `TRAE CLI (ACP)` | Display name in Settings → Providers / model picker |
| `binaryPath` | (auto) | Optional override: path to `traex` / `traex.exe` / `traecli` / install dir |
| `permissionMode` | `auto` | Passed as `-c permission_mode=<mode>` (`auto` / `default` / `plan` / `bypass_permissions`) |
| `autoSyncOnStartup` | `true` | Ensure provider exists and refresh models on Alma startup |
| `autoEnableNewModels` | `true` | Enable all discovered models when none (or only `default`) are enabled |
| `showQuotaStatusBar` | `true` | Show login status + Credits balance in the composer status bar (turn off when using `acp-quota-hub`) |
| `quotaRefreshIntervalMinutes` | `10` | Periodic refresh interval in minutes (`0` disables) |

## Requirements

- Alma ≥ 0.4 with plugin support
- Node.js ≥ 18.20.8 on PATH
- TRAE CLI installed via the official installer (Windows default: `%LOCALAPPDATA%\Programs\TraeCLI\bin\traex.exe`; macOS/Linux: `traecli` on PATH) and logged in (`traecli login`)

## Install

### Option A — Alma URL install

Alma → **Settings → Plugins → Install → URL**:

```text
https://github.com/linw212/alma-acp-plugins/tree/main/trae-acp-provider
```

### Option B — installer script

```powershell
# Windows
.\install.ps1 -Plugins trae-acp-provider -Sync
```

```bash
# macOS / Linux
bash ./install.sh --plugins trae-acp-provider --sync
```

### Option C — manual copy

Copy this folder to `~/.config/alma/plugins/trae-acp-provider/` (Windows: `%USERPROFILE%\.config\alma\plugins\trae-acp-provider\`), then run **Refresh** and enable the plugin in Alma → Settings → Plugins.

## Notes

- `permissionMode` / `binaryPath` changes automatically re-run sync so the provider `acpArgs` stay up to date.
- Changing the provider's `acpCommand` / `acpArgs` does not invalidate Alma's 10-minute per-thread ACP session cache; start a new chat (or restart Alma) to pick up new launch args.
- Credits balance and plan come from TRAE CLI's local app-server (`account/rateLimits/read`); `rateLimits` credits are reported exactly as returned by the CLI (e.g. `1950`).
