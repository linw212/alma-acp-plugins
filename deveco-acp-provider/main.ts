import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const LOG_LEVELS = ['DEBUG', 'INFO', 'WARN', 'ERROR'] as const;
type LogLevel = (typeof LOG_LEVELS)[number];

type ConfigurePreset = 'standard' | 'pure' | 'debug';

const CONFIGURE_PRESETS: Array<{
  label: string;
  description: string;
  value: ConfigurePreset;
  settings: { pure: boolean; printLogs: boolean; logLevel: string };
}> = [
  {
    label: 'Standard (deveco acp)',
    description: 'Default DevEco ACP server with configured plugins',
    value: 'standard',
    settings: { pure: false, printLogs: false, logLevel: '' },
  },
  {
    label: 'Pure mode (deveco acp --pure)',
    description: 'Run without external DevEco plugins',
    value: 'pure',
    settings: { pure: true, printLogs: false, logLevel: '' },
  },
  {
    label: 'Debug logging (deveco acp --print-logs --log-level DEBUG)',
    description: 'Emit verbose DevEco diagnostic logs to stderr',
    value: 'debug',
    settings: { pure: false, printLogs: true, logLevel: 'DEBUG' },
  },
];

interface ResolvedBinary {
  command: string;
  source: 'setting' | 'env' | 'native-auto' | 'path-fallback';
}

interface SyncOptions {
  notify?: boolean;
  refreshModels?: boolean;
  retries?: number;
}

interface SyncResult {
  ok: boolean;
  action: 'created' | 'updated';
  providerId: string;
  providerName: string;
  command: string;
  commandSource: ResolvedBinary['source'];
  acpCommand: string;
  acpArgs: string[];
  args: string[];
  discoveredCount: number;
  enabledCount: number;
  authWarning?: string;
  modelFetchError?: string;
}

interface AcpProbeModel {
  id: string;
  name: string;
}

interface AcpProbeResult {
  ok: boolean;
  discoveredModelCount: number;
  models: AcpProbeModel[];
  currentModel: string | null;
  agentInfo: { name?: string; version?: string } | null;
  error?: string;
}

interface AuthResult {
  authenticated: boolean;
  hasCredentials: boolean;
  discoveredModelCount: number;
  currentModel: string | null;
  agentInfo: { name?: string; version?: string } | null;
  command: string;
  credentialsOutput: string;
  summary: string;
  probeError?: string;
}

interface Disposable {
  dispose(): void;
}

type QuotaWindowKey = 'hourly' | 'weekly' | 'monthly';

interface QuotaWindow {
  enabled: boolean;
  periodHours: number | null;
  nextResetTime: string | null;
  total: number | null;
  used: number | null;
  remaining: number | null;
}

interface DevecoQuotaData {
  hourly?: QuotaWindow;
  weekly?: QuotaWindow;
  monthly?: QuotaWindow;
}

interface DevecoUsageData {
  directory?: string | null;
  total?: {
    sessions?: number;
    messages?: number;
    cost?: number;
    longestDuration?: number;
    tokens?: {
      input?: number;
      output?: number;
      reasoning?: number;
      cache?: {
        read?: number;
        write?: number;
      };
    };
  };
  models?: Array<{
    model?: string;
    provider?: string;
    id?: string;
    name?: string;
    messages?: number;
    sessions?: number;
    cost?: number;
    tokens?: {
      input?: number;
      output?: number;
      reasoning?: number;
      cache?: {
        read?: number;
        write?: number;
      };
    };
  }>;
  daily?: any[];
}

interface ActiveQuotaWindow {
  key: QuotaWindowKey;
  label: string;
  periodHours: number | null;
  used: number;
  total: number;
  remaining: number;
  usedPct: number;
  remainingPct: number;
  nextResetTime: string | null;
}

interface QuotaSnapshot {
  ok: boolean;
  fetchedAt: string;
  command: string;
  quota: DevecoQuotaData | null;
  usage: DevecoUsageData | null;
  summary: string;
  error?: string;
}

const QUOTA_SVG_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 14l4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/></svg>';

const QUOTA_STORAGE_KEY = 'lastQuotaSnapshot';

