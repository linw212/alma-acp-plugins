import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';

const QUOTA_STORAGE_KEY = 'lastQuotaSnapshot';

const PERMISSION_MODES = ['auto', 'default', 'plan', 'bypass_permissions'] as const;
type PermissionMode = (typeof PERMISSION_MODES)[number];

const KNOWN_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

const CONFIGURE_PRESETS: Array<{
  label: string;
  description: string;
  value: string;
  apply: Partial<{ permissionMode: PermissionMode; autoEnableNewModels: boolean }>;
}> = [
  {
    label: 'Permission Mode: Auto (recommended)',
    description: 'Workspace write, eligible approvals routed through the auto-reviewer',
    value: 'mode-auto',
    apply: { permissionMode: 'auto' },
  },
  {
    label: 'Permission Mode: Default (Workspace Edit)',
    description: 'Read/edit files in workspace; approval required for internet or outside edits',
    value: 'mode-default',
    apply: { permissionMode: 'default' },
  },
  {
    label: 'Permission Mode: Plan',
    description: 'Inspect the workspace and propose a plan without making changes',
    value: 'mode-plan',
    apply: { permissionMode: 'plan' },
  },
  {
    label: 'Permission Mode: Bypass Permissions (Full Access)',
    description: 'Edit files outside workspace and access the internet without asking (use with care)',
    value: 'mode-bypass_permissions',
    apply: { permissionMode: 'bypass_permissions' },
  },
  {
    label: 'Auto-enable Models: ON (enable all discovered on first sync)',
    description: 'Automatically enable every model discovered by traecli acp',
    value: 'autoenable-on',
    apply: { autoEnableNewModels: true },
  },
  {
    label: 'Auto-enable Models: OFF (keep manual selection)',
    description: 'Never auto-enable models; manage them in Settings -> Providers',
    value: 'autoenable-off',
    apply: { autoEnableNewModels: false },
  },
];

// Compass/arrow icon distinct from CodeBuddy / DevEco / MiniMax icons
const TRAE_SVG_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polygon points="15.5 8.5 13.5 13.5 8.5 15.5 10.5 10.5 15.5 8.5"/></svg>';

interface Disposable {
  dispose(): void;
}

interface TraeBinaryInfo {
  target: string;
  version: string | null;
  source: 'setting' | 'env' | 'path' | 'default-location' | 'path-fallback';
  isScript: boolean;
}

interface PluginConfig {
  providerId: string;
  providerName: string;
  binaryPath: string;
  permissionMode: PermissionMode;
  autoSyncOnStartup: boolean;
  autoEnableNewModels: boolean;
  showQuotaStatusBar: boolean;
  quotaRefreshIntervalMinutes: number;
}

interface AcpProbeModel {
  id: string;
  name: string;
  description?: string;
}

interface AcpProbeResult {
  ok: boolean;
  discoveredModelCount: number;
  models: AcpProbeModel[];
  modes: string[];
  thoughtLevels: string[];
  currentModel: string | null;
  agentInfo: { name?: string; title?: string; version?: string } | null;
  error?: string;
}

interface TraeAppServerResult {
  ok: boolean;
  version: string | null;
  account: any | null;
  rateLimits: any | null;
  error?: string;
}

interface AuthResult {
  authenticated: boolean;
  state: string;
  authDetail: string | null;
  accountKind: string | null;
  creditsBalance: string | null;
  planType: string | null;
  discoveredModelCount: number;
  thoughtLevels: string[];
  modes: string[];
  currentModel: string | null;
  agentInfo: { name?: string; title?: string; version?: string } | null;
  release: string | null;
  command: string;
  summary: string;
  probeError?: string;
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
  nodeExecutable: string;
  target: string;
  targetSource: TraeBinaryInfo['source'];
  release: string | null;
  acpArgs: string[];
  discoveredCount: number;
  enabledCount: number;
  authWarning?: string;
  modelFetchError?: string;
}

interface TraeCredits {
  hasCredits: boolean;
  unlimited: boolean;
  balance: string | null;
}

interface TraePersonalPlan {
  type: string;
  remainingPercent: number | null;
  endsAt: number | null;
}

interface TraeAgentPlan {
  quota: number | null;
  used: number | null;
  resetsAt: number | null;
  addonRemainingAfp: number | null;
}

interface TraeRateWindow {
  id: string;
  name: string;
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: number | null;
}

