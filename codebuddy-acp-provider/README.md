# codebuddy-acp-provider

Alma ACP provider plugin for [Tencent CodeBuddy Code](https://www.codebuddy.cn) CLI (`@tencent-ai/codebuddy-code`, commands `codebuddy` / `codebuddy-code` / `cbc`). It registers `codebuddy --acp` as a native ACP model provider in Alma and keeps models and reasoning-effort levels in sync.

## Features

- **Auto provider sync**: creates/updates the `codebuddy-acp` provider (`CodeBuddy Code (ACP)`) in Alma, launching the native CLI through the bundled zero-dependency launcher (`codebuddy-launcher.mjs`).
- **Model & reasoning-effort discovery**: calls Alma's `/api/providers/:id/models/fetch` (which runs `codebuddy --acp` `initialize` + `session/new`) so every model's `acpEffortLevels` (e.g. `high`, or `low/medium/high/xhigh/max`) and `Deep Thinking` (`thought_level`) levels are captured automatically. On first sync all discovered models are enabled (toggle with `autoEnableNewModels`).
- **Login check**: probes the embedded Agent Harness (`harness/bin/agent-harness-node.mjs --acp-version v1` → `auth/status`) for `authenticated` / `unauthenticated`, and confirms ACP `session/new` readiness.
- **Local usage summary**: aggregates `~/.codebuddy/projects/**/*.jsonl` session records into today / last 7 days / all-time credits and tokens, shown in the composer status bar, the side panel, and the `acp-quota-hub` panel.
- **No daily check-in**: CodeBuddy Code CLI does not ship a daily check-in / claim endpoint in v2.192.0, so no `checkin` command is registered.
- **Quota hub integration**: registers `codebuddy-acp-provider.refreshQuota` (plus `sync` / `authStatus` / `test`), so `acp-quota-hub` discovers and renders a "CodeBuddy Code" card automatically.

## Files

- `manifest.json` — plugin metadata, commands, settings
- `main.ts` — plugin entry (commands, status bar, side panel)
- `codebuddy-launcher.mjs` — zero-dependency launcher that locates `@tencent-ai/codebuddy-code` and runs `bin/codebuddy` with forwarded args

## Commands

| Command | Description |
| --- | --- |
| `Sync CodeBuddy ACP Provider & Models` | Create/update `codebuddy-acp` provider and discover models + effort levels |
| `Check CodeBuddy Login Status` | Harness `auth/status` + ACP `session/new` probe |
| `Test CodeBuddy ACP Connection` | Calls Alma `/api/providers/codebuddy-acp/test` |
| `Configure CodeBuddy ACP Options` | Quick-pick for permission mode / model auto-enable |
| `Remove CodeBuddy ACP Provider` | Deletes the managed provider from Alma |
| `Show CodeBuddy Login & Usage` | Opens the side panel and refreshes |
| `Refresh CodeBuddy Login & Usage` | Refreshes login state + local usage snapshot |

## Settings

| Key | Default | Description |
| --- | --- | --- |
| `providerId` | `codebuddy-acp` | Provider ID registered in Alma |
| `providerName` | `CodeBuddy Code (ACP)` | Display name in Settings → Providers / model picker |
| `binaryPath` | (auto) | Optional override: path to `bin/codebuddy`, package dir, or node_modules dir |
| `permissionMode` | `auto` | Passed as `--permission-mode <mode>` (`auto` / `default` / `acceptEdits` / `plan` / `dontAsk` / `bypassPermissions`) |
| `autoSyncOnStartup` | `true` | Ensure provider exists and refresh models on Alma startup |
| `autoEnableNewModels` | `true` | Enable all discovered models when none (or only `default`) are enabled |
| `showQuotaStatusBar` | `true` | Show login status + today's credits in the composer status bar (turn off when using `acp-quota-hub`) |
| `quotaRefreshIntervalMinutes` | `10` | Periodic refresh interval in minutes (`0` disables) |

## Requirements

- Alma ≥ 0.4 with plugin support
- Node.js ≥ 18.20.8 on PATH
- `@tencent-ai/codebuddy-code` installed globally (`npm i -g @tencent-ai/codebuddy-code`) and logged in (`codebuddy` → sign in)

## Install

### Option A — Alma URL install

Alma → **Settings → Plugins → Install → URL**:

```text
https://github.com/linw212/alma-acp-plugins/tree/main/codebuddy-acp-provider
```

### Option B — installer script

```powershell
# Windows
.\install.ps1 -Plugins codebuddy-acp-provider -Sync
```

```bash
# macOS / Linux
bash ./install.sh --plugins codebuddy-acp-provider --sync
```

### Option C — manual copy

Copy this folder to `~/.config/alma/plugins/codebuddy-acp-provider/` (Windows: `%USERPROFILE%\.config\alma\plugins\codebuddy-acp-provider\`), then run **Refresh** and enable the plugin in Alma → Settings → Plugins.

## Notes

- `permissionMode` / `binaryPath` changes automatically re-run sync so the provider `acpArgs` stay up to date.
- Changing the provider's `acpCommand` / `acpArgs` does not invalidate Alma's 10-minute per-thread ACP session cache; start a new chat (or restart Alma) to pick up new launch args.
- Usage numbers come from local CodeBuddy transcript files (`~/.codebuddy/projects/**/*.jsonl`, `providerData.rawUsage.credit` / `total_tokens`), so they reflect calls recorded on this machine only. CodeBuddy does not expose a remote account-balance API in the CLI, so no online balance/quota is shown.