const QUOTA_PANEL_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 14px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    font-size: 13px;
    line-height: 1.5;
    color: var(--alma-foreground, #111827);
    background: var(--alma-background, #ffffff);
  }
  .header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 12px;
  }
  .title {
    font-size: 15px;
    font-weight: 600;
    margin: 0;
  }
  .meta {
    font-size: 11px;
    color: var(--alma-muted-foreground, #6b7280);
    margin-top: 2px;
  }
  button {
    appearance: none;
    border: 1px solid var(--alma-border, #e5e7eb);
    background: var(--alma-card, #f9fafb);
    color: var(--alma-foreground, #111827);
    border-radius: 6px;
    padding: 5px 10px;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    transition: opacity 0.15s ease, background 0.15s ease;
  }
  button:hover:not(:disabled) {
    background: var(--alma-accent, #f3f4f6);
  }
  button:disabled {
    opacity: 0.55;
    cursor: default;
  }
  button.primary {
    background: var(--alma-primary, #111827);
    color: var(--alma-primary-foreground, #ffffff);
    border-color: var(--alma-primary, #111827);
  }
  button.primary:hover:not(:disabled) {
    opacity: 0.9;
    background: var(--alma-primary, #111827);
  }
  .card {
    background: var(--alma-card, #f9fafb);
    border: 1px solid var(--alma-border, #e5e7eb);
    border-radius: 10px;
    padding: 12px;
    margin-bottom: 10px;
  }
  .card-title {
    font-size: 12px;
    font-weight: 600;
    color: var(--alma-muted-foreground, #6b7280);
    text-transform: uppercase;
    letter-spacing: 0.03em;
    margin: 0 0 10px 0;
  }
  .error-box {
    border: 1px solid var(--alma-destructive, #dc2626);
    border-radius: 8px;
    padding: 10px 12px;
    color: var(--alma-destructive, #dc2626);
    font-size: 12px;
    margin-bottom: 10px;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .hint-box {
    background: var(--alma-muted, #f3f4f6);
    border-radius: 8px;
    padding: 10px 12px;
    color: var(--alma-muted-foreground, #6b7280);
    font-size: 12px;
  }
  .code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    background: var(--alma-background, #ffffff);
    border: 1px solid var(--alma-border, #e5e7eb);
    border-radius: 4px;
    padding: 1px 5px;
    font-size: 11px;
    color: var(--alma-foreground, #111827);
  }
  .window-item + .window-item {
    margin-top: 12px;
    padding-top: 12px;
    border-top: 1px solid var(--alma-border, #e5e7eb);
  }
  .window-head {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 8px;
    margin-bottom: 6px;
  }
  .window-name {
    font-weight: 600;
    font-size: 13px;
  }
  .window-pct {
    font-size: 12px;
    font-weight: 600;
    color: var(--alma-foreground, #111827);
  }
  .bar-track {
    width: 100%;
    height: 8px;
    border-radius: 999px;
    background: var(--alma-muted, #e5e7eb);
    overflow: hidden;
    margin-bottom: 6px;
  }
  .bar-fill {
    height: 100%;
    border-radius: 999px;
    background: var(--alma-primary, #111827);
    transition: width 0.25s ease;
  }
  .bar-fill.danger {
    background: var(--alma-destructive, #dc2626);
  }
  .window-sub {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 4px 10px;
    font-size: 11px;
    color: var(--alma-muted-foreground, #6b7280);
  }
  .disabled-row {
    font-size: 11px;
    color: var(--alma-muted-foreground, #6b7280);
    margin-top: 8px;
    padding-top: 8px;
    border-top: 1px dashed var(--alma-border, #e5e7eb);
  }
  .stats-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }
  .stat-cell {
    background: var(--alma-background, #ffffff);
    border: 1px solid var(--alma-border, #e5e7eb);
    border-radius: 8px;
    padding: 8px 10px;
  }
  .stat-label {
    font-size: 11px;
    color: var(--alma-muted-foreground, #6b7280);
  }
  .stat-val {
    font-size: 14px;
    font-weight: 600;
    margin-top: 2px;
    font-variant-numeric: tabular-nums;
  }
  .model-list {
    margin-top: 10px;
    padding-top: 8px;
    border-top: 1px solid var(--alma-border, #e5e7eb);
  }
  .model-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    padding: 4px 0;
  }
  .model-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .model-meta {
    color: var(--alma-muted-foreground, #6b7280);
    font-size: 11px;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
  .actions {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    margin-top: 4px;
  }
  .actions button {
    flex: 1 1 110px;
  }
</style>
</head>
<body>
  <div class="header">
    <div>
      <h1 class="title">DevEco Code 额度与用量</h1>
      <div class="meta" id="updatedAt">正在读取…</div>
    </div>
    <button id="refreshBtn" class="primary">刷新</button>
  </div>

  <div id="errorBox" class="error-box" style="display:none"></div>

  <div class="card">
    <div class="card-title">服务端额度窗口</div>
    <div id="quotaContent"></div>
  </div>

  <div class="card">
    <div class="card-title">近 7 天本地统计</div>
    <div id="usageContent"></div>
  </div>

  <div class="actions">
    <button id="syncBtn">同步模型</button>
    <button id="authBtn">检查登录</button>
  </div>

<script>
  const updatedAtEl = document.getElementById('updatedAt');
  const errorBoxEl = document.getElementById('errorBox');
  const quotaContentEl = document.getElementById('quotaContent');
  const usageContentEl = document.getElementById('usageContent');
  const refreshBtn = document.getElementById('refreshBtn');
  const syncBtn = document.getElementById('syncBtn');
  const authBtn = document.getElementById('authBtn');

  refreshBtn.addEventListener('click', () => alma.postMessage({ type: 'refresh' }));
  syncBtn.addEventListener('click', () => alma.postMessage({ type: 'sync' }));
  authBtn.addEventListener('click', () => alma.postMessage({ type: 'authStatus' }));

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function fmtNum(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return '0';
    return Math.round(v).toLocaleString('en-US');
  }

  function fmtCompact(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return '0';
    const abs = Math.abs(v);
    if (abs >= 1e9) return (v / 1e9).toFixed(2).replace(/\.?0+$/, '') + 'B';
    if (abs >= 1e6) return (v / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
    if (abs >= 1e3) return (v / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
    return String(Math.round(v));
  }

  function fmtTime(iso) {
    if (!iso) return '尚未更新';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return '更新于 ' + d.toLocaleString();
  }

  function winLabel(key, w) {
    if (key === 'hourly') {
      return w && w.periodHours && w.periodHours > 0 ? w.periodHours + 'h 额度' : '小时额度';
    }
    if (key === 'weekly') return '周额度';
    return '月额度';
  }

  function renderQuota(snapshot, loading) {
    quotaContentEl.replaceChildren();
    if (!snapshot || !snapshot.quota) {
      quotaContentEl.appendChild(el('div', 'hint-box', loading ? '正在通过本地临时服务获取 DevEco 配额…' : '暂无配额数据，请点击「刷新」重试。'));
      return;
    }

    const keys = ['hourly', 'weekly', 'monthly'];
    const active = [];
    const disabled = [];

    for (const k of keys) {
      const w = snapshot.quota[k];
      if (!w || !w.enabled) {
        disabled.push(winLabel(k, w));
        continue;
      }
      active.push({ key: k, w });
    }

    if (active.length === 0) {
      const hint = el('div', 'hint-box');
      hint.appendChild(document.createTextNode('未返回已启用的额度窗口，可能尚未登录或 OAuth 凭据已过期。请在终端执行 '));
      hint.appendChild(el('span', 'code', 'deveco providers login'));
      hint.appendChild(document.createTextNode(' 后点击「刷新」。'));
      quotaContentEl.appendChild(hint);
      return;
    }

    for (const { key, w } of active) {
      const total = Number(w.total ?? 0);
      const used = Number(w.used ?? 0);
      const remaining = Number(w.remaining ?? Math.max(0, total - used));
      const usedPct = total > 0 ? Math.min(100, Math.max(0, (used / total) * 100)) : 0;
      const remPct = Math.max(0, 100 - usedPct);
      const pctText = usedPct > 0 && usedPct < 0.01 ? '<0.01%' : usedPct.toFixed(usedPct < 1 ? 2 : 1) + '%';

      const wrap = el('div', 'window-item');
      const head = el('div', 'window-head');
      head.appendChild(el('span', 'window-name', winLabel(key, w)));
      head.appendChild(el('span', 'window-pct', '已用 ' + pctText));
      wrap.appendChild(head);

      const track = el('div', 'bar-track');
      const fill = el('div', 'bar-fill' + (usedPct >= 90 ? ' danger' : ''));
      fill.style.width = Math.max(usedPct > 0 ? 1.5 : 0, usedPct) + '%';
      track.appendChild(fill);
      wrap.appendChild(track);

      const sub = el('div', 'window-sub');
      sub.appendChild(el('span', '', '已用 ' + fmtNum(used) + ' / ' + fmtNum(total)));
      sub.appendChild(el('span', '', '剩余 ' + fmtNum(remaining) + '（' + remPct.toFixed(remPct > 99 ? 2 : 1) + '%）'));
      wrap.appendChild(sub);

      if (w.nextResetTime) {
        const resetRow = el('div', 'window-sub');
        resetRow.style.marginTop = '2px';
        resetRow.appendChild(el('span', '', '重置时间：' + w.nextResetTime));
        wrap.appendChild(resetRow);
      }
      quotaContentEl.appendChild(wrap);
    }

    if (disabled.length > 0) {
      quotaContentEl.appendChild(el('div', 'disabled-row', '未启用窗口：' + disabled.join('、')));
    }
  }

  function renderUsage(snapshot) {
    usageContentEl.replaceChildren();
    const total = snapshot && snapshot.usage && snapshot.usage.total;
    if (!total) {
      usageContentEl.appendChild(el('div', 'hint-box', '暂无近 7 天本地统计数据。'));
      return;
    }

    const tokens = total.tokens || {};
    const cache = tokens.cache || {};
    const cells = [
      ['会话数', fmtNum(total.sessions ?? 0)],
      ['消息数', fmtNum(total.messages ?? 0)],
      ['输入 Tokens', fmtCompact(tokens.input ?? 0)],
      ['输出 Tokens', fmtCompact(tokens.output ?? 0)],
      ['推理 Tokens', fmtCompact(tokens.reasoning ?? 0)],
      ['缓存读 / 写', fmtCompact(cache.read ?? 0) + ' / ' + fmtCompact(cache.write ?? 0)],
      ['估算费用', '$' + Number(total.cost ?? 0).toFixed(4)],
    ];

    const grid = el('div', 'stats-grid');
    for (const [label, val] of cells) {
      const cell = el('div', 'stat-cell');
      cell.appendChild(el('div', 'stat-label', label));
      cell.appendChild(el('div', 'stat-val', val));
      grid.appendChild(cell);
    }
    usageContentEl.appendChild(grid);

    const models = snapshot.usage && Array.isArray(snapshot.usage.models) ? snapshot.usage.models : [];
    if (models.length > 0) {
      const list = el('div', 'model-list');
      list.appendChild(el('div', 'stat-label', '按模型分布'));
      for (const m of models) {
        const row = el('div', 'model-row');
        const name = m.model || m.name || m.id || 'unknown';
        const mTokens = m.tokens || {};
        const sum = Number(mTokens.input ?? 0) + Number(mTokens.output ?? 0) + Number(mTokens.reasoning ?? 0);
        row.appendChild(el('span', 'model-name', name));
        row.appendChild(el('span', 'model-meta', fmtCompact(sum) + ' tokens · $' + Number(m.cost ?? 0).toFixed(4)));
        list.appendChild(row);
      }
      usageContentEl.appendChild(list);
    }
  }

  function render(state) {
    const loading = Boolean(state && state.loading);
    const snapshot = state && state.snapshot ? state.snapshot : null;
    refreshBtn.disabled = loading;
    refreshBtn.textContent = loading ? '刷新中…' : '刷新';
    updatedAtEl.textContent = loading
      ? '正在拉取最新额度…'
      : snapshot
        ? fmtTime(snapshot.fetchedAt)
        : '尚未获取';

    if (snapshot && !snapshot.ok && snapshot.error) {
      errorBoxEl.style.display = 'block';
      errorBoxEl.textContent = snapshot.error;
    } else {
      errorBoxEl.style.display = 'none';
      errorBoxEl.textContent = '';
    }

    renderQuota(snapshot, loading);
    renderUsage(snapshot);
  }

  alma.onMessage(render);
  alma.postMessage({ type: 'ready' });
</script>
</body>
</html>`;

function formatCompactNumber(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const abs = Math.abs(n);
  if (abs >= 1e9) {
    return `${(n / 1e9).toFixed(2).replace(/\.?0+$/, '')}B`;
  }
  if (abs >= 1e6) {
    return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (abs >= 1e3) {
    return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}K`;
  }
  return String(Math.round(n));
}

function formatWindowLabel(key: QuotaWindowKey, win: QuotaWindow): string {
  if (key === 'hourly') {
    return win.periodHours && win.periodHours > 0 ? `${win.periodHours}h` : '小时';
  }
  if (key === 'weekly') return '周';
  return '月';
}

function getActiveWindows(quota: DevecoQuotaData | null | undefined): ActiveQuotaWindow[] {
  if (!quota) return [];
  const keys: QuotaWindowKey[] = ['hourly', 'weekly', 'monthly'];
  const result: ActiveQuotaWindow[] = [];
  for (const key of keys) {
    const win = quota[key];
    if (!win || !win.enabled) continue;
    const total = Number(win.total ?? 0);
    const used = Number(win.used ?? 0);
    const remaining = Number(win.remaining ?? Math.max(0, total - used));
    const usedPct = total > 0 ? Math.min(100, Math.max(0, (used / total) * 100)) : 0;
    const remainingPct = Math.max(0, 100 - usedPct);
    result.push({
      key,
      label: formatWindowLabel(key, win),
      periodHours: win.periodHours ?? null,
      used,
      total,
      remaining,
      usedPct,
      remainingPct,
      nextResetTime: win.nextResetTime ?? null,
    });
  }
  return result;
}

function formatStatusBarText(snapshot: QuotaSnapshot | null): string {
  if (!snapshot) return 'DevEco 额度';
  if (!snapshot.ok) return 'DevEco 额度异常';
  const windows = getActiveWindows(snapshot.quota);
  if (windows.length === 0) return 'DevEco 未登录';
  const w = windows[0];
  if (w.usedPct >= 1) {
    return `DevEco ${w.label}: ${Math.round(w.usedPct)}% (${formatCompactNumber(w.used)}/${formatCompactNumber(w.total)})`;
  }
  return `DevEco ${w.label}: ${formatCompactNumber(w.used)}/${formatCompactNumber(w.total)}`;
}

function formatTooltip(snapshot: QuotaSnapshot | null): string {
  if (!snapshot) {
    return 'DevEco Code 额度与用量\n点击查看详情与刷新';
  }
  const lines: string[] = [];
  if (!snapshot.ok) {
    lines.push(`DevEco 额度拉取失败：${snapshot.error || '未知错误'}`);
  } else {
    const windows = getActiveWindows(snapshot.quota);
    if (windows.length === 0) {
      lines.push('DevEco 未登录或暂无启用中的额度窗口（请在终端运行 deveco providers login）');
    } else {
      for (const w of windows) {
        const remPctStr = w.remainingPct.toFixed(w.remainingPct > 99 ? 2 : 1);
        const resetPart = w.nextResetTime ? `，重置于 ${w.nextResetTime}` : '';
        lines.push(
          `${w.label} 额度：已用 ${Math.round(w.used).toLocaleString('en-US')} / ${Math.round(w.total).toLocaleString('en-US')}（剩余 ${remPctStr}%${resetPart}）`,
        );
      }
    }

    const total = snapshot.usage?.total;
    if (total) {
      const tokens = total.tokens || {};
      const tokenSum =
        Number(tokens.input ?? 0) +
        Number(tokens.output ?? 0) +
        Number(tokens.reasoning ?? 0);
      lines.push(
        `近 7 天本地统计：${total.sessions ?? 0} 会话 · ${total.messages ?? 0} 消息 · ${formatCompactNumber(tokenSum)} Tokens`,
      );
    }
  }

  const fetchedDate = new Date(snapshot.fetchedAt);
  if (!Number.isNaN(fetchedDate.getTime())) {
    lines.push(`最后更新：${fetchedDate.toLocaleString()}`);
  }
  lines.push('点击查看详情与刷新');
  return lines.join('\n');
}

function formatNotificationSummary(snapshot: QuotaSnapshot): string {
  if (!snapshot.ok) {
    return `DevEco 额度刷新失败：${snapshot.error || '未知错误'}`;
  }
  const windows = getActiveWindows(snapshot.quota);
  if (windows.length === 0) {
    return 'DevEco 未返回已启用的额度窗口，请确认已在终端完成 deveco providers login。';
  }
  const parts = windows.map(
    (w) =>
      `${w.label} 已用 ${formatCompactNumber(w.used)}/${formatCompactNumber(w.total)}（剩余 ${w.remainingPct.toFixed(w.remainingPct > 99 ? 2 : 1)}%）`,
  );
  return `DevEco 额度：${parts.join(' | ')}`;
}

function getFreeLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate ephemeral localhost port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function fetchJsonWithAuth(
  url: string,
  authHeader: string,
  timeoutMs = 12000,
): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: authHeader,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}: ${text.slice(0, 200) || resp.statusText}`);
    }
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      throw new Error(`Invalid JSON response from ${url}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

async function fetchDevecoQuotaAndUsage(
  command: string,
  pure: boolean,
  timeoutMs = 35000,
): Promise<QuotaSnapshot> {
  const fetchedAt = new Date().toISOString();
  let port: number;
  try {
    port = await getFreeLocalPort();
  } catch (err) {
    const msg = errorMessage(err);
    const failed: QuotaSnapshot = {
      ok: false,
      fetchedAt,
      command,
      quota: null,
      usage: null,
      summary: '',
      error: `Failed to allocate local port: ${msg}`,
    };
    failed.summary = formatNotificationSummary(failed);
    return failed;
  }

  const user = 'deveco';
  const pass = crypto.randomBytes(16).toString('hex');
  const authHeader = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
  const serveArgs = ['serve', '--port', String(port), '--hostname', '127.0.0.1'];
  if (pure) serveArgs.push('--pure');

  return new Promise<QuotaSnapshot>((resolve) => {
    let settled = false;
    let fetching = false;
    let combinedOutput = '';
    let child: ReturnType<typeof spawn> | null = null;

    const finish = (snapshot: QuotaSnapshot) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      snapshot.summary = formatNotificationSummary(snapshot);

      if (!child || child.exitCode !== null || child.signalCode !== null) {
        resolve(snapshot);
        return;
      }

      let resolved = false;
      let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
      const done = () => {
        if (resolved) return;
        resolved = true;
        if (fallbackTimer) {
          clearTimeout(fallbackTimer);
          fallbackTimer = null;
        }
        resolve(snapshot);
      };

      child.once('exit', done);
      try {
        child.kill();
      } catch {
        // Already exited.
      }
      fallbackTimer = setTimeout(done, 500);
      if (typeof (fallbackTimer as { unref?: () => void }).unref === 'function') {
        (fallbackTimer as { unref: () => void }).unref();
      }
    };

    const fail = (errMsg: string) => {
      finish({
        ok: false,
        fetchedAt: new Date().toISOString(),
        command,
        quota: null,
        usage: null,
        summary: '',
        error: errMsg,
      });
    };

    const timer = setTimeout(() => {
      fail(`Timed out waiting for DevEco quota server after ${timeoutMs}ms`);
    }, timeoutMs);

    try {
      child = spawn(command, serveArgs, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: process.platform === 'win32' && !/\.exe$/i.test(command),
        env: {
          ...process.env,
          DEVECO_SERVER_USERNAME: user,
          DEVECO_SERVER_PASSWORD: pass,
        },
      });
    } catch (err) {
      fail(`Failed to spawn deveco serve: ${errorMessage(err)}`);
      return;
    }

    child.on('error', (err) => {
      fail(`deveco serve error: ${errorMessage(err)}`);
    });

    child.on('exit', (code) => {
      if (!settled && !fetching) {
        const tail = stripAnsi(combinedOutput).trim().slice(-400);
        fail(
          `deveco serve exited unexpectedly (code ${code ?? 'unknown'})${tail ? `: ${tail}` : ''}`,
        );
      }
    });

    const handleChunk = (chunk: Buffer | string) => {
      if (settled || fetching) return;
      combinedOutput = `${combinedOutput}${chunk.toString()}`.slice(-8000);
      const match = combinedOutput.match(/https?:\/\/127\.0\.0\.1:\d+/);
      if (!match) return;

      fetching = true;
      const baseUrl = match[0];
      void (async () => {
        try {
          const [quota, usage] = await Promise.all([
            fetchJsonWithAuth(`${baseUrl}/stats/quota`, authHeader, 12000),
            fetchJsonWithAuth(`${baseUrl}/stats/usage?days=7`, authHeader, 12000).catch(
              () => null,
            ),
          ]);
          finish({
            ok: true,
            fetchedAt: new Date().toISOString(),
            command,
            quota: (quota && typeof quota === 'object' ? quota : {}) as DevecoQuotaData,
            usage: (usage && typeof usage === 'object' ? usage : null) as DevecoUsageData | null,
            summary: '',
          });
        } catch (err) {
          fail(`Failed to fetch DevEco quota from ${baseUrl}: ${errorMessage(err)}`);
        }
      })();
    };

    child.stdout?.on('data', handleChunk);
    child.stderr?.on('data', handleChunk);
  });
}

function expandHome(input: string): string {
  const trimmed = input.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

function resolveDevecoBinary(overridePath?: string): ResolvedBinary {
  const cleaned = (overridePath || '').trim();
  if (cleaned) {
    return {
      command: expandHome(cleaned),
      source: 'setting',
    };
  }

  const envPath = process.env.DEVECO_BIN_PATH?.trim();
  if (envPath && isExistingFile(envPath)) {
    return {
      command: envPath,
      source: 'env',
    };
  }

  const nodeModulesSet = new Set<string>();
  const addNm = (dir: string) => {
    if (!dir) return;
    nodeModulesSet.add(path.resolve(dir));
  };

  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    const dir = entry.trim();
    if (!dir) continue;
    addNm(path.join(dir, 'node_modules'));
    addNm(path.join(dir, '..', 'lib', 'node_modules'));
  }

  addNm(path.join(path.dirname(process.execPath), 'node_modules'));

  if (process.platform === 'win32' && process.env.APPDATA) {
    addNm(path.join(process.env.APPDATA, 'npm', 'node_modules'));
  }

  const plat = process.platform === 'win32' ? 'windows' : process.platform;
  const arch = process.arch;
  const binName = process.platform === 'win32' ? 'deveco.exe' : 'deveco';

  for (const nm of nodeModulesSet) {
    if (!fs.existsSync(nm)) continue;
    const candidates = [
      path.join(nm, '@deveco', 'deveco-code', 'bin', 'deveco.exe'),
      path.join(nm, '@deveco', 'deveco-code', 'bin', '.deveco'),
      path.join(
        nm,
        '@deveco',
        'deveco-code',
        'node_modules',
        '@deveco',
        `deveco-code-${plat}-${arch}`,
        'bin',
        binName,
      ),
      path.join(nm, '@deveco', `deveco-code-${plat}-${arch}`, 'bin', binName),
      path.join(
        nm,
        '@deveco',
        'deveco-code',
        'node_modules',
        '@deveco',
        `deveco-code-${plat}-${arch}-baseline`,
        'bin',
        binName,
      ),
    ];

    for (const candidate of candidates) {
      if (isExistingFile(candidate)) {
        return {
          command: candidate,
          source: 'native-auto',
        };
      }
    }
  }

  return {
    command: 'deveco',
    source: 'path-fallback',
  };
}

function resolveNodeRuntime(): string {
  const base = path.basename(process.execPath).toLowerCase();
  if (/^(node|bun)(\.exe)?$/.test(base)) {
    return process.execPath;
  }
  return 'node';
}

function buildAcpArgs(pure: boolean, printLogs: boolean, logLevelRaw: string): string[] {
  const args = ['acp'];
  if (pure) args.push('--pure');
  if (printLogs) args.push('--print-logs');
  const normalizedLevel = logLevelRaw.trim().toUpperCase() as LogLevel;
  if (LOG_LEVELS.includes(normalizedLevel)) {
    args.push('--log-level', normalizedLevel);
  }
  return args;
}

function getAlmaBaseUrl(): string {
  const explicit = process.env.ALMA_API_URL?.trim();
  if (explicit) return explicit.replace(/\/+$/, '');
  const port = process.env.ALMA_PORT || process.env.ALMA_LISTEN_PORT || '23001';
  return `http://127.0.0.1:${port}`;
}

function isRetryableConnectionError(err: unknown): boolean {
  const e = err as { code?: string; message?: string; cause?: { code?: string; message?: string } };
  const code = e?.cause?.code || e?.code || '';
  const message = `${e?.message || ''} ${e?.cause?.message || ''}`;
  return (
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    message.includes('ECONNREFUSED') ||
    message.includes('fetch failed')
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function extractModelsFromSession(result: any): {
  count: number;
  models: AcpProbeModel[];
  currentModel: string | null;
} {
  const configOptions: any[] = Array.isArray(result?.configOptions) ? result.configOptions : [];
  const modelOpt =
    configOptions.find((opt) => opt?.category === 'model') ??
    configOptions.find((opt) => opt?.id === 'model');

  const currentModel =
    typeof modelOpt?.currentValue === 'string'
      ? modelOpt.currentValue
      : typeof result?.models?.currentModelId === 'string'
        ? result.models.currentModelId
        : null;

  const modelMap = new Map<string, AcpProbeModel>();
  const addModel = (id: unknown, name?: unknown) => {
    if (typeof id !== 'string' || !id || id === 'unknown/unknown') return;
    if (!modelMap.has(id)) {
      modelMap.set(id, {
        id,
        name: typeof name === 'string' && name.trim() ? name.trim() : id,
      });
    }
  };

  const rawOptions: any[] = Array.isArray(modelOpt?.options) ? modelOpt.options : [];
  for (const item of rawOptions) {
    if (Array.isArray(item?.options)) {
      for (const nested of item.options) {
        addModel(nested?.value, nested?.name);
      }
    } else {
      addModel(item?.value, item?.name);
    }
  }

  if (modelMap.size === 0 && Array.isArray(result?.models?.availableModels)) {
    for (const m of result.models.availableModels) {
      if (typeof m === 'string') {
        addModel(m, m);
      } else {
        addModel(m?.modelId || m?.id, m?.name);
      }
    }
  }

  const models = Array.from(modelMap.values());
  return { count: models.length, models, currentModel };
}

function probeAcpModels(
  command: string,
  acpArgs: string[],
  timeoutMs = 75000,
): Promise<AcpProbeResult> {
  return new Promise((resolve) => {
    let settled = false;
    let buffer = '';
    let agentInfo: { name?: string; version?: string } | null = null;
    let child: ReturnType<typeof spawn> | null = null;

    const finish = (result: AcpProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      if (!child || child.exitCode !== null || child.signalCode !== null) {
        resolve(result);
        return;
      }

      let resolved = false;
      let killWaitTimer: ReturnType<typeof setTimeout> | null = null;
      let graceTimer: ReturnType<typeof setTimeout> | null = null;
      const done = () => {
        if (resolved) return;
        resolved = true;
        if (graceTimer) {
          clearTimeout(graceTimer);
          graceTimer = null;
        }
        if (killWaitTimer) {
          clearTimeout(killWaitTimer);
          killWaitTimer = null;
        }
        resolve(result);
      };

      child.once('exit', done);
      try {
        child.stdin?.end();
      } catch {
        // Stdin may already be closed.
      }
      graceTimer = setTimeout(() => {
        graceTimer = null;
        try {
          child?.kill();
        } catch {
          // Already exited.
        }
        killWaitTimer = setTimeout(done, 200);
        if (typeof (killWaitTimer as { unref?: () => void }).unref === 'function') {
          (killWaitTimer as { unref: () => void }).unref();
        }
      }, 400);
      if (typeof (graceTimer as { unref?: () => void }).unref === 'function') {
        (graceTimer as { unref: () => void }).unref();
      }
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        discoveredModelCount: 0,
        models: [],
        currentModel: null,
        agentInfo,
        error: `Timed out waiting for DevEco ACP response after ${timeoutMs}ms`,
      });
    }, timeoutMs);

    try {
      child = spawn(command, acpArgs, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: process.platform === 'win32' && !/\.exe$/i.test(command),
      });
    } catch (err) {
      finish({
        ok: false,
        discoveredModelCount: 0,
        models: [],
        currentModel: null,
        agentInfo: null,
        error: errorMessage(err),
      });
      return;
    }

    child.on('error', (err) => {
      finish({
        ok: false,
        discoveredModelCount: 0,
        models: [],
        currentModel: null,
        agentInfo,
        error: errorMessage(err),
      });
    });

    child.stdin?.on('error', () => {
      // Ignore EPIPE when closing child.
    });

    let stderrTail = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderrTail = `${stderrTail}${chunk}`.slice(-1000);
    });

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg?.id === 1) {
          if (msg.error) {
            finish({
              ok: false,
              discoveredModelCount: 0,
              models: [],
              currentModel: null,
              agentInfo: null,
              error: msg.error.message || JSON.stringify(msg.error),
            });
            return;
          }
          agentInfo = msg.result?.agentInfo || null;
          child?.stdin?.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method: 'session/new',
              params: { cwd: process.cwd(), mcpServers: [] },
            })}\n`,
          );
        } else if (msg?.id === 2) {
          if (msg.error) {
            finish({
              ok: false,
              discoveredModelCount: 0,
              models: [],
              currentModel: null,
              agentInfo,
              error: msg.error.message || JSON.stringify(msg.error),
            });
            return;
          }
          const { count, models, currentModel } = extractModelsFromSession(msg.result);
          finish({
            ok: true,
            discoveredModelCount: count,
            models,
            currentModel,
            agentInfo,
          });
          return;
        }
      }
    });

    child.on('exit', (code) => {
      if (!settled) {
        finish({
          ok: false,
          discoveredModelCount: 0,
          models: [],
          currentModel: null,
          agentInfo,
          error: `DevEco ACP exited unexpectedly (code ${code ?? 'unknown'})${stderrTail ? `: ${stderrTail.trim()}` : ''}`,
        });
      }
    });

    child.stdin?.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientCapabilities: {},
        },
      })}\n`,
    );
  });
}

async function checkDevecoAuth(command: string, acpArgs: string[]): Promise<AuthResult> {
  let credentialsOutput = '';
  let hasCredentials = false;
  try {
    const { stdout, stderr } = await execFileAsync(command, ['providers', 'list'], {
      timeout: 10000,
      windowsHide: true,
      shell: process.platform === 'win32' && !/\.exe$/i.test(command),
    });
    credentialsOutput = stripAnsi(String(stdout || stderr || '')).trim();
    const countMatch = credentialsOutput.match(/\b(\d+)\s+credentials?\b/i);
    if (countMatch) {
      hasCredentials = Number(countMatch[1]) > 0;
    } else {
      hasCredentials = /(?:^|\n)\s*[•*-]\s+\S+\s+(?:oauth|api(?:\s*key)?)\b/i.test(credentialsOutput);
    }
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    credentialsOutput = stripAnsi(String(e?.stderr || e?.stdout || e?.message || err)).trim();
  }

  const probe = await probeAcpModels(command, acpArgs, 75000);
  const authenticated = hasCredentials && probe.ok && probe.discoveredModelCount > 0;

  let summary: string;
  if (authenticated) {
    summary = `DevEco Code is authenticated (${probe.discoveredModelCount} models available).`;
  } else if (hasCredentials && probe.ok && probe.discoveredModelCount === 0) {
    summary = `Local DevEco credentials exist, but 0 models were returned (current: ${probe.currentModel || 'unknown'}). Your DevEco OAuth token is likely expired — run "deveco providers login" in a terminal, then run Sync DevEco ACP Provider & Models.`;
  } else if (!probe.ok) {
    summary = `DevEco ACP probe failed (${probe.error || 'unknown error'}). Check installation and run "deveco providers login" if needed.`;
  } else {
    summary = 'DevEco Code is not authenticated. Run "deveco providers login" in a terminal.';
  }

  return {
    authenticated,
    hasCredentials,
    discoveredModelCount: probe.discoveredModelCount,
    currentModel: probe.currentModel,
    agentInfo: probe.agentInfo,
    command,
    credentialsOutput,
    summary,
    ...(probe.error ? { probeError: probe.error } : {}),
  };
}

export async function activate(context: any): Promise<Disposable> {
  let disposed = false;
  let startupTimer: ReturnType<typeof setTimeout> | null = null;
  let initialQuotaTimer: ReturnType<typeof setTimeout> | null = null;
  let quotaInterval: ReturnType<typeof setInterval> | null = null;
  let opQueue: Promise<unknown> = Promise.resolve();
  let quotaInFlight: Promise<QuotaSnapshot> | null = null;
  let quotaLoading = false;
  let lastQuotaSnapshot: QuotaSnapshot | null = null;
  let suppressSettingsSync = false;

  function enqueueDevecoOp<T>(fn: () => Promise<T>): Promise<T> {
    const run = opQueue
      .catch(() => undefined)
      .then(() => {
        if (disposed) {
          throw new Error('Plugin disposed');
        }
        return fn();
      });
    opQueue = run.catch(() => undefined);
    return run;
  }

  const disposables: Disposable[] = [];

  const getConfig = () => {
    const providerIdRaw = String(context.settings.get('providerId', 'deveco-acp') ?? 'deveco-acp');
    const providerId = providerIdRaw.trim() || 'deveco-acp';
    const providerNameRaw = String(
      context.settings.get('providerName', 'DevEco Code (ACP)') ?? 'DevEco Code (ACP)',
    );
    const providerName = providerNameRaw.trim() || 'DevEco Code (ACP)';
    const binaryPath = String(context.settings.get('binaryPath', '') ?? '');
    const pure = Boolean(context.settings.get('pure', false));
    const printLogs = Boolean(context.settings.get('printLogs', false));
    const logLevel = String(context.settings.get('logLevel', '') ?? '');
    const autoSyncOnStartup = Boolean(context.settings.get('autoSyncOnStartup', true));
    const autoEnableNewModels = Boolean(context.settings.get('autoEnableNewModels', true));
    const showQuotaStatusBar = Boolean(context.settings.get('showQuotaStatusBar', true));
    const rawInterval = context.settings.get('quotaRefreshIntervalMinutes', 10);
    const parsedInterval = Number(rawInterval);
    const quotaRefreshIntervalMinutes =
      rawInterval === 0 || rawInterval === '0'
        ? 0
        : Number.isFinite(parsedInterval)
          ? Math.min(1440, Math.max(0, parsedInterval))
          : 10;

    return {
      providerId,
      providerName,
      binaryPath,
      pure,
      printLogs,
      logLevel,
      autoSyncOnStartup,
      autoEnableNewModels,
      showQuotaStatusBar,
      quotaRefreshIntervalMinutes,
    };
  };

  async function almaApiRequest(
    pathname: string,
    init?: RequestInit,
    retryOpts?: { retries?: number },
  ): Promise<any> {
    const baseUrl = getAlmaBaseUrl();
    const url = `${baseUrl}${pathname}`;
    const maxRetries = Math.max(0, retryOpts?.retries ?? 0);

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (disposed) {
        throw new Error('Plugin disposed');
      }

      try {
        const headers: Record<string, string> = {
          ...(init?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(init?.headers as Record<string, string> | undefined),
        };
        const resp = await fetch(url, { ...init, headers });

        if (resp.status === 204) {
          return null;
        }

        const contentType = resp.headers.get('content-type') || '';
        const text = await resp.text();
        let data: any = text;
        if (contentType.includes('application/json') && text) {
          try {
            data = JSON.parse(text);
          } catch {
            data = text;
          }
        }

        if (!resp.ok) {
          const detail =
            (data && typeof data === 'object' && (data.error || data.message)) ||
            text ||
            resp.statusText;
          throw new Error(
            `Alma API ${init?.method || 'GET'} ${pathname} failed (${resp.status}): ${detail}`,
          );
        }

        return data;
      } catch (err) {
        if (attempt < maxRetries && isRetryableConnectionError(err) && !disposed) {
          const delay = Math.min(500 * (attempt + 1), 2000);
          context.logger.debug?.(
            `Alma API ${pathname} not ready (attempt ${attempt + 1}/${maxRetries + 1}), retrying in ${delay}ms...`,
          );
          await sleep(delay);
          continue;
        }
        throw err;
      }
    }
  }

  async function doSyncProvider(options: SyncOptions = {}): Promise<SyncResult> {
    const { notify = false, refreshModels = true, retries = 0 } = options;
    const cfg = getConfig();
    const binary = resolveDevecoBinary(cfg.binaryPath);
    const runtimeCommand = resolveNodeRuntime();
    const bridgeScript = path.join(context.extensionPath, 'acp-bridge.mjs');
    const devecoArgs = buildAcpArgs(cfg.pure, cfg.printLogs, cfg.logLevel);
    const bridgeArgs = [bridgeScript, '--', binary.command, ...devecoArgs];

    const providers = (await almaApiRequest('/api/providers', { method: 'GET' }, { retries })) || [];
    const existing = Array.isArray(providers)
      ? providers.find((p: any) => p && p.id === cfg.providerId)
      : undefined;

    let action: 'created' | 'updated';
    if (!existing) {
      await almaApiRequest('/api/providers', {
        method: 'POST',
        body: JSON.stringify({
          id: cfg.providerId,
          name: cfg.providerName,
          type: 'acp',
          apiKey: 'acp-provider',
          enabled: true,
          acpCommand: runtimeCommand,
          acpArgs: bridgeArgs,
        }),
      });
      action = 'created';
      context.logger.info(
        `Created ACP provider '${cfg.providerId}' (${cfg.providerName}) using ${binary.command} (${binary.source}) via ${bridgeScript}`,
      );
    } else {
      await almaApiRequest(`/api/providers/${encodeURIComponent(cfg.providerId)}`, {
        method: 'PUT',
        body: JSON.stringify({
          name: cfg.providerName,
          apiKey: existing.apiKey || 'acp-provider',
          acpCommand: runtimeCommand,
          acpArgs: bridgeArgs,
          enabled: existing.enabled ?? true,
        }),
      });
      action = 'updated';
      context.logger.info(
        `Updated ACP provider '${cfg.providerId}' (${cfg.providerName}) using ${binary.command} (${binary.source}) via ${bridgeScript}`,
      );
    }

    const existingModels: string[] = Array.isArray(existing?.models) ? existing.models : [];
    let discoveredCount = Array.isArray(existing?.availableModels)
      ? existing.availableModels.length
      : 0;
    let enabledCount = existingModels.length;
    let authWarning: string | undefined;
    let modelFetchError: string | undefined;

    if (refreshModels) {
      try {
        const fetchRes = await almaApiRequest(
          `/api/providers/${encodeURIComponent(cfg.providerId)}/models/fetch`,
          { method: 'POST' },
        );
        const discoveredIds: string[] = Array.isArray(fetchRes?.data)
          ? fetchRes.data.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
          : Array.isArray(fetchRes?.models)
            ? fetchRes.models
                .map((m: any) => m?.id)
                .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
            : [];

        discoveredCount = discoveredIds.length;
        const isFallbackOnly = discoveredIds.length === 1 && discoveredIds[0] === 'default';

        if (
          discoveredIds.length > 0 &&
          cfg.autoEnableNewModels &&
          (existingModels.length === 0 ||
            (!isFallbackOnly && existingModels.length === 1 && existingModels[0] === 'default'))
        ) {
          await almaApiRequest(`/api/providers/${encodeURIComponent(cfg.providerId)}/models`, {
            method: 'PUT',
            body: JSON.stringify({ models: discoveredIds }),
          });
          enabledCount = discoveredIds.length;
          context.logger.info(`Enabled ${enabledCount} discovered models for '${cfg.providerId}'`);
        }

        if (isFallbackOnly) {
          authWarning =
            'DevEco ACP connected, but returned no models (fallback "default" only). Run "deveco providers login" in a terminal and then run "Sync DevEco ACP Provider & Models".';
          context.logger.warn(authWarning);
          if (notify) {
            context.ui.showNotification(authWarning, { type: 'warning', duration: 7000 });
          }
        }
      } catch (err) {
        const fetchErr = errorMessage(err);
        const isTimeout = /timeout|did not respond/i.test(fetchErr);
        if (isTimeout) {
          context.logger.info(
            `Alma /models/fetch timed out for '${cfg.providerId}', falling back to direct 75s ACP probe...`,
          );
          const probe = await probeAcpModels(binary.command, devecoArgs, 75000);
          if (probe.ok) {
            if (probe.models.length > 0) {
              const discoveredIds = probe.models.map((m) => m.id);
              const nextEnabled =
                cfg.autoEnableNewModels &&
                (existingModels.length === 0 ||
                  (existingModels.length === 1 && existingModels[0] === 'default'))
                  ? discoveredIds
                  : existingModels;
              await almaApiRequest(`/api/providers/${encodeURIComponent(cfg.providerId)}/models`, {
                method: 'PUT',
                body: JSON.stringify({ models: nextEnabled, availableModels: probe.models }),
              });
              discoveredCount = discoveredIds.length;
              enabledCount = nextEnabled.length;
              context.logger.info(
                `Fallback ACP probe discovered ${discoveredCount} models (${enabledCount} enabled) for '${cfg.providerId}'`,
              );
            } else {
              if (existingModels.length === 0 && cfg.autoEnableNewModels) {
                await almaApiRequest(`/api/providers/${encodeURIComponent(cfg.providerId)}/models`, {
                  method: 'PUT',
                  body: JSON.stringify({
                    models: ['default'],
                    availableModels: [{ id: 'default', name: 'Default' }],
                  }),
                });
                enabledCount = 1;
              }
              discoveredCount = Math.max(discoveredCount, 1);
              authWarning =
                'DevEco ACP connected, but returned no models (fallback "default" only). Run "deveco providers login" in a terminal and then run "Sync DevEco ACP Provider & Models".';
              context.logger.warn(authWarning);
              if (notify) {
                context.ui.showNotification(authWarning, { type: 'warning', duration: 7000 });
              }
            }
          } else {
            modelFetchError = `${fetchErr}; fallback probe failed: ${probe.error || 'unknown error'}`;
            context.logger.warn(`Model discovery failed for '${cfg.providerId}': ${modelFetchError}`);
            if (notify) {
              context.ui.showNotification(
                `DevEco ACP provider ${action}, but model discovery failed (${modelFetchError}). Please run "deveco providers login" in a terminal and sync again.`,
                { type: 'warning', duration: 6000 },
              );
            }
          }
        } else {
          modelFetchError = fetchErr;
          context.logger.warn(`Model discovery failed for '${cfg.providerId}': ${modelFetchError}`);
          if (notify) {
            context.ui.showNotification(
              `DevEco ACP provider ${action}, but model discovery failed (${modelFetchError}). Please run "deveco providers login" in a terminal and sync again.`,
              { type: 'warning', duration: 6000 },
            );
          }
        }
      }
    }

    if (notify && !authWarning && !modelFetchError) {
      const summary = refreshModels
        ? `DevEco ACP ${action}: ${discoveredCount} models discovered (${enabledCount} enabled, args: ${devecoArgs.join(' ')}).`
        : `DevEco ACP ${action} (args: ${devecoArgs.join(' ')}).`;
      context.ui.showNotification(summary, { type: 'success' });
    }

    return {
      ok: true,
      action,
      providerId: cfg.providerId,
      providerName: cfg.providerName,
      command: binary.command,
      commandSource: binary.source,
      acpCommand: runtimeCommand,
      acpArgs: bridgeArgs,
      args: devecoArgs,
      discoveredCount,
      enabledCount,
      ...(authWarning ? { authWarning } : {}),
      ...(modelFetchError ? { modelFetchError } : {}),
    };
  }

  function syncProvider(options: SyncOptions = {}): Promise<SyncResult> {
    return enqueueDevecoOp(() => doSyncProvider(options));
  }

  const statusItem = context.ui.createStatusBarItem({
    id: 'quota',
    alignment: 'right',
    priority: 20,
  });
  statusItem.icon = QUOTA_SVG_ICON;
  statusItem.command = `${context.id}.quota`;
  disposables.push(statusItem);

  const quotaPanel = context.ui.createPanel({
    id: 'quota-panel',
    title: 'DevEco 额度',
    icon: QUOTA_SVG_ICON,
    html: QUOTA_PANEL_HTML,
  });
  disposables.push(quotaPanel);

  const getPanelState = () => ({
    loading: quotaLoading,
    snapshot: lastQuotaSnapshot,
  });

  const applyStatusItem = (snapshot: QuotaSnapshot | null) => {
    if (disposed) return;
    statusItem.text = formatStatusBarText(snapshot);
    statusItem.tooltip = formatTooltip(snapshot);
  };

  try {
    const cached = await context.storage.local.get(QUOTA_STORAGE_KEY, null);
    if (cached && typeof cached === 'object' && typeof cached.fetchedAt === 'string') {
      lastQuotaSnapshot = cached as QuotaSnapshot;
    }
  } catch (err) {
    context.logger.debug?.(`Failed to load cached quota snapshot: ${errorMessage(err)}`);
  }

  applyStatusItem(lastQuotaSnapshot);
  if (getConfig().showQuotaStatusBar) {
    statusItem.show();
  }

  function refreshQuota(options: { notify?: boolean } = {}): Promise<QuotaSnapshot> {
    if (quotaInFlight) {
      return quotaInFlight;
    }
    const { notify = false } = options;
    quotaLoading = true;
    if (!lastQuotaSnapshot && !disposed) {
      statusItem.text = 'DevEco 刷新中...';
      statusItem.tooltip = '正在拉取 DevEco Code 额度与用量…';
    }
    if (!disposed) {
      quotaPanel.postMessage(getPanelState());
    }

    const task = enqueueDevecoOp(async () => {
      const cfg = getConfig();
      const binary = resolveDevecoBinary(cfg.binaryPath);
      return await fetchDevecoQuotaAndUsage(binary.command, cfg.pure, 35000);
    })
      .then(async (snapshot) => {
        quotaLoading = false;
        lastQuotaSnapshot = snapshot;
        if (snapshot.ok) {
          try {
            await context.storage.local.set(QUOTA_STORAGE_KEY, snapshot);
          } catch (err) {
            context.logger.debug?.(`Failed to persist quota snapshot: ${errorMessage(err)}`);
          }
        }
        if (!disposed) {
          applyStatusItem(snapshot);
          quotaPanel.postMessage(getPanelState());
          if (notify) {
            context.ui.showNotification(snapshot.summary, {
              type: snapshot.ok ? 'success' : 'warning',
              duration: snapshot.ok ? 4500 : 6500,
            });
          }
        }
        return snapshot;
      })
      .catch((err) => {
        quotaLoading = false;
        const failed: QuotaSnapshot = {
          ok: false,
          fetchedAt: new Date().toISOString(),
          command: resolveDevecoBinary(getConfig().binaryPath).command,
          quota: lastQuotaSnapshot?.quota ?? null,
          usage: lastQuotaSnapshot?.usage ?? null,
          summary: '',
          error: errorMessage(err),
        };
        failed.summary = formatNotificationSummary(failed);
        if (!disposed) {
          applyStatusItem(failed);
          quotaPanel.postMessage({ loading: false, snapshot: failed });
          if (notify) {
            context.ui.showNotification(failed.summary, { type: 'warning', duration: 6500 });
          }
        }
        return failed;
      })
      .finally(() => {
        quotaInFlight = null;
      });

    quotaInFlight = task;
    return task;
  }

  const panelSub = quotaPanel.onMessage((msg: any) => {
    if (disposed || !msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') {
      quotaPanel.postMessage(getPanelState());
    } else if (msg.type === 'refresh') {
      void refreshQuota({ notify: false });
    } else if (msg.type === 'sync') {
      void syncProvider({ notify: true, refreshModels: true }).catch((err) => {
        context.logger.warn(`Panel sync failed: ${errorMessage(err)}`);
      });
    } else if (msg.type === 'authStatus') {
      void context.commands.execute(`${context.id}.authStatus`).catch((err: unknown) => {
        context.logger.warn(`Panel authStatus failed: ${errorMessage(err)}`);
      });
    }
  });
  disposables.push(panelSub);

  const scheduleQuotaTimer = () => {
    if (quotaInterval) {
      clearInterval(quotaInterval);
      quotaInterval = null;
    }
    const minutes = getConfig().quotaRefreshIntervalMinutes;
    if (minutes > 0 && !disposed) {
      quotaInterval = setInterval(() => {
        if (!disposed) {
          void refreshQuota({ notify: false }).catch((err) => {
            context.logger.debug?.(`Periodic quota refresh failed: ${errorMessage(err)}`);
          });
        }
      }, minutes * 60_000);
      if (typeof (quotaInterval as { unref?: () => void }).unref === 'function') {
        (quotaInterval as { unref: () => void }).unref();
      }
    }
  };

  disposables.push(
    context.commands.register('quota', {
      title: 'Show DevEco Quota & Usage',
      description: 'Open DevEco quota panel and refresh server-side quota and 7-day stats',
      handler: async () => {
        quotaPanel.show();
        quotaPanel.postMessage(getPanelState());
        return await refreshQuota({ notify: false });
      },
    }),
  );

  disposables.push(
    context.commands.register('refreshQuota', {
      title: 'Refresh DevEco Quota',
      description: 'Refresh DevEco server-side quota and 7-day local usage stats',
      handler: async (opts?: { silent?: boolean }) => {
        return await refreshQuota({ notify: opts?.silent !== true });
      },
    }),
  );

  disposables.push(
    context.commands.register('sync', {
      title: 'Sync DevEco ACP Provider & Models',
      description: 'Create/update DevEco ACP provider and discover models',
      handler: async () => {
        if (startupTimer) {
          clearTimeout(startupTimer);
          startupTimer = null;
        }
        return await syncProvider({ notify: true, refreshModels: true });
      },
    }),
  );

  disposables.push(
    context.commands.register('authStatus', {
      title: 'Check DevEco Login Status',
      description: 'Check saved DevEco credentials and verify ACP session returns models',
      handler: async () => {
        return await enqueueDevecoOp(async () => {
          const cfg = getConfig();
          const binary = resolveDevecoBinary(cfg.binaryPath);
          const acpArgs = buildAcpArgs(cfg.pure, cfg.printLogs, cfg.logLevel);
          const result = await checkDevecoAuth(binary.command, acpArgs);
          context.ui.showNotification(result.summary, {
            type: result.authenticated ? 'success' : 'warning',
            duration: result.authenticated ? 4000 : 7000,
          });
          return result;
        });
      },
    }),
  );

  disposables.push(
    context.commands.register('test', {
      title: 'Test DevEco ACP Connection',
      description: 'Verify Alma can initialize a DevEco ACP session',
      handler: async () => {
        return await enqueueDevecoOp(async () => {
          const cfg = getConfig();
          const providers = (await almaApiRequest('/api/providers', { method: 'GET' })) || [];
          const existing = Array.isArray(providers)
            ? providers.find((p: any) => p && p.id === cfg.providerId)
            : undefined;

          if (!existing) {
            await doSyncProvider({ notify: false, refreshModels: false });
          }

          const result = await almaApiRequest(
            `/api/providers/${encodeURIComponent(cfg.providerId)}/test`,
            { method: 'POST' },
          );

          if (result?.success) {
            const latency = result.latencyMs ?? result.latency;
            context.ui.showNotification(
              `DevEco ACP connection OK${latency ? ` (${latency}ms)` : ''}.`,
              { type: 'success' },
            );
          } else {
            context.ui.showNotification(
              `DevEco ACP connection failed: ${result?.error || JSON.stringify(result)}`,
              { type: 'error', duration: 6000 },
            );
          }
          return result;
        });
      },
    }),
  );

  disposables.push(
    context.commands.register('configure', {
      title: 'Configure DevEco ACP Options',
      description: 'Choose DevEco ACP launch preset (standard, pure, or debug logging)',
      handler: async () => {
        const cfg = getConfig();
        const currentPreset: ConfigurePreset =
          cfg.printLogs || cfg.logLevel.trim().toUpperCase() === 'DEBUG'
            ? 'debug'
            : cfg.pure
              ? 'pure'
              : 'standard';

        const picked = await context.ui.showQuickPick(
          CONFIGURE_PRESETS.map((preset) => ({
            label: preset.label,
            description: preset.description,
            value: preset.value,
            detail: preset.value === currentPreset ? 'Currently active' : undefined,
          })),
          {
            title: 'DevEco ACP Options',
            placeholder: `Select launch preset (current: ${currentPreset})`,
          },
        );
        if (!picked) {
          return { cancelled: true };
        }

        const chosen = CONFIGURE_PRESETS.find((preset) => preset.value === picked);
        if (!chosen) {
          return { cancelled: true };
        }

        suppressSettingsSync = true;
        try {
          await context.settings.update('pure', chosen.settings.pure);
          await context.settings.update('printLogs', chosen.settings.printLogs);
          await context.settings.update('logLevel', chosen.settings.logLevel);
        } finally {
          suppressSettingsSync = false;
        }

        const syncRes = await syncProvider({ notify: true, refreshModels: false });
        return { preset: chosen.value, settings: chosen.settings, sync: syncRes };
      },
    }),
  );

  disposables.push(
    context.commands.register('remove', {
      title: 'Remove DevEco ACP Provider',
      description: 'Delete the managed DevEco ACP provider from Alma',
      handler: async (opts?: { force?: boolean }) => {
        const cfg = getConfig();
        if (opts?.force !== true) {
          const confirmed = await context.ui.showConfirmDialog(
            `Remove provider "${cfg.providerName}" (${cfg.providerId}) from Alma?`,
            {
              title: 'Remove DevEco ACP Provider',
              confirmLabel: 'Remove',
              cancelLabel: 'Cancel',
            },
          );
          if (!confirmed) {
            return { cancelled: true };
          }
        }

        await almaApiRequest(`/api/providers/${encodeURIComponent(cfg.providerId)}`, {
          method: 'DELETE',
        });
        context.ui.showNotification(`Removed DevEco ACP provider "${cfg.providerId}".`, {
          type: 'info',
        });
        return { ok: true, removed: true, providerId: cfg.providerId };
      },
    }),
  );

  const settingsSub = context.settings.onDidChange((change: { key: string }) => {
    if (disposed || suppressSettingsSync) return;
    if (change.key === 'showQuotaStatusBar') {
      if (getConfig().showQuotaStatusBar) {
        statusItem.show();
      } else {
        statusItem.hide();
      }
      return;
    }
    if (change.key === 'quotaRefreshIntervalMinutes') {
      scheduleQuotaTimer();
      return;
    }
    if (
      change.key === 'providerId' ||
      change.key === 'providerName' ||
      change.key === 'binaryPath' ||
      change.key === 'pure' ||
      change.key === 'printLogs' ||
      change.key === 'logLevel'
    ) {
      const shouldRefreshQuota = change.key === 'binaryPath' || change.key === 'pure';
      void syncProvider({ notify: false, refreshModels: false })
        .then(() => {
          if (shouldRefreshQuota && !disposed) {
            void refreshQuota({ notify: false });
          }
        })
        .catch((err) => {
          context.logger.warn(
            `Auto-sync after setting "${change.key}" changed failed: ${errorMessage(err)}`,
          );
        });
    }
  });
  disposables.push(settingsSub);

  scheduleQuotaTimer();

  if (getConfig().autoSyncOnStartup) {
    startupTimer = setTimeout(() => {
      startupTimer = null;
      if (disposed) return;
      void syncProvider({ notify: false, refreshModels: true, retries: 10 }).catch((err) => {
        context.logger.warn(`Startup sync failed: ${errorMessage(err)}`);
      });
    }, 150);
  }

  initialQuotaTimer = setTimeout(() => {
    initialQuotaTimer = null;
    if (disposed) return;
    void refreshQuota({ notify: false }).catch((err) => {
      context.logger.debug?.(`Initial quota refresh failed: ${errorMessage(err)}`);
    });
  }, 800);

  return {
    dispose() {
      disposed = true;
      if (startupTimer) {
        clearTimeout(startupTimer);
        startupTimer = null;
      }
      if (initialQuotaTimer) {
        clearTimeout(initialQuotaTimer);
        initialQuotaTimer = null;
      }
      if (quotaInterval) {
        clearInterval(quotaInterval);
        quotaInterval = null;
      }
      for (const d of disposables) {
        try {
          d.dispose();
        } catch (err) {
          context.logger.warn(`Error disposing resource: ${errorMessage(err)}`);
        }
      }
      // Do NOT delete the managed provider here so reloads/restarts preserve user selections.
    },
  };
}
