# DevEco ACP Provider

An Alma plugin that manages **`deveco acp`** (DevEco Code CLI) as a native Alma **`type: "acp"`** model provider (`deveco-acp`), preserving native ACP sessions, HarmonyOS/DevEco agents (`build` / `goal` / `plan` / `ask`), and model discovery.

## Prerequisites

1. Install DevEco Code CLI (`@deveco/deveco-code`).
2. Authenticate in a terminal (required whenever the OAuth token expires):
   ```bash
   deveco providers login
   ```
3. Verify credentials and ACP model availability:
   ```bash
   deveco providers list
   ```

## Why This Plugin Launches the Native Binary Directly

The npm JS launcher (`@deveco/deveco-code/bin/deveco`) runs an AVX2 check via PowerShell on every invocation on Windows. This plugin automatically resolves the native `deveco.exe` (or platform binary) directly from `DEVECO_BIN_PATH` or your Node global `node_modules` directories (matching `@deveco/deveco-code/postinstall.mjs`), falling back to `deveco` on `PATH`.

The plugin launches the resolved native binary through the bundled zero-dependency stdio bridge (`acp-bridge.mjs`), which normalizes Alma's `initialize.params.clientCapabilities.elicitation` boolean flags (e.g. `{ form: true }`) into ACP-compliant objects (`{ form: {} }`) so DevEco Code CLI's strict Zod schema accepts the handshake. Once Alma sends object capabilities natively, the bridge passes them through untouched.

## Commands

Open the Command Palette (`Ctrl+K` / `Cmd+K`) and search for **DevEco ACP**:

- **Sync DevEco ACP Provider & Models** (`deveco-acp-provider.sync`) — Creates or updates the native ACP provider, discovers available models, and automatically replaces the fallback `"default"` model once real models are returned.
- **Check DevEco Login Status** (`deveco-acp-provider.authStatus`) — Checks `deveco providers list` and runs a fast ACP `session/new` probe to detect expired OAuth tokens (saved credentials returning 0 models).
- **Test DevEco ACP Connection** (`deveco-acp-provider.test`) — Verifies Alma can initialize a DevEco ACP session.
- **Configure DevEco ACP Options** (`deveco-acp-provider.configure`) — Quick-pick between standard (`deveco acp`), pure (`--pure`), and debug logging (`--print-logs --log-level DEBUG`) presets.
- **Remove DevEco ACP Provider** (`deveco-acp-provider.remove`) — Deletes the managed provider from Alma (after confirmation).
- **Show DevEco Quota & Usage** (`deveco-acp-provider.quota`) — Opens the DevEco quota side panel and refreshes server-side quota windows and 7-day local usage stats.
- **Refresh DevEco Quota** (`deveco-acp-provider.refreshQuota`) — Refreshes DevEco quota & usage in the background (with a toast summary unless invoked with `{ silent: true }`).

## Quota & Usage Display

Because Alma's built-in `/api/quotas` panel only aggregates native providers, this plugin provides its own quota UI:

- **Composer Status Bar (`deveco-acp-provider:quota`)** — Displays the primary active quota window (e.g. `DevEco 24h: 24.9K/500M`) in the chat composer tools row with a multiline tooltip showing all enabled windows, reset time, and 7-day local stats. Clicking it opens the side panel and refreshes.
- **Side Panel (`deveco-acp-provider:quota-panel`)** — Renders progress bars for `hourly` (e.g. 24h), `weekly`, and `monthly` server-side quota windows, 7-day local usage stats (sessions, messages, token breakdown, cost, per-model list), and quick buttons to refresh quota, sync models, or check login status.

### How It Fetches Quota Safely

On each refresh, the plugin starts a short-lived `deveco serve --port <ephemeral> --hostname 127.0.0.1` instance protected by a random per-run `DEVECO_SERVER_PASSWORD` (Basic Auth), queries `/stats/quota` and `/stats/usage?days=7`, then terminates the child process and waits for it to exit. It never reads or decrypts `~/.local/share/deveco/auth.json` and serializes with `sync` / `authStatus` / `test` through a shared queue to avoid DevEco's 60-second config lock.

## Configuration

Available under **Settings → Plugins → DevEco ACP Provider**:

| Key | Default | Description |
| --- | --- | --- |
| `providerId` | `deveco-acp` | Provider ID registered in Alma |
| `providerName` | `DevEco Code (ACP)` | Display name in Alma Settings → Providers and model picker |
| `binaryPath` | `""` | Optional native executable path override |
| `pure` | `false` | Pass `--pure` to run without external DevEco plugins |
| `printLogs` | `false` | Pass `--print-logs` to emit diagnostic logs to stderr |
| `logLevel` | `""` | Optional `--log-level` (`DEBUG`, `INFO`, `WARN`, `ERROR`) |
| `autoSyncOnStartup` | `true` | Automatically ensure provider exists and refresh models on startup |
| `autoEnableNewModels` | `true` | Automatically enable discovered models when none (or only fallback `default`) are enabled |
| `showQuotaStatusBar` | `true` | Show DevEco quota in the chat composer status bar |
| `quotaRefreshIntervalMinutes` | `10` | Auto-refresh DevEco quota every N minutes (`0` to disable periodic refresh) |

> **Note:** Disabling or reloading this plugin does **not** delete the managed `deveco-acp` provider. Use the **Remove DevEco ACP Provider** command if you want to remove it.

## Sharing via GitHub

Push this folder (`manifest.json`, `main.ts`, `acp-bridge.mjs`, `README.md`) to a GitHub repository. Others can install it in Alma via **Settings → Plugins → Install → GitHub URL**.
