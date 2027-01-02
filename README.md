# Alma ACP 插件集

零外部依赖、免手动编译的自研 Alma ACP CLI 插件集合，内置跨平台一键安装与更新脚本（`install.ps1` / `install.sh`）。

## 插件清单

| 插件目录 | 版本 | 说明 |
| --- | --- | --- |
| `deveco-acp-provider` | `1.1.1` | 对接 DevEco Code CLI（`@deveco/deveco-code`），内置 stdio 桥接脚本兼容 Alma `initialize` 能力字段，支持模型同步、登录状态检查、连接测试与 24h / 周 / 月额度查询 |
| `mcode-acp-provider` | `1.1.0` | 对接 MiniMax Code CLI（`mcode`），支持模型同步、余额 / Token Plan 额度查询、7 天签到卡片与每日自动签到 |
| `doubao-acp-provider` | `1.0.0` | 对接豆包 CLI（`doubao`），内置 stdio 桥接脚本自动补齐 `clientInfo` 并直连原生二进制 |
| `codebuddy-acp-provider` | `1.0.0` | 对接腾讯 CodeBuddy Code CLI（`codebuddy --acp`），支持模型 / 推理强度自动同步、登录状态检测、连接测试与本地会话用量统计（今日 / 近 7 天 / 累计 credits 与 tokens） |
| `trae-acp-provider` | `1.0.0` | 对接 TRAE CLI（`traecli` / `traex`，`acp serve`），支持模型 / 推理强度自动同步、登录状态检测、连接测试，并通过本地 app-server 查询 Credits 余额、套餐与限流窗口 |
| `grok-acp-provider` | `1.0.0` | 对接 xAI Grok CLI（`grok agent stdio`），支持模型 / 推理强度自动同步、登录与套餐层级检测、连接测试与本地会话用量统计（今日 / 近 7 天 / 累计 tokens 与成本） |
| `acp-quota-hub` | `1.1.3` | 单图标聚合入口与统一侧边面板「ACP 额度总览」，自动发现注册 `<pluginId>.refreshQuota` 的自研插件与 Alma 内置 ACP（如 Antigravity CLI、Codex CLI、Claude Code） |

## 前置条件

在目标电脑上按需安装并登录对应的 CLI：

- **DevEco Code**：安装 `@deveco/deveco-code` 并完成登录
- **MiniMax Code**：安装 `mcode` 并完成登录
- **豆包 CLI**：安装 `doubao` 并完成登录
- **CodeBuddy Code**：安装 `@tencent-ai/codebuddy-code`（全局 npm 包）并完成登录
- **TRAE CLI**：安装官方 TRAE CLI（Windows 默认 `%LOCALAPPDATA%\Programs\TraeCLI\bin\traex.exe`，macOS / Linux 为 PATH 上的 `traecli`）并完成 `traecli login`
- **Grok CLI**：安装官方 Grok CLI（`curl -fsSL https://x.ai/cli/install.sh | bash`，Windows 默认 `%USERPROFILE%\.grok\bin\grok.exe`）并完成 `grok login`

> Alma 扫描插件目录时只读取包含 `manifest.json` 的一级子目录，根目录下的 `.git`、`README.md`、`install.ps1`、`install.sh` 都会被自动忽略。

## 安装方式

### 方式一：在 Alma 客户端直接通过 URL 安装（最简单，逐个粘贴）

打开 Alma → **设置 → 插件 → 安装插件 → URL**，逐个粘贴以下插件子目录链接：

```text
https://github.com/linw212/alma-acp-plugins/tree/main/acp-quota-hub
https://github.com/linw212/alma-acp-plugins/tree/main/deveco-acp-provider
https://github.com/linw212/alma-acp-plugins/tree/main/mcode-acp-provider
https://github.com/linw212/alma-acp-plugins/tree/main/doubao-acp-provider
https://github.com/linw212/alma-acp-plugins/tree/main/codebuddy-acp-provider
https://github.com/linw212/alma-acp-plugins/tree/main/trae-acp-provider
https://github.com/linw212/alma-acp-plugins/tree/main/grok-acp-provider
```

> 使用 `acp-quota-hub` 聚合显示时，建议在 `deveco-acp-provider`、`mcode-acp-provider`、`codebuddy-acp-provider`、`trae-acp-provider` 与 `grok-acp-provider` 的插件设置中将 `showQuotaStatusBar` 关闭、`quotaRefreshIntervalMinutes` 设为 `0`（避免输入框重复占位与重复轮询）。使用下方方式二的一键脚本会自动完成该设置。

### 方式二：一键脚本批量安装 / 更新（7 个插件一次装齐并自动授权启用）

#### Windows（PowerShell）

**推荐：克隆到任意目录并运行安装脚本（不会影响目标机已有其他插件）**

```powershell
git clone https://github.com/linw212/alma-acp-plugins.git "$HOME\alma-acp-plugins"
cd "$HOME\alma-acp-plugins"
.\install.ps1
```

**备选：直接克隆到 Alma 插件目录（目标目录为空时适用）**

```powershell
git clone https://github.com/linw212/alma-acp-plugins.git "$env:USERPROFILE\.config\alma\plugins"
cd "$env:USERPROFILE\.config\alma\plugins"
.\install.ps1
```

**常用参数：**

```powershell
.\install.ps1 -Sync                                       # 安装后自动同步各 Provider 模型
.\install.ps1 -Plugins deveco-acp-provider,acp-quota-hub  # 仅安装指定插件
.\install.ps1 -KeepIndividualBars                         # 保留各子插件原有的独立状态栏
```

#### macOS / Linux

```bash
git clone https://github.com/linw212/alma-acp-plugins.git ~/alma-acp-plugins
cd ~/alma-acp-plugins
bash ./install.sh
```

**常用参数：**

```bash
bash ./install.sh --sync
bash ./install.sh --plugins deveco-acp-provider,acp-quota-hub
bash ./install.sh --keep-individual-bars
```

## 更新已安装的插件

```powershell
# Windows
git pull
.\install.ps1
```

```bash
# macOS / Linux
git pull
bash ./install.sh
```

安装脚本会自动完成：刷新 Alma 插件列表 → 授予所需权限 → 在启用 `acp-quota-hub` 时自动隐藏子插件重复状态栏并关闭重复定时轮询 → 启用插件并输出状态汇总表。

## 安装后同步模型

如果安装时未加 `-Sync` / `--sync`，在 Alma 中按 `Ctrl+K`（macOS 为 `Cmd+K`）打开命令面板，分别执行对应插件的 **Sync Models** 即可。