interface TraeQuotaSnapshot {
  ok: boolean;
  fetchedAt: string;
  release: string | null;
  authState: string;
  authDetail: string | null;
  accountKind: string | null;
  credits: TraeCredits | null;
  planType: string | null;
  personalPlan: TraePersonalPlan | null;
  agentPlan: TraeAgentPlan | null;
  rateWindows: TraeRateWindow[];
  enabledModelCount: number;
  availableModelCount: number;
  thoughtLevels: string[];
  summary: string;
  error?: string;
}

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
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .badge {
    display: inline-block;
    font-size: 11px;
    font-weight: 500;
    padding: 1px 7px;
    border-radius: 999px;
    border: 1px solid var(--alma-border, #e5e7eb);
    background: var(--alma-background, #ffffff);
    color: var(--alma-foreground, #111827);
    text-transform: none;
    letter-spacing: 0;
  }
  .badge.ok {
    border-color: #16a34a;
    color: #15803d;
  }
  .badge.warn {
    border-color: #d97706;
    color: #b45309;
  }
  .badge.danger {
    border-color: #dc2626;
    color: #b91c1c;
  }
  .hint-box {
    border: 1px dashed var(--alma-border, #e5e7eb);
    border-radius: 8px;
    padding: 9px 10px;
    font-size: 12px;
    color: var(--alma-muted-foreground, #6b7280);
  }
  .error-box {
    border: 1px solid #fecaca;
    background: #fef2f2;
    color: #b91c1c;
    border-radius: 8px;
    padding: 8px 10px;
    font-size: 12px;
    margin-bottom: 10px;
  }
  .status-line {
    font-size: 13px;
    font-weight: 600;
  }
  .status-sub {
    font-size: 12px;
    color: var(--alma-muted-foreground, #6b7280);
    margin-top: 4px;
  }
  .usage-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 8px;
  }
  .usage-cell {
    border: 1px solid var(--alma-border, #e5e7eb);
    border-radius: 8px;
    padding: 8px;
    background: var(--alma-background, #ffffff);
  }
  .usage-label {
    font-size: 11px;
    color: var(--alma-muted-foreground, #6b7280);
  }
  .usage-value {
    font-size: 16px;
    font-weight: 600;
    margin-top: 2px;
    word-break: break-all;
  }
  .usage-sub {
    font-size: 11px;
    color: var(--alma-muted-foreground, #6b7280);
    margin-top: 1px;
  }
  .kv {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 10px;
    padding: 3px 0;
    font-size: 12px;
  }
  .kv .k {
    color: var(--alma-muted-foreground, #6b7280);
    white-space: nowrap;
  }
  .kv .v {
    font-weight: 500;
    text-align: right;
  }
  .window-item {
    margin-top: 8px;
  }
  .window-head {
    display: flex;
    justify-content: space-between;
    gap: 8px;
    font-size: 12px;
  }
  .window-name {
    font-weight: 500;
  }
  .window-pct {
    color: var(--alma-muted-foreground, #6b7280);
  }
  .bar-track {
    height: 6px;
    border-radius: 999px;
    background: var(--alma-border, #e5e7eb);
    overflow: hidden;
    margin-top: 4px;
  }
  .bar-fill {
    height: 100%;
    border-radius: 999px;
    background: #2563eb;
  }
  .bar-fill.warn {
    background: #d97706;
  }
  .bar-fill.danger {
    background: #dc2626;
  }
  .window-sub {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    font-size: 11px;
    color: var(--alma-muted-foreground, #6b7280);
    margin-top: 3px;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 4px;
  }
</style>
</head>
<body>
  <div class="header">
    <div>
      <h1 class="title">TRAE 登录与额度</h1>
      <div class="meta" id="updatedAt">正在读取…</div>
    </div>
    <button id="refreshBtn" class="primary">刷新</button>
  </div>

  <div id="errorBox" class="error-box" style="display:none"></div>

  <div class="card">
    <div class="card-title">
      <span>登录状态</span>
      <span id="authBadge" class="badge">—</span>
    </div>
    <div id="authContent"></div>
  </div>

  <div class="card">
    <div class="card-title">
      <span>Credits 与套餐</span>
      <span id="creditBadge" class="badge">—</span>
    </div>
    <div id="creditContent"></div>
  </div>

  <div class="card">
    <div class="card-title">
      <span>模型与推理强度</span>
      <span id="modelBadge" class="badge">—</span>
    </div>
    <div id="modelContent"></div>
  </div>

  <div class="actions">
    <button id="refreshActionBtn">刷新额度</button>
    <button id="syncBtn">同步模型</button>
    <button id="authBtn">检查登录</button>
    <button id="testBtn">测试连接</button>
  </div>

<script>
  const updatedAtEl = document.getElementById('updatedAt');
  const errorBoxEl = document.getElementById('errorBox');
  const authBadgeEl = document.getElementById('authBadge');
  const authContentEl = document.getElementById('authContent');
  const creditBadgeEl = document.getElementById('creditBadge');
  const creditContentEl = document.getElementById('creditContent');
  const modelBadgeEl = document.getElementById('modelBadge');
  const modelContentEl = document.getElementById('modelContent');
  const refreshBtn = document.getElementById('refreshBtn');
  const refreshActionBtn = document.getElementById('refreshActionBtn');
  const syncBtn = document.getElementById('syncBtn');
  const authBtn = document.getElementById('authBtn');
  const testBtn = document.getElementById('testBtn');

  refreshBtn.addEventListener('click', () => alma.postMessage({ type: 'refresh' }));
  refreshActionBtn.addEventListener('click', () => alma.postMessage({ type: 'refresh' }));
  syncBtn.addEventListener('click', () => alma.postMessage({ type: 'sync' }));
  authBtn.addEventListener('click', () => alma.postMessage({ type: 'authStatus' }));
  testBtn.addEventListener('click', () => alma.postMessage({ type: 'test' }));

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    return d.toLocaleString();
  }

  function fmtUnixSeconds(sec) {
    if (!sec) return '—';
    const d = new Date(Number(sec) * 1000);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleString();
  }

  function fmtPct(n) {
    const v = Number(n);
    if (!isFinite(v)) return '0';
    return String(Math.round(v * 10) / 10);
  }

  function appendKv(parent, key, value) {
    const row = el('div', 'kv');
    row.appendChild(el('span', 'k', key));
    row.appendChild(el('span', 'v', value));
    parent.appendChild(row);
  }

  function planLabel(snapshot) {
    const p = snapshot.personalPlan;
    if (p && p.type === 'active') {
      return p.remainingPercent !== null && p.remainingPercent !== undefined
        ? '个人套餐 · 剩余 ' + fmtPct(p.remainingPercent) + '%'
        : '个人套餐 · 生效中';
    }
    if (p && p.type === 'unlimited') return '个人套餐 · 无限';
    if (p && p.type === 'noActiveSubscription') return '未订阅个人套餐';
    if (snapshot.planType) return String(snapshot.planType);
    return '—';
  }

  function renderAuth(snapshot, loading) {
    authContentEl.replaceChildren();
    authBadgeEl.className = 'badge';
    if (!snapshot) {
      authBadgeEl.textContent = '—';
      authContentEl.appendChild(el('div', 'hint-box', loading ? '正在读取…' : '暂无数据'));
      return;
    }
    const st = String(snapshot.authState || 'unknown');
    const labels = {
      authenticated: ['已登录', 'ok'],
      unauthenticated: ['未登录', 'warn'],
      unknown: ['未知', ''],
      error: ['检查失败', 'danger'],
    };
    const pair = labels[st] || [st, ''];
    authBadgeEl.textContent = pair[0];
    if (pair[1]) authBadgeEl.className = 'badge ' + pair[1];

    authContentEl.appendChild(
      el('div', 'status-line', st === 'authenticated' ? '已登录 TRAE' : st === 'unauthenticated' ? '尚未登录 TRAE' : pair[0]),
    );
    let sub = '';
    if (st === 'authenticated') {
      const parts = [];
      if (snapshot.release) parts.push('TRAE CLI v' + snapshot.release);
      if (snapshot.accountKind) parts.push('账号类型 ' + snapshot.accountKind);
      sub = parts.join(' · ') || 'TRAE CLI 已登录';
    } else if (st === 'unauthenticated') {
      sub = '请在终端运行 traecli login 完成登录，然后再回来点击“检查登录”。';
    } else {
      sub = snapshot.authDetail || '无法确认登录状态。';
    }
    authContentEl.appendChild(el('div', 'status-sub', sub));
  }

  function renderCredits(snapshot, loading) {
    creditContentEl.replaceChildren();
    creditBadgeEl.className = 'badge';
    if (!snapshot) {
      creditBadgeEl.textContent = '—';
      creditContentEl.appendChild(el('div', 'hint-box', loading ? '正在读取…' : '暂无额度数据'));
      return;
    }
    const c = snapshot.credits || null;
    const grid = el('div', 'usage-grid');
    const cell1 = el('div', 'usage-cell');
    cell1.appendChild(el('div', 'usage-label', 'Credits 余额'));
    if (c && c.unlimited) {
      cell1.appendChild(el('div', 'usage-value', '无限'));
      cell1.appendChild(el('div', 'usage-sub', 'unlimited'));
      creditBadgeEl.textContent = '无限';
      creditBadgeEl.className = 'badge ok';
    } else if (c && c.balance !== null && c.balance !== undefined) {
      cell1.appendChild(el('div', 'usage-value', String(c.balance)));
      cell1.appendChild(el('div', 'usage-sub', 'credits'));
      creditBadgeEl.textContent = '余额 ' + c.balance;
      creditBadgeEl.className = 'badge ok';
    } else {
      cell1.appendChild(el('div', 'usage-value', '—'));
      cell1.appendChild(el('div', 'usage-sub', c && c.hasCredits === false ? '无可用 Credits' : '未返回'));
      creditBadgeEl.textContent = '无数据';
    }
    grid.appendChild(cell1);

    const cell2 = el('div', 'usage-cell');
    cell2.appendChild(el('div', 'usage-label', '套餐'));
    const p = snapshot.personalPlan;
    cell2.appendChild(el('div', 'usage-value', p && p.type === 'active' ? (p.remainingPercent !== null && p.remainingPercent !== undefined ? '剩余 ' + fmtPct(p.remainingPercent) + '%' : '生效中') : p && p.type === 'unlimited' ? '无限' : '未订阅'));
    cell2.appendChild(el('div', 'usage-sub', p && p.endsAt ? '到期 ' + fmtUnixSeconds(p.endsAt) : planLabel(snapshot)));
    grid.appendChild(cell2);

    const cell3 = el('div', 'usage-cell');
    cell3.appendChild(el('div', 'usage-label', 'Agent Plan'));
    const a = snapshot.agentPlan;
    if (a && (a.quota !== null && a.quota !== undefined) && (a.used !== null && a.used !== undefined)) {
      cell3.appendChild(el('div', 'usage-value', fmtPct(a.used) + ' / ' + fmtPct(a.quota)));
      cell3.appendChild(el('div', 'usage-sub', a.addonRemainingAfp !== null && a.addonRemainingAfp !== undefined ? '加购剩余 ' + fmtPct(a.addonRemainingAfp) : (a.resetsAt ? '重置 ' + fmtUnixSeconds(a.resetsAt) : '员工额度')));
    } else {
      cell3.appendChild(el('div', 'usage-value', '—'));
      cell3.appendChild(el('div', 'usage-sub', '不适用'));
    }
    grid.appendChild(cell3);
    creditContentEl.appendChild(grid);

    const windows = Array.isArray(snapshot.rateWindows) ? snapshot.rateWindows : [];
    for (const w of windows) {
      const used = Number(w.usedPercent);
      const usedPct = isFinite(used) ? Math.min(100, Math.max(0, used)) : 0;
      const wrap = el('div', 'window-item');
      const head = el('div', 'window-head');
      head.appendChild(el('span', 'window-name', w.name || w.id || '额度窗口'));
      head.appendChild(el('span', 'window-pct', '已用 ' + fmtPct(usedPct) + '% · 剩余 ' + fmtPct(100 - usedPct) + '%'));
      wrap.appendChild(head);
      const track = el('div', 'bar-track');
      const fill = el('div', 'bar-fill' + (usedPct >= 90 ? ' danger' : usedPct >= 75 ? ' warn' : ''));
      fill.style.width = Math.max(usedPct > 0 ? 1.5 : 0, usedPct) + '%';
      track.appendChild(fill);
      wrap.appendChild(track);
      const sub = el('div', 'window-sub');
      if (w.windowDurationMins) sub.appendChild(el('span', '', '窗口 ' + w.windowDurationMins + ' 分钟'));
      if (w.resetsAt) sub.appendChild(el('span', '', '重置时间：' + fmtUnixSeconds(w.resetsAt)));
      if (sub.childNodes.length > 0) wrap.appendChild(sub);
      creditContentEl.appendChild(wrap);
    }

    const meta = el('div', 'status-sub', '来源：traecli app-server · account/rateLimits/read');
    creditContentEl.appendChild(meta);
  }

  function renderModels(snapshot, loading) {
    modelContentEl.replaceChildren();
    modelBadgeEl.className = 'badge';
    if (!snapshot) {
      modelBadgeEl.textContent = '—';
      modelContentEl.appendChild(el('div', 'hint-box', loading ? '正在读取…' : '暂无数据'));
      return;
    }
    const enabled = Number(snapshot.enabledModelCount || 0);
    const available = Number(snapshot.availableModelCount || 0);
    modelBadgeEl.textContent = available > 0 ? '已启用 ' + enabled + ' / ' + available : '未同步';
    appendKv(modelContentEl, '已启用 / 可用模型', enabled + ' / ' + available + ' 个');
    const levels = Array.isArray(snapshot.thoughtLevels) ? snapshot.thoughtLevels : [];
    appendKv(modelContentEl, '推理强度档位', levels.length ? levels.join(' / ') : '—');
    if (available === 0) {
      modelContentEl.appendChild(
        el('div', 'status-sub', '尚未发现模型，点击下方“同步模型”或运行 Sync TRAE ACP Provider & Models。'),
      );
    }
  }

  function render(state) {
    const loading = Boolean(state && state.loading);
    const snapshot = state && state.snapshot ? state.snapshot : null;
    refreshBtn.disabled = loading;
    refreshActionBtn.disabled = loading;
    refreshBtn.textContent = loading ? '刷新中…' : '刷新';
    refreshActionBtn.textContent = loading ? '刷新中…' : '刷新额度';
    updatedAtEl.textContent = loading
      ? '正在拉取最新状态…'
      : snapshot
        ? '更新于 ' + fmtTime(snapshot.fetchedAt)
        : '尚未更新';

    if (snapshot && !snapshot.ok && snapshot.error) {
      errorBoxEl.style.display = 'block';
      errorBoxEl.textContent = snapshot.error;
    } else {
      errorBoxEl.style.display = 'none';
      errorBoxEl.textContent = '';
    }

    renderAuth(snapshot, loading);
    renderCredits(snapshot, loading);
    renderModels(snapshot, loading);
  }

  alma.onMessage(render);
  alma.postMessage({ type: 'ready' });
</script>
</body>
</html>`;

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

function isExistingDir(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

function redactSecrets(text: string): string {
  return stripAnsi(text)
    .replace(/(sk-[A-Za-z0-9_-]{6})[A-Za-z0-9_-]+/g, '$1***')
    .replace(/(eyJ[A-Za-z0-9_-]{10})[A-Za-z0-9_.-]+/g, '$1***')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***');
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

function resolveNodeExecutable(): string {
  const base = path.basename(process.execPath).toLowerCase();
  if (/^(node|bun)(\.exe)?$/.test(base)) {
    return process.execPath;
  }
  return 'node';
}

function traeBinaryNames(): string[] {
  if (process.platform === 'win32') {
    return ['traex.exe', 'traecli.exe', 'traecli.cmd', 'traecli.bat', 'traecli'];
  }
  return ['traex', 'traecli'];
}

function traeWellKnownDirs(): string[] {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const dirs: string[] = [];
    if (process.env.LOCALAPPDATA) {
      dirs.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'TraeCLI', 'bin'));
    }
    dirs.push(path.join(home, '.trae', 'bin'));
    dirs.push(path.join(home, '.local', 'bin'));
    return dirs;
  }
  return [
    path.join(home, '.local', 'bin'),
    path.join(home, '.trae', 'bin'),
    '/usr/local/bin',
    '/opt/homebrew/bin',
  ];
}

function isTraeBinaryFile(filePath: string): boolean {
  if (!isExistingFile(filePath)) return false;
  if (process.platform !== 'win32') return true;
  return /\.(exe|cmd|bat)$/i.test(filePath) || !path.extname(filePath);
}

function buildTraeInfo(target: string, source: TraeBinaryInfo['source']): TraeBinaryInfo {
  return {
    target,
    version: null,
    source,
    isScript: /\.(cmd|bat)$/i.test(target),
  };
}

function resolveTraeInfo(overridePath?: string): TraeBinaryInfo {
  const cleaned = (overridePath || '').trim();
  if (cleaned) {
    const expanded = expandHome(cleaned);
    if (isExistingDir(expanded)) {
      for (const dir of [expanded, path.join(expanded, 'bin')]) {
        for (const name of traeBinaryNames()) {
          const candidate = path.join(dir, name);
          if (isExistingFile(candidate)) return buildTraeInfo(candidate, 'setting');
        }
      }
    }
    return buildTraeInfo(expanded, 'setting');
  }

  for (const key of ['TRAE_CLI_BIN', 'TRAECLI_BIN']) {
    const fromEnv = (process.env[key] || '').trim();
    if (fromEnv) {
      const expanded = expandHome(fromEnv);
      if (isExistingDir(expanded)) {
        for (const name of traeBinaryNames()) {
          const candidate = path.join(expanded, name);
          if (isExistingFile(candidate)) return buildTraeInfo(candidate, 'env');
        }
      }
      return buildTraeInfo(expanded, 'env');
    }
  }

  const names = traeBinaryNames();
  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    const dir = entry.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isTraeBinaryFile(candidate)) return buildTraeInfo(candidate, 'path');
    }
  }

  for (const dir of traeWellKnownDirs()) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isTraeBinaryFile(candidate)) return buildTraeInfo(candidate, 'default-location');
    }
  }

  return { target: 'traecli', version: null, source: 'path-fallback', isScript: false };
}

function normalizePermissionMode(raw: unknown): PermissionMode {
  const v = String(raw ?? 'auto').trim() as PermissionMode;
  return PERMISSION_MODES.includes(v) ? v : 'auto';
}

function buildAcpFlags(cfg: Pick<PluginConfig, 'permissionMode'>): string[] {
  return ['acp', 'serve', '-c', `permission_mode=${cfg.permissionMode}`];
}

function buildLauncherArgs(extensionPath: string, binaryPath: string, acpFlags: string[]): string[] {
  const launcherScript = path.join(extensionPath, 'trae-launcher.mjs');
  const args = [launcherScript];
  const override = binaryPath.trim();
  if (override) {
    args.push('--binary', expandHome(override));
  }
  args.push('--', ...acpFlags);
  return args;
}

function waitForExit(child: ReturnType<typeof spawn>, timeoutMs = 500): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    child.once('exit', done);
    child.once('close', done);
  });
}

function effortLevelsFromModels(result: any): string[] {
  const levels: string[] = [];
  const add = (v: string) => {
    if (KNOWN_EFFORTS.has(v) && !levels.includes(v)) levels.push(v);
  };
  const available = Array.isArray(result?.models?.availableModels)
    ? result.models.availableModels
    : [];
  for (const m of available) {
    const id = typeof m?.modelId === 'string' ? m.modelId : typeof m?.id === 'string' ? m.id : '';
    if (!id || !id.includes('/')) continue;
    const suffix = id.split('/').pop() || '';
    if (KNOWN_EFFORTS.has(suffix)) add(suffix);
  }
  const order = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  levels.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  return levels;
}

function extractModelsFromSessionNew(result: any): {
  models: AcpProbeModel[];
  currentModel: string | null;
  modes: string[];
  thoughtLevels: string[];
} {
  const modes: string[] = Array.isArray(result?.modes?.availableModes)
    ? result.modes.availableModes
        .map((m: any) => m?.id)
        .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
    : [];

  const configOptions = Array.isArray(result?.configOptions) ? result.configOptions : [];
  const modelOption =
    configOptions.find((o: any) => o?.category === 'model') ??
    configOptions.find((o: any) => o?.id === 'model');
  const thoughtOption =
    configOptions.find((o: any) => o?.category === 'thought_level') ??
    configOptions.find((o: any) => o?.id === 'thought_level');

  let thoughtLevels: string[] = Array.isArray(thoughtOption?.options)
    ? thoughtOption.options
        .map((o: any) => (typeof o?.value === 'string' ? o.value : null))
        .filter((v: unknown): v is string => typeof v === 'string' && v.length > 0)
    : [];
  if (thoughtLevels.length === 0) {
    thoughtLevels = effortLevelsFromModels(result);
  }

  const currentModel: string | null =
    typeof modelOption?.currentValue === 'string'
      ? modelOption.currentValue
      : typeof result?.models?.currentModelId === 'string'
        ? result.models.currentModelId
        : null;

  const models: AcpProbeModel[] = [];
  const seen = new Set<string>();
  const pushModel = (id: unknown, name: unknown, description?: unknown) => {
    if (typeof id !== 'string' || !id.trim() || seen.has(id)) return;
    seen.add(id);
    models.push({
      id,
      name: typeof name === 'string' && name.trim() ? name.trim() : id,
      ...(typeof description === 'string' && description.trim()
        ? { description: description.trim() }
        : {}),
    });
  };

  if (Array.isArray(modelOption?.options) && modelOption.options.length > 0) {
    for (const opt of modelOption.options) {
      if (opt && Array.isArray(opt.options)) {
        for (const sub of opt.options) {
          pushModel(sub?.value, sub?.name, sub?.description);
        }
      } else {
        pushModel(opt?.value, opt?.name, opt?.description);
      }
    }
  } else if (Array.isArray(result?.models?.availableModels)) {
    for (const m of result.models.availableModels) {
      pushModel(m?.modelId ?? m?.id, m?.name, m?.description);
    }
  }

  return { models, currentModel, modes, thoughtLevels };
}

async function probeTraeAcp(
  nodeExe: string,
  launcherArgs: string[],
  options: { timeoutMs?: number } = {},
): Promise<AcpProbeResult> {
  const { timeoutMs = 30000 } = options;

  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(nodeExe, launcherArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (err) {
    return {
      ok: false,
      discoveredModelCount: 0,
      models: [],
      modes: [],
      thoughtLevels: [],
      currentModel: null,
      agentInfo: null,
      error: `Failed to spawn traecli acp: ${errorMessage(err)}`,
    };
  }

  let settled = false;
  let stdoutBuf = '';
  let stderrBuf = '';
  let agentInfo: AcpProbeResult['agentInfo'] = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const send = (payload: Record<string, unknown>) => {
    if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) return;
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Ignore write errors during shutdown.
    }
  };

  let resolvePromise!: (value: AcpProbeResult) => void;
  const resultPromise = new Promise<AcpProbeResult>((resolve) => {
    resolvePromise = resolve;
  });

  const finish = async (result: AcpProbeResult) => {
    if (settled) return;
    settled = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    try {
      child.stdin?.end();
    } catch {
      // Ignore.
    }
    try {
      child.kill();
    } catch {
      // Ignore.
    }
    await waitForExit(child, 500);
    resolvePromise(result);
  };

  timer = setTimeout(() => {
    void finish({
      ok: false,
      discoveredModelCount: 0,
      models: [],
      modes: [],
      thoughtLevels: [],
      currentModel: null,
      agentInfo,
      error: `ACP probe timed out after ${timeoutMs}ms${stderrBuf ? `: ${redactSecrets(stderrBuf).slice(0, 240)}` : ''}`,
    });
  }, timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  child.stderr?.on('data', (chunk) => {
    stderrBuf += String(chunk);
    if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
  });

  child.stdout?.on('data', (chunk) => {
    if (settled) return;
    stdoutBuf += String(chunk);
    const lines = stdoutBuf.split('\n');
    stdoutBuf = lines.pop() ?? '';

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }

      if (msg.id === 1) {
        if (msg.error) {
          void finish({
            ok: false,
            discoveredModelCount: 0,
            models: [],
            modes: [],
            thoughtLevels: [],
            currentModel: null,
            agentInfo: null,
            error: `initialize error: ${msg.error.message || JSON.stringify(msg.error)}`,
          });
          return;
        }
        agentInfo = msg.result?.agentInfo ?? null;
        send({
          jsonrpc: '2.0',
          id: 2,
          method: 'session/new',
          params: { cwd: process.cwd(), mcpServers: [] },
        });
      } else if (msg.id === 2) {
        if (msg.error) {
          void finish({
            ok: false,
            discoveredModelCount: 0,
            models: [],
            modes: [],
            thoughtLevels: [],
            currentModel: null,
            agentInfo,
            error: `session/new error: ${msg.error.message || JSON.stringify(msg.error)}`,
          });
          return;
        }
        const extracted = extractModelsFromSessionNew(msg.result);
        void finish({
          ok: true,
          discoveredModelCount: extracted.models.length,
          models: extracted.models,
          modes: extracted.modes,
          thoughtLevels: extracted.thoughtLevels,
          currentModel: extracted.currentModel,
          agentInfo,
        });
      }
    }
  });

  child.on('error', (err) => {
    void finish({
      ok: false,
      discoveredModelCount: 0,
      models: [],
      modes: [],
      thoughtLevels: [],
      currentModel: null,
      agentInfo,
      error: `traecli acp process error: ${errorMessage(err)}`,
    });
  });

  child.on('exit', (code, signal) => {
    if (!settled) {
      void finish({
        ok: false,
        discoveredModelCount: 0,
        models: [],
        modes: [],
        thoughtLevels: [],
        currentModel: null,
        agentInfo,
        error: `traecli acp exited early (code=${code}, signal=${signal})${stderrBuf ? `: ${redactSecrets(stderrBuf).slice(0, 240)}` : ''}`,
      });
    }
  });

  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: 1,
      clientInfo: { name: 'alma', title: 'Alma', version: '1.0.0' },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
    },
  });

  return resultPromise;
}

function parseVersionFromUserAgent(userAgent: unknown): string | null {
  if (typeof userAgent !== 'string') return null;
  const m = userAgent.match(/(\d+\.\d+\.\d+)/);
  return m ? m[1] : null;
}

async function probeTraeAppServer(
  info: TraeBinaryInfo,
  timeoutMs = 25000,
): Promise<TraeAppServerResult> {
  if (info.source === 'path-fallback' && !isExistingFile(info.target)) {
    return { ok: false, version: null, account: null, rateLimits: null, error: `TRAE CLI binary not found (tried ${info.target})` };
  }

  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(info.target, ['app-server', '--listen', 'stdio://'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: process.platform === 'win32' && info.isScript,
    });
  } catch (err) {
    return { ok: false, version: null, account: null, rateLimits: null, error: `Failed to spawn traecli app-server: ${errorMessage(err)}` };
  }

  let settled = false;
  let stdoutBuf = '';
  let stderrBuf = '';
  let version: string | null = null;
  let account: any = null;
  let rateLimits: any = null;
  let gotAccount = false;
  let gotRateLimits = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const send = (payload: Record<string, unknown>) => {
    if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) return;
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Ignore write errors during shutdown.
    }
  };

  let resolvePromise!: (value: TraeAppServerResult) => void;
  const resultPromise = new Promise<TraeAppServerResult>((resolve) => {
    resolvePromise = resolve;
  });

  const finish = async (result: TraeAppServerResult) => {
    if (settled) return;
    settled = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    try {
      child.stdin?.end();
    } catch {
      // Ignore.
    }
    try {
      child.kill();
    } catch {
      // Ignore.
    }
    await waitForExit(child, 500);
    resolvePromise(result);
  };

  const maybeDone = () => {
    if (gotAccount && gotRateLimits) {
      void finish({ ok: true, version, account, rateLimits });
    }
  };

  timer = setTimeout(() => {
    void finish({
      ok: false,
      version,
      account,
      rateLimits,
      error: `traecli app-server timed out after ${timeoutMs}ms${stderrBuf ? `: ${redactSecrets(stderrBuf).slice(0, 240)}` : ''}`,
    });
  }, timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  child.stderr?.on('data', (chunk) => {
    stderrBuf += String(chunk);
    if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
  });

  child.stdout?.on('data', (chunk) => {
    if (settled) return;
    stdoutBuf += String(chunk);
    const lines = stdoutBuf.split('\n');
    stdoutBuf = lines.pop() ?? '';

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }

      if (msg.id === 1) {
        if (msg.error) {
          void finish({
            ok: false,
            version,
            account,
            rateLimits,
            error: `app-server initialize error: ${msg.error.message || JSON.stringify(msg.error)}`,
          });
          return;
        }
        version = parseVersionFromUserAgent(msg.result?.userAgent) || version;
        send({ jsonrpc: '2.0', method: 'initialized', params: {} });
        send({
          jsonrpc: '2.0',
          id: 10,
          method: 'account/read',
          params: { refreshToken: false },
        });
        send({ jsonrpc: '2.0', id: 11, method: 'account/rateLimits/read' });
      } else if (msg.id === 10) {
        gotAccount = true;
        if (!msg.error) {
          account = msg.result?.account ?? null;
        }
        maybeDone();
      } else if (msg.id === 11) {
        gotRateLimits = true;
        if (!msg.error) {
          rateLimits = msg.result ?? null;
        }
        maybeDone();
      }
    }
  });

  child.on('error', (err) => {
    void finish({
      ok: false,
      version,
      account,
      rateLimits,
      error: `traecli app-server process error: ${errorMessage(err)}`,
    });
  });

  child.on('exit', (code, signal) => {
    if (!settled) {
      void finish({
        ok: false,
        version,
        account,
        rateLimits,
        error: `traecli app-server exited early (code=${code}, signal=${signal})${stderrBuf ? `: ${redactSecrets(stderrBuf).slice(0, 240)}` : ''}`,
      });
    }
  });

  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      clientInfo: { name: 'alma', title: 'Alma', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    },
  });

  return resultPromise;
}

function buildRateWindows(rateLimits: any): TraeRateWindow[] {
  const out: TraeRateWindow[] = [];
  const add = (id: string, label: string, win: any) => {
    if (!win || typeof win !== 'object') return;
    const used = Number(win.usedPercent);
    if (!Number.isFinite(used)) return;
    out.push({
      id,
      name: label,
      usedPercent: used,
      windowDurationMins:
        typeof win.windowDurationMins === 'number' && Number.isFinite(win.windowDurationMins)
          ? win.windowDurationMins
          : null,
      resetsAt:
        typeof win.resetsAt === 'number' && Number.isFinite(win.resetsAt) ? win.resetsAt : null,
    });
  };

  const buckets = rateLimits?.rateLimitsByLimitId;
  if (buckets && typeof buckets === 'object') {
    for (const [limitId, snap] of Object.entries<any>(buckets)) {
      if (!snap || typeof snap !== 'object') continue;
      const prefix = limitId === 'trae_personal' ? '' : `${limitId} `;
      add(`${limitId}:primary`, `${prefix}${snap.limitName || '主窗口'}`, snap.primary);
      add(`${limitId}:secondary`, `${prefix}${snap.limitName || '次窗口'}`, snap.secondary);
    }
  } else if (rateLimits?.rateLimits) {
    const snap = rateLimits.rateLimits;
    add('primary', snap.limitName || '主窗口', snap.primary);
    add('secondary', snap.limitName || '次窗口', snap.secondary);
  }
  return out;
}

function parseCredits(rateLimits: any): TraeCredits | null {
  const snap = rateLimits?.rateLimits;
  const credits = snap && typeof snap === 'object' ? snap.credits : null;
  if (!credits || typeof credits !== 'object') return null;
  const balance =
    typeof credits.balance === 'string' && credits.balance.trim()
      ? credits.balance.trim()
      : typeof credits.balance === 'number'
        ? String(credits.balance)
        : null;
  return {
    hasCredits: Boolean(credits.hasCredits),
    unlimited: Boolean(credits.unlimited),
    balance,
  };
}

function parsePersonalPlan(rateLimits: any, planType: string | null): TraePersonalPlan | null {
  const p = rateLimits?.personalPlan;
  if (p && typeof p === 'object' && typeof p.type === 'string') {
    if (p.type === 'active') {
      return {
        type: 'active',
        remainingPercent:
          typeof p.remainingPercent === 'number' && Number.isFinite(p.remainingPercent)
            ? p.remainingPercent
            : null,
        endsAt: typeof p.endsAt === 'number' && Number.isFinite(p.endsAt) ? p.endsAt : null,
      };
    }
    return { type: p.type, remainingPercent: null, endsAt: null };
  }
  if (planType) {
    return { type: planType, remainingPercent: null, endsAt: null };
  }
  return null;
}

function parseAgentPlan(rateLimits: any): TraeAgentPlan | null {
  const a = rateLimits?.agentPlan;
  if (!a || typeof a !== 'object') return null;
  const p = a.currentPeriod && typeof a.currentPeriod === 'object' ? a.currentPeriod : null;
  return {
    quota: p && typeof p.quota === 'number' && Number.isFinite(p.quota) ? p.quota : null,
    used: p && typeof p.used === 'number' && Number.isFinite(p.used) ? p.used : null,
    resetsAt: p && typeof p.resetsAt === 'number' && Number.isFinite(p.resetsAt) ? p.resetsAt : null,
    addonRemainingAfp:
      typeof a.addonRemainingAfp === 'number' && Number.isFinite(a.addonRemainingAfp)
        ? a.addonRemainingAfp
        : null,
  };
}

function planText(snapshot: TraeQuotaSnapshot): string {
  const p = snapshot.personalPlan;
  if (p) {
    if (p.type === 'active') {
      return p.remainingPercent !== null
        ? `个人套餐剩余 ${p.remainingPercent}%`
        : '个人套餐生效中';
    }
    if (p.type === 'unlimited') return '个人套餐无限';
    if (p.type === 'noActiveSubscription') return '未订阅套餐';
    return p.type;
  }
  return snapshot.planType ? `套餐 ${snapshot.planType}` : '套餐未知';
}

function creditsText(snapshot: TraeQuotaSnapshot): string {
  const c = snapshot.credits;
  if (!c) return 'Credits 未知';
  if (c.unlimited) return 'Credits 无限';
  if (c.balance !== null) return `余额 ${c.balance} credits`;
  return c.hasCredits ? 'Credits 可用' : '无可用 Credits';
}

function formatStatusBarText(snapshot: TraeQuotaSnapshot | null): string {
  if (!snapshot) return 'TRAE: 加载中...';
  if (!snapshot.ok) return 'TRAE: 异常';
  if (snapshot.authState === 'authenticated') {
    const c = snapshot.credits;
    if (c && c.unlimited) return 'TRAE: 已登录 · Credits 无限';
    if (c && c.balance !== null) return `TRAE: 已登录 · 余额 ${c.balance}`;
    return 'TRAE: 已登录';
  }
  if (snapshot.authState === 'unauthenticated') return 'TRAE: 未登录';
  return 'TRAE: 登录未知';
}

function formatTooltip(snapshot: TraeQuotaSnapshot | null): string {
  if (!snapshot) return '正在读取 TRAE 登录状态与 Credits 余额…';
  if (!snapshot.ok) return `TRAE 状态刷新失败：${snapshot.error || '未知错误'}`;
  const lines: string[] = [];
  lines.push(
    `登录状态：${snapshot.authState}${snapshot.accountKind ? `（${snapshot.accountKind}）` : ''}` +
      (snapshot.authDetail ? ` — ${snapshot.authDetail}` : ''),
  );
  lines.push(`TRAE CLI：${snapshot.release ? `v${snapshot.release}` : '版本未知'}`);
  lines.push(`Credits：${creditsText(snapshot)}`);
  lines.push(`套餐：${planText(snapshot)}`);
  const a = snapshot.agentPlan;
  if (a && a.quota !== null && a.used !== null) {
    lines.push(
      `Agent Plan：已用 ${a.used} / ${a.quota}` +
        (a.addonRemainingAfp !== null ? `（加购剩余 ${a.addonRemainingAfp}）` : ''),
    );
  }
  for (const w of snapshot.rateWindows) {
    lines.push(`${w.name}：已用 ${w.usedPercent}%`);
  }
  lines.push(
    `模型：已启用 ${snapshot.enabledModelCount} / 可用 ${snapshot.availableModelCount}` +
      (snapshot.thoughtLevels.length > 0 ? ` · 推理档位：${snapshot.thoughtLevels.join('/')}` : ''),
  );
  lines.push(`更新于：${new Date(snapshot.fetchedAt).toLocaleString()}`);
  return lines.join('\n');
}

function formatNotificationSummary(snapshot: TraeQuotaSnapshot): string {
  if (!snapshot.ok) return `TRAE 状态刷新失败：${snapshot.error || '未知错误'}`;
  if (snapshot.authState === 'unauthenticated') {
    return 'TRAE 未登录（请在终端运行 traecli login）';
  }
  const parts: string[] = ['TRAE 已登录', creditsText(snapshot), planText(snapshot)];
  for (const w of snapshot.rateWindows) {
    parts.push(`${w.name} 已用 ${w.usedPercent}%`);
  }
  if (snapshot.availableModelCount > 0) {
    parts.push(`模型 ${snapshot.enabledModelCount}/${snapshot.availableModelCount}`);
  }
  return parts.join(' · ');
}

export async function activate(context: any): Promise<Disposable> {
  let disposed = false;
  let startupTimer: ReturnType<typeof setTimeout> | null = null;
  let initialQuotaTimer: ReturnType<typeof setTimeout> | null = null;
  let quotaInterval: ReturnType<typeof setInterval> | null = null;
  let opQueue: Promise<unknown> = Promise.resolve();
  let suppressSettingsSync = false;
  let quotaLoading = false;
  let quotaInFlight: Promise<TraeQuotaSnapshot> | null = null;
  let lastQuotaSnapshot: TraeQuotaSnapshot | null = null;

  const disposables: Disposable[] = [];

  function enqueueTraeOp<T>(fn: () => Promise<T>): Promise<T> {
    const next = opQueue.then(fn, fn);
    opQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  const getConfig = (): PluginConfig => {
    const providerIdRaw = String(context.settings.get('providerId', 'trae-acp') ?? 'trae-acp');
    const providerId = providerIdRaw.trim() || 'trae-acp';
    const providerNameRaw = String(
      context.settings.get('providerName', 'TRAE CLI (ACP)') ?? 'TRAE CLI (ACP)',
    );
    const providerName = providerNameRaw.trim() || 'TRAE CLI (ACP)';
    const binaryPath = String(context.settings.get('binaryPath', '') ?? '');
    const permissionMode = normalizePermissionMode(context.settings.get('permissionMode', 'auto'));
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
      permissionMode,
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
    const nodeExe = resolveNodeExecutable();
    const info = resolveTraeInfo(cfg.binaryPath);
    const acpFlags = buildAcpFlags(cfg);
    const launcherArgs = buildLauncherArgs(context.extensionPath, cfg.binaryPath, acpFlags);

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
          acpCommand: nodeExe,
          acpArgs: launcherArgs,
        }),
      });
      action = 'created';
      context.logger.info(
        `Created ACP provider '${cfg.providerId}' (${cfg.providerName}) using ${info.target} (${info.source})`,
      );
    } else {
      await almaApiRequest(`/api/providers/${encodeURIComponent(cfg.providerId)}`, {
        method: 'PUT',
        body: JSON.stringify({
          name: cfg.providerName,
          apiKey: existing.apiKey || 'acp-provider',
          acpCommand: nodeExe,
          acpArgs: launcherArgs,
          enabled: existing.enabled ?? true,
        }),
      });
      action = 'updated';
      context.logger.info(
        `Updated ACP provider '${cfg.providerId}' (${cfg.providerName}) using ${info.target} (${info.source})`,
      );
    }

    const existingModels: string[] = Array.isArray(existing?.models) ? existing.models : [];
    let discoveredCount = Array.isArray(existing?.availableModels)
      ? existing.availableModels.length
      : 0;
    let enabledCount = existingModels.length;
    let authWarning: string | undefined;
    let modelFetchError: string | undefined;

    const shouldAutoEnable = (isFallbackOnly: boolean) =>
      cfg.autoEnableNewModels &&
      (existingModels.length === 0 ||
        (!isFallbackOnly && existingModels.length === 1 && existingModels[0] === 'default'));

    if (refreshModels) {
      try {
        const fetchRes = await almaApiRequest(
          `/api/providers/${encodeURIComponent(cfg.providerId)}/models/fetch`,
          { method: 'POST' },
        );
        const discoveredIds: string[] = Array.isArray(fetchRes?.data)
          ? fetchRes.data.filter(
              (id: unknown): id is string => typeof id === 'string' && id.length > 0,
            )
          : Array.isArray(fetchRes?.models)
            ? fetchRes.models
                .map((m: any) => m?.id)
                .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
            : [];

        discoveredCount = discoveredIds.length;
        const isFallbackOnly = discoveredIds.length === 1 && discoveredIds[0] === 'default';

        if (discoveredIds.length > 0 && shouldAutoEnable(isFallbackOnly)) {
          const nextEnabled = discoveredIds;
          await almaApiRequest(`/api/providers/${encodeURIComponent(cfg.providerId)}/models`, {
            method: 'PUT',
            body: JSON.stringify({ models: nextEnabled }),
          });
          enabledCount = nextEnabled.length;
          context.logger.info(
            `Enabled ${enabledCount}/${discoveredCount} discovered models for '${cfg.providerId}'`,
          );
        }

        if (isFallbackOnly) {
          authWarning =
            'TRAE ACP connected, but returned no models (fallback "default" only). Run "traecli login" in a terminal and sync again.';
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
            `Alma /models/fetch timed out for '${cfg.providerId}', falling back to direct 45s ACP probe...`,
          );
          const probe = await probeTraeAcp(nodeExe, launcherArgs, { timeoutMs: 45000 });
          if (probe.ok) {
            if (probe.models.length > 0) {
              const discoveredIds = probe.models.map((m) => m.id);
              const nextEnabled = shouldAutoEnable(false) ? discoveredIds : existingModels;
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
                'TRAE ACP connected, but returned no models (fallback "default" only). Run "traecli login" in a terminal and sync again.';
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
                `TRAE ACP provider ${action}, but model discovery failed (${modelFetchError}).`,
                { type: 'warning', duration: 6500 },
              );
            }
          }
        } else {
          modelFetchError = fetchErr;
          context.logger.warn(`Model discovery failed for '${cfg.providerId}': ${modelFetchError}`);
          if (notify) {
            context.ui.showNotification(
              `TRAE ACP provider ${action}, but model discovery failed (${modelFetchError}).`,
              { type: 'warning', duration: 6500 },
            );
          }
        }
      }
    }

    if (notify && !authWarning && !modelFetchError) {
      const summary = refreshModels
        ? `TRAE ACP ${action}: ${discoveredCount} models discovered (${enabledCount} enabled, args: ${acpFlags.join(' ')}).`
        : `TRAE ACP ${action} (args: ${acpFlags.join(' ')}).`;
      context.ui.showNotification(summary, { type: 'success' });
    }

    return {
      ok: true,
      action,
      providerId: cfg.providerId,
      providerName: cfg.providerName,
      nodeExecutable: nodeExe,
      target: info.target,
      targetSource: info.source,
      release: info.version,
      acpArgs: acpFlags,
      discoveredCount,
      enabledCount,
      ...(authWarning ? { authWarning } : {}),
      ...(modelFetchError ? { modelFetchError } : {}),
    };
  }

  function syncProvider(options: SyncOptions = {}): Promise<SyncResult> {
    return enqueueTraeOp(() => doSyncProvider(options));
  }

  async function collectQuotaSnapshot(): Promise<TraeQuotaSnapshot> {
    const cfg = getConfig();
    const info = resolveTraeInfo(cfg.binaryPath);
    const fetchedAt = new Date().toISOString();

    let probe = await probeTraeAppServer(info, 25000);
    if (!probe.ok && !disposed) {
      await sleep(900);
      probe = await probeTraeAppServer(info, 25000);
    }

    let authState = 'unknown';
    let authDetail: string | null = null;
    let accountKind: string | null = null;
    let credits: TraeCredits | null = null;
    let planType: string | null = null;
    let personalPlan: TraePersonalPlan | null = null;
    let agentPlan: TraeAgentPlan | null = null;
    let rateWindows: TraeRateWindow[] = [];

    if (probe.ok) {
      const account = probe.account;
      if (account && typeof account === 'object') {
        authState = 'authenticated';
        accountKind = typeof account.accountKind === 'string' ? account.accountKind : null;
      } else {
        authState = 'unauthenticated';
        authDetail = 'Run "traecli login" in a terminal to sign in.';
      }
      credits = parseCredits(probe.rateLimits);
      planType =
        typeof probe.rateLimits?.rateLimits?.planType === 'string'
          ? probe.rateLimits.rateLimits.planType
          : null;
      personalPlan = parsePersonalPlan(probe.rateLimits, planType);
      agentPlan = parseAgentPlan(probe.rateLimits);
      rateWindows = buildRateWindows(probe.rateLimits);
    } else {
      authState = 'error';
      authDetail = probe.error || 'app-server probe failed';
    }

    let enabledModelCount = lastQuotaSnapshot?.enabledModelCount ?? 0;
    let availableModelCount = lastQuotaSnapshot?.availableModelCount ?? 0;
    let thoughtLevels: string[] = lastQuotaSnapshot?.thoughtLevels ?? [];

    try {
      const providers = (await almaApiRequest('/api/providers', { method: 'GET' })) || [];
      const provider = Array.isArray(providers)
        ? providers.find((p: any) => p && p.id === cfg.providerId)
        : undefined;
      if (provider) {
        enabledModelCount = Array.isArray(provider.models) ? provider.models.length : 0;
        const avail: any[] = Array.isArray(provider.availableModels)
          ? provider.availableModels
          : [];
        availableModelCount = avail.length;
        const order = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
        const union = new Set<string>();
        for (const m of avail) {
          const eff = m?.capabilities?.acpEffortLevels;
          if (Array.isArray(eff)) {
            for (const v of eff) if (typeof v === 'string' && v) union.add(v);
          }
        }
        if (union.size > 0) {
          thoughtLevels = Array.from(union).sort((a, b) => {
            const ia = order.indexOf(a);
            const ib = order.indexOf(b);
            return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
          });
        }
      }
    } catch (err) {
      context.logger.debug?.(`Failed to read TRAE provider state: ${errorMessage(err)}`);
    }

    const snapshot: TraeQuotaSnapshot = {
      ok: probe.ok,
      fetchedAt,
      release: probe.version,
      authState,
      authDetail,
      accountKind,
      credits,
      planType,
      personalPlan,
      agentPlan,
      rateWindows,
      enabledModelCount,
      availableModelCount,
      thoughtLevels,
      summary: '',
      ...(probe.ok ? {} : { error: probe.error || 'app-server probe failed' }),
    };
    snapshot.summary = formatNotificationSummary(snapshot);
    return snapshot;
  }

  const statusItem = context.ui.createStatusBarItem({
    id: 'quota',
    alignment: 'right',
    priority: 21,
  });
  statusItem.icon = TRAE_SVG_ICON;
  statusItem.command = `${context.id}.quota`;
  disposables.push(statusItem);

  const quotaPanel = context.ui.createPanel({
    id: 'quota-panel',
    title: 'TRAE 登录与额度',
    icon: TRAE_SVG_ICON,
    html: QUOTA_PANEL_HTML,
  });
  disposables.push(quotaPanel);

  const getPanelState = () => ({
    loading: quotaLoading,
    snapshot: lastQuotaSnapshot,
  });

  const applyStatusItem = (snapshot: TraeQuotaSnapshot | null) => {
    if (disposed) return;
    statusItem.text = formatStatusBarText(snapshot);
    statusItem.tooltip = formatTooltip(snapshot);
  };

  try {
    const cached = await context.storage.local.get(QUOTA_STORAGE_KEY, null);
    if (cached && typeof cached === 'object' && typeof cached.fetchedAt === 'string') {
      lastQuotaSnapshot = cached as TraeQuotaSnapshot;
      applyStatusItem(lastQuotaSnapshot);
    }
  } catch (err) {
    context.logger.debug?.(`Failed to load cached TRAE snapshot: ${errorMessage(err)}`);
  }

  function refreshQuota(options: { notify?: boolean } = {}): Promise<TraeQuotaSnapshot> {
    if (quotaInFlight) {
      return quotaInFlight;
    }
    const { notify = false } = options;
    quotaLoading = true;
    if (!lastQuotaSnapshot && !disposed) {
      statusItem.text = 'TRAE: 加载中...';
      statusItem.tooltip = '正在读取 TRAE 登录状态与 Credits 余额…';
    }
    if (!disposed) {
      quotaPanel.postMessage(getPanelState());
    }

    const task = enqueueTraeOp(async () => {
      return await collectQuotaSnapshot();
    })
      .then(async (snapshot) => {
        quotaLoading = false;
        lastQuotaSnapshot = snapshot;
        if (snapshot.ok) {
          try {
            await context.storage.local.set(QUOTA_STORAGE_KEY, snapshot);
          } catch (err) {
            context.logger.debug?.(`Failed to persist TRAE snapshot: ${errorMessage(err)}`);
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
        const cfg = getConfig();
        const failed: TraeQuotaSnapshot = {
          ok: false,
          fetchedAt: new Date().toISOString(),
          release: resolveTraeInfo(cfg.binaryPath).version,
          authState: 'error',
          authDetail: errorMessage(err),
          accountKind: null,
          credits: null,
          planType: null,
          personalPlan: null,
          agentPlan: null,
          rateWindows: [],
          enabledModelCount: lastQuotaSnapshot?.enabledModelCount ?? 0,
          availableModelCount: lastQuotaSnapshot?.availableModelCount ?? 0,
          thoughtLevels: lastQuotaSnapshot?.thoughtLevels ?? [],
          summary: '',
          error: errorMessage(err),
        };
        failed.summary = formatNotificationSummary(failed);
        if (!disposed) {
          applyStatusItem(failed);
          quotaPanel.postMessage(getPanelState());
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
    } else if (msg.type === 'test') {
      void context.commands.execute(`${context.id}.test`).catch((err: unknown) => {
        context.logger.warn(`Panel test failed: ${errorMessage(err)}`);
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
            context.logger.debug?.(`Periodic TRAE quota refresh failed: ${errorMessage(err)}`);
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
      title: 'Show TRAE Login & Credits',
      description: 'Open TRAE login status & credits side panel and refresh',
      handler: async () => {
        quotaPanel.show();
        quotaPanel.postMessage(getPanelState());
        return await refreshQuota({ notify: false });
      },
    }),
  );

  disposables.push(
    context.commands.register('refreshQuota', {
      title: 'Refresh TRAE Login & Credits',
      description: 'Refresh TRAE login status, credits balance and plan',
      handler: async (opts?: { silent?: boolean }) => {
        return await refreshQuota({ notify: opts?.silent !== true });
      },
    }),
  );

  disposables.push(
    context.commands.register('sync', {
      title: 'Sync TRAE ACP Provider & Models',
      description: 'Create/update TRAE ACP provider and discover models & reasoning effort levels',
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
      title: 'Check TRAE Login Status',
      description: 'Probe TRAE app-server account/rateLimits and ACP session readiness',
      handler: async () => {
        return await enqueueTraeOp(async () => {
          const cfg = getConfig();
          const nodeExe = resolveNodeExecutable();
          const info = resolveTraeInfo(cfg.binaryPath);
          const acpFlags = buildAcpFlags(cfg);
          const launcherArgs = buildLauncherArgs(context.extensionPath, cfg.binaryPath, acpFlags);

          const app = await probeTraeAppServer(info, 25000);
          const probe = await probeTraeAcp(nodeExe, launcherArgs, { timeoutMs: 30000 });
          const authenticated = app.ok && Boolean(app.account);
          const state = !app.ok ? 'error' : authenticated ? 'authenticated' : 'unauthenticated';
          const credits = app.ok ? parseCredits(app.rateLimits) : null;

          const summary = authenticated
            ? `TRAE ready (v${app.version || probe.agentInfo?.version || info.version || '?'}, ` +
              `account: ${app.account?.accountKind || 'unknown'}, ` +
              `credits: ${credits && credits.unlimited ? 'unlimited' : credits && credits.balance !== null ? credits.balance : 'n/a'}, ` +
              `models: ${probe.discoveredModelCount}${probe.thoughtLevels.length ? `, effort: ${probe.thoughtLevels.join('/')}` : ''}).`
            : state === 'unauthenticated'
              ? 'TRAE needs login. Run "traecli login" in a terminal and sign in.'
              : probe.error && !app.ok
                ? `TRAE check failed: ${app.error || probe.error}`
                : `TRAE not ready (auth: ${state}). ${app.error || probe.error || ''}`.trim();

          const result: AuthResult = {
            authenticated,
            state,
            authDetail: app.error || null,
            accountKind: app.account?.accountKind ?? null,
            creditsBalance: credits && !credits.unlimited ? credits.balance : null,
            planType: app.rateLimits?.rateLimits?.planType ?? null,
            discoveredModelCount: probe.discoveredModelCount,
            thoughtLevels: probe.thoughtLevels,
            modes: probe.modes,
            currentModel: probe.currentModel,
            agentInfo: probe.agentInfo,
            release: app.version || probe.agentInfo?.version || info.version || null,
            command: info.target,
            summary,
            ...(probe.error ? { probeError: probe.error } : {}),
          };

          context.ui.showNotification(summary, {
            type: authenticated ? 'success' : 'warning',
            duration: authenticated ? 4500 : 7000,
          });
          return result;
        });
      },
    }),
  );

  disposables.push(
    context.commands.register('test', {
      title: 'Test TRAE ACP Connection',
      description: 'Verify Alma can initialize a TRAE ACP session',
      handler: async () => {
        return await enqueueTraeOp(async () => {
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
              `TRAE ACP connection OK${latency ? ` (${latency}ms)` : ''}.`,
              { type: 'success' },
            );
          } else {
            context.ui.showNotification(
              `TRAE ACP connection failed: ${result?.error || JSON.stringify(result)}`,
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
      title: 'Configure TRAE ACP Options',
      description: 'Select permission mode preset or model auto-enable behavior',
      handler: async () => {
        const cfg = getConfig();
        const picked = await context.ui.showQuickPick(
          CONFIGURE_PRESETS.map((preset) => ({
            label: preset.label,
            description: preset.description,
            value: preset.value,
            detail:
              (preset.apply.permissionMode && preset.apply.permissionMode === cfg.permissionMode) ||
              (preset.apply.autoEnableNewModels !== undefined &&
                preset.apply.autoEnableNewModels === cfg.autoEnableNewModels)
                ? 'Currently active'
                : undefined,
          })),
          {
            title: 'TRAE ACP Options',
            placeholder: `Select preset (permissionMode=${cfg.permissionMode}, autoEnable=${cfg.autoEnableNewModels})`,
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
          if (chosen.apply.permissionMode !== undefined) {
            await context.settings.update('permissionMode', chosen.apply.permissionMode);
          }
          if (chosen.apply.autoEnableNewModels !== undefined) {
            await context.settings.update('autoEnableNewModels', chosen.apply.autoEnableNewModels);
          }
        } finally {
          suppressSettingsSync = false;
        }

        const syncRes = await syncProvider({ notify: true, refreshModels: false });
        return { preset: chosen.value, applied: chosen.apply, sync: syncRes };
      },
    }),
  );

  disposables.push(
    context.commands.register('remove', {
      title: 'Remove TRAE ACP Provider',
      description: 'Delete the managed TRAE ACP provider from Alma',
      handler: async (opts?: { force?: boolean }) => {
        const cfg = getConfig();
        if (opts?.force !== true) {
          const confirmed = await context.ui.showConfirmDialog(
            `Remove provider "${cfg.providerName}" (${cfg.providerId}) from Alma?`,
            {
              title: 'Remove TRAE ACP Provider',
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
        context.ui.showNotification(`Removed TRAE ACP provider "${cfg.providerId}".`, {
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
      change.key === 'permissionMode'
    ) {
      const shouldRefreshQuota = change.key === 'binaryPath';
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

  if (getConfig().showQuotaStatusBar) {
    statusItem.show();
  } else {
    statusItem.hide();
  }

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
      context.logger.debug?.(`Initial TRAE quota refresh failed: ${errorMessage(err)}`);
    });
  }, 1200);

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
