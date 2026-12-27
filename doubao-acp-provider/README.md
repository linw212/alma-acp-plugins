# Doubao ACP Provider

An Alma plugin that manages **`doubao acp serve`** as a native Alma **`type: "acp"`** model provider (`doubao-acp`), preserving native ACP sessions, tool approvals, and reasoning effort levels.

## Prerequisites

1. Install the Doubao CLI (`@bytedance/doubao-cli`).
2. Authenticate in a terminal:
   ```bash
   doubao login
   ```
   Verify with:
   ```bash
   doubao auth status
   ```

## Why This Plugin Launches the Native Binary

The npm wrapper (`doubao` / `doubao.cmd` via `@bytedance/doubao-cli/scripts/run.cjs`) checks for CLI updates on stdout/stderr/stdin and does **not** skip update prompts for the `acp` subcommand. When a newer version is available, the wrapper can block ACP JSON-RPC stdio.

This plugin automatically resolves the native runtime binary directly (matching `@bytedance/doubao-cli/scripts/runtime.cjs`):

- **Windows:** `%LOCALAPPDATA%\doubao_cli\app\current\doubao.exe`
- **macOS:** `~/Library/Application Support/doubao_cli/app/current/doubao`
- **Linux:** `${XDG_DATA_HOME:-~/.local/share}/doubao_cli/app/current/doubao`

If the native path is not found, it falls back to `doubao` on `PATH`. You can also set an explicit `binaryPath` override in plugin settings.

## Why `acp-bridge.mjs` Is Included

Alma's built-in ACP client omits the optional `clientInfo` field in the JSON-RPC `initialize` request, while `doubao acp serve` strictly requires a non-empty `clientInfo.name`. This plugin includes a lightweight zero-dependency stdio bridge (`acp-bridge.mjs`) that transparently injects `clientInfo: { name: "alma", version: "1.0.0" }` when missing or empty and forwards all other ACP traffic verbatim.

## Commands

Open the Command Palette (`Ctrl+K` / `Cmd+K`) and search for **Doubao ACP**:

- **Sync Doubao ACP Provider & Models** (`doubao-acp-provider.sync`) — Creates or updates the native ACP provider, discovers all available models and reasoning effort levels, and enables them if none are enabled yet.
- **Check Doubao Login Status** (`doubao-acp-provider.authStatus`) — Runs `doubao auth status` and displays verification status.
- **Test Doubao ACP Connection** (`doubao-acp-provider.test`) — Tests ACP session initialization through Alma.
- **Configure Doubao ACP Permission Mode** (`doubao-acp-provider.configure`) — Quick-pick between `auto`, `default`, `plan`, and `bypass_permissions` and sync immediately.
- **Remove Doubao ACP Provider** (`doubao-acp-provider.remove`) — Deletes the managed provider from Alma (after confirmation).

## Configuration

Available under **Settings → Plugins → Doubao ACP Provider**:

| Key | Default | Description |
| --- | --- | --- |
| `providerId` | `doubao-acp` | Provider ID registered in Alma |
| `providerName` | `Doubao CLI (ACP)` | Display name in Alma Settings → Providers and model picker |
| `binaryPath` | `""` | Optional native executable path override |
| `permissionMode` | `auto` | Passed as `--permission-mode` (`auto`, `default`, `plan`, `bypass_permissions`) |
| `skillDirs` | `""` | Comma- or newline-separated extra local skill directories (`--skill-dir`) |
| `autoSyncOnStartup` | `true` | Automatically ensure provider exists and refresh models on startup |
| `autoEnableNewModels` | `true` | Automatically enable discovered models when none are enabled yet |

> **Note:** Disabling or reloading this plugin does **not** remove the managed `doubao-acp` provider, preserving your selected models and threads. Use the **Remove Doubao ACP Provider** command if you want to delete it.

## Sharing via GitHub

Push this folder (`manifest.json`, `main.ts`, `acp-bridge.mjs`, `README.md`) to a GitHub repository. Others can install it in Alma via **Settings → Plugins → Install → GitHub URL**.
