# ACP Quota Hub

A compact, unified Alma plugin that replaces multiple wide composer status bar items with **one single icon button** (`acp-quota-hub:button:hub`) and a shared **ACP 额度总览** side panel.

## How It Works

Instead of duplicating quota-fetching logic, `acp-quota-hub` automatically discovers:

1. **Every enabled Alma plugin** that registers a `<pluginId>.refreshQuota` command (invoked in-process):
   - **`deveco-acp-provider`** — Renders 24h / weekly / monthly quota progress bars, reset times, 7-day local usage summary, and **刷新 / 同步模型 / 检查登录** buttons.
   - **`mcode-acp-provider`** — Renders Token Plan quota bars (when subscribed) or Credit Balance KPI, the **7-day Daily Check-in strip (`D1`–`D7`)** with **立即签到**, and **刷新 / 同步模型 / 检查登录 / 测试连接** buttons.
   - **Any future ACP plugin** — Automatically appears as a generic card as soon as it registers `<pluginId>.refreshQuota` (plus optional `checkin`, `sync`, `authStatus`, `test` commands).
2. **Alma built-in ACP providers** (enabled via `includeBuiltinAcp`, default `true`), fetched directly from Alma's `/api/providers`, `/api/quotas` (`POST /api/quotas/refresh`), and `/api/acp/agy-usage` fallback:
   - **`Antigravity CLI`** (`antigravity-acp`) — Grouped `Gemini Models` and `Claude and GPT models` weekly / 5-hour usage bars.
   - **`Codex CLI`** (`codex-acp`) — 5-hour / 7-day usage bars and plan badge.
   - **`Claude Code` / future built-in ACPs** — Automatically included once enabled in Alma and matched by `/api/quotas`. (Non-ACP Magpie accounts and plugin-covered ACPs like `deveco-acp`, `mcode-acp`, and `doubao-acp` are excluded to avoid clutter and duplicates.)

Hovering the single icon button displays a concise multiline summary for every discovered provider. Clicking toggles the unified side panel.

## Commands

Open the Command Palette (`Ctrl+K` / `Cmd+K`) and search for **ACP Quota Hub**:

- **Open ACP Quota Hub** (`acp-quota-hub.open`) — Opens the unified side panel and refreshes all sources.
- **Refresh All ACP Quotas** (`acp-quota-hub.refreshAll`) — Discovers and refreshes quotas across all enabled ACP plugins.
- **Run All ACP Daily Check-ins** (`acp-quota-hub.checkinAll`) — Runs daily check-in for every plugin exposing `<pluginId>.checkin`.

## Configuration

Available under **Settings → Plugins → ACP Quota Hub**:

| Key | Default | Description |
| --- | --- | --- |
| `showToolbarButton` | `true` | Show the compact single-icon hub button in the chat composer toolbar |
| `refreshIntervalMinutes` | `10` | Auto-refresh all discovered ACP quotas every N minutes (`0` to disable) |
| `includeBuiltinAcp` | `true` | Include Alma built-in ACP providers (Antigravity CLI, Codex CLI, Claude Code, etc.) via `/api/quotas` |

## Avoiding Duplicate Status Bars

To keep the composer clean and avoid duplicate background polling, disable individual status bars and timers on child plugins:
- `deveco-acp-provider`: `showQuotaStatusBar = false`, `quotaRefreshIntervalMinutes = 0`
- `mcode-acp-provider`: `showQuotaStatusBar = false`, `quotaRefreshIntervalMinutes = 0`

(`mcode-acp-provider`'s `autoDailyCheckin` still runs on every refresh triggered by the hub and on its hourly cross-day boundary timer.) You can turn individual status bars back on anytime in their plugin settings.
