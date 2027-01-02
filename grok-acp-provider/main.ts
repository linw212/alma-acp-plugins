import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';

const QUOTA_STORAGE_KEY = 'lastQuotaSnapshot';

const PERMISSION_MODES = [
  'auto',
  'default',
  'acceptEdits',
  'dontAsk',
  'bypassPermissions',
  'plan',
  'config',
] as const;
type PermissionMode = (typeof PERMISSION_MODES)[number];

const KNOWN_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

const CONFIGURE_PRESETS: Array<{
  label: string;
  description: string;
  value: string;
  apply: Partial<{ permissionMode: PermissionMode; autoEnableNewModels: boolean }>;
}> = [
  {
    label: 'Permission Mode: Auto (default)',
    description: 'Workspace write; eligible approvals routed through the auto-reviewer (--permission-mode auto)',
    value: 'mode-auto',
    apply: { permissionMode: 'auto' },
  },
  {
    label: 'Permission Mode: Default (Workspace Edit)',
    description: 'Read/edit workspace files; approval required for internet or outside edits',
    value: 'mode-default',
    apply: { permissionMode: 'default' },
  },
  {
    label: 'Permission Mode: Accept Edits',
    description: 'Automatically accept file edit permissions for the session',
    value: 'mode-acceptEdits',
    apply: { permissionMode: 'acceptEdits' },
  },
  {
    label: 'Permission Mode: Plan',
    description: 'Inspect the workspace and propose a plan without making changes',
    value: 'mode-plan',
    apply: { permissionMode: 'plan' },
  },
  {
    label: 'Permission Mode: Do Not Ask',
    description: 'Do not prompt for permissions (denied requests fail)',
    value: 'mode-dontAsk',
    apply: { permissionMode: 'dontAsk' },
  },
  {
    label: 'Permission Mode: Bypass Permissions',
    description: 'Skip permission prompts entirely (use with care)',
    value: 'mode-bypassPermissions',
    apply: { permissionMode: 'bypassPermissions' },
  },
  {
    label: 'Permission Mode: Config file (~/.grok/config.toml)',
    description: 'Do not pass --permission-mode; inherit the CLI default from your grok config',
    value: 'mode-config',
    apply: { permissionMode: 'config' },
  },
  {
    label: 'Auto-enable Models: ON (enable all discovered on first sync)',
    description: 'Automatically enable every model discovered by grok agent stdio',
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

// Four-point spark icon, distinct from DevEco / MiniMax / CodeBuddy / TRAE icons
const GROK_SVG_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.5l2.4 7.1L21.5 12l-7.1 2.4L12 21.5l-2.4-7.1L2.5 12l7.1-2.4z"/></svg>';

interface Disposable {
  dispose(): void;
}

interface GrokBinaryInfo {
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
  planTier: string | null;
  allowAccess: boolean | null;
  gateMessage: string | null;
  error?: string;
}

interface GrokAuthFileInfo {
  present: boolean;
  hasToken: boolean;
  hasRefresh: boolean;
  expired: boolean;
  expiresAt: string | null;
}

interface GrokLocalUsage {
  todayTokens: number;
  todayCostUsd: number;
  todayCalls: number;
  weekTokens: number;
  weekCostUsd: number;
  weekCalls: number;
  totalTokens: number;
  totalCostUsd: number;
  totalCalls: number;
  sessionCount: number;
  lastActivityAt: string | null;
}

interface AuthResult {
  authenticated: boolean;
  state: string;
  authDetail: string | null;
  planTier: string | null;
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
  targetSource: GrokBinaryInfo['source'];
  release: string | null;
  acpArgs: string[];
  discoveredCount: number;
  enabledCount: number;
  authWarning?: string;
  modelFetchError?: string;
}

interface GrokQuotaSnapshot {
  ok: boolean;
  fetchedAt: string;
  release: string | null;
  authState: string;
  authDetail: string | null;
  planTier: string | null;
  allowAccess: boolean | null;
  gateMessage: string | null;
  localUsage: GrokLocalUsage;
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
    margin-top: 8px;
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
      <h1 class="title">Grok 登录与用量</h1>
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
      <span>本地用量（本机会话）</span>
      <span id="usageBadge" class="badge">—</span>
    </div>
    <div id="usageContent"></div>
  </div>

  <div class="card">
    <div class="card-title">
      <span>模型与推理强度</span>
      <span id="modelBadge" class="badge">—</span>
    </div>
    <div id="modelContent"></div>
  </div>

  <div class="actions">
    <button id="refreshActionBtn">刷新用量</button>
    <button id="syncBtn">同步模型</button>
    <button id="authBtn">检查登录</button>
    <button id="testBtn">测试连接</button>
  </div>

<script>
  const updatedAtEl = document.getElementById('updatedAt');
  const errorBoxEl = document.getElementById('errorBox');
  const authBadgeEl = document.getElementById('authBadge');
  const authContentEl = document.getElementById('authContent');
  const usageBadgeEl = document.getElementById('usageBadge');
  const usageContentEl = document.getElementById('usageContent');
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

  function fmtTokens(n) {
    const v = Number(n);
    if (!isFinite(v) || v <= 0) return '0';
    if (v >= 1000000) return (v / 1000000).toFixed(v >= 10000000 ? 0 : 1) + 'M';
    if (v >= 1000) return (v / 1000).toFixed(v >= 100000 ? 0 : 1) + 'K';
    return String(Math.round(v));
  }

  function fmtUsd(n) {
    const v = Number(n);
    if (!isFinite(v) || v <= 0) return '$0.00';
    if (v >= 0.01) return '$' + v.toFixed(2);
    return '$' + v.toFixed(4);
  }

  function appendKv(parent, key, value) {
    const row = el('div', 'kv');
    row.appendChild(el('span', 'k', key));
    row.appendChild(el('span', 'v', value));
    parent.appendChild(row);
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
      el('div', 'status-line', st === 'authenticated' ? '已登录 Grok' : st === 'unauthenticated' ? '尚未登录 Grok' : pair[0]),
    );
    let sub = '';
    if (st === 'authenticated') {
      const parts = [];
      if (snapshot.release) parts.push('Grok CLI v' + snapshot.release);
      if (snapshot.planTier) parts.push('套餐 ' + snapshot.planTier);
      if (snapshot.gateMessage) parts.push(String(snapshot.gateMessage));
      sub = parts.join(' · ') || 'Grok CLI 已登录';
    } else if (st === 'unauthenticated') {
      sub = '请在终端运行 grok login 完成登录，然后再回来点击“检查登录”。';
    } else {
      sub = snapshot.authDetail || '无法确认登录状态。';
    }
    authContentEl.appendChild(el('div', 'status-sub', sub));
  }

  function renderUsage(snapshot, loading) {
    usageContentEl.replaceChildren();
    usageBadgeEl.className = 'badge';
    if (!snapshot) {
      usageBadgeEl.textContent = '—';
      usageContentEl.appendChild(el('div', 'hint-box', loading ? '正在读取…' : '暂无用量数据'));
      return;
    }
    const u = snapshot.localUsage || {};
    const grid = el('div', 'usage-grid');

    const cell1 = el('div', 'usage-cell');
    cell1.appendChild(el('div', 'usage-label', '今日'));
    cell1.appendChild(el('div', 'usage-value', fmtUsd(u.todayCostUsd)));
    cell1.appendChild(el('div', 'usage-sub', fmtTokens(u.todayTokens) + ' tokens · ' + (u.todayCalls || 0) + ' 次调用'));
    grid.appendChild(cell1);

    const cell2 = el('div', 'usage-cell');
    cell2.appendChild(el('div', 'usage-label', '近 7 天'));
    cell2.appendChild(el('div', 'usage-value', fmtUsd(u.weekCostUsd)));
    cell2.appendChild(el('div', 'usage-sub', fmtTokens(u.weekTokens) + ' tokens'));
    grid.appendChild(cell2);

    const cell3 = el('div', 'usage-cell');
    cell3.appendChild(el('div', 'usage-label', '累计'));
    cell3.appendChild(el('div', 'usage-value', fmtUsd(u.totalCostUsd)));
    cell3.appendChild(el('div', 'usage-sub', fmtTokens(u.totalTokens) + ' tokens'));
    grid.appendChild(cell3);

    usageContentEl.appendChild(grid);
    usageBadgeEl.textContent = '今日 ' + fmtUsd(u.todayCostUsd);
    usageBadgeEl.className = 'badge ok';

    appendKv(usageContentEl, '会话数', String(u.sessionCount || 0));
    appendKv(usageContentEl, '累计调用', String(u.totalCalls || 0));
    appendKv(usageContentEl, '最近活动', u.lastActivityAt ? fmtTime(u.lastActivityAt) : '—');
    usageContentEl.appendChild(
      el(
        'div',
        'hint-box',
        '来源：~/.grok/sessions/**/usage.json（tokens 与 costUsdTicks）。套餐限额 / 剩余额度请在 grok TUI 内执行 /usage 查看；grok usage CLI 仅在 daemon 路由返回。',
      ),
    );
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
        el('div', 'status-sub', '尚未发现模型，点击下方“同步模型”或运行 Sync Grok ACP Provider & Models。'),
      );
    }
  }

  function render(state) {
    const loading = Boolean(state && state.loading);
    const snapshot = state && state.snapshot ? state.snapshot : null;
    refreshBtn.disabled = loading;
    refreshActionBtn.disabled = loading;
    refreshBtn.textContent = loading ? '刷新中…' : '刷新';
    refreshActionBtn.textContent = loading ? '刷新中…' : '刷新用量';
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
    renderUsage(snapshot, loading);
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

function readGrokRelease(): string | null {
  try {
    const file = path.join(os.homedir(), '.grok', 'version.json');
    if (!isExistingFile(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const v = parsed?.version;
    return typeof v === 'string' && v.trim() ? v.trim() : null;
  } catch {
    return null;
  }
}

function grokBinaryNames(): string[] {
  if (process.platform === 'win32') {
    return ['grok.exe', 'grok.cmd', 'grok.bat', 'grok'];
  }
  return ['grok'];
}

function grokWellKnownDirs(): string[] {
  const home = os.homedir();
  const dirs: string[] = [path.join(home, '.grok', 'bin')];
  if (process.platform === 'win32') {
    if (process.env.LOCALAPPDATA) {
      dirs.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Grok', 'bin'));
      dirs.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'GrokCLI', 'bin'));
    }
    dirs.push(path.join(home, '.local', 'bin'));
  } else {
    dirs.push(path.join(home, '.local', 'bin'));
    dirs.push('/usr/local/bin');
    dirs.push('/opt/homebrew/bin');
  }
  return dirs;
}

function isGrokBinaryFile(filePath: string): boolean {
  if (!isExistingFile(filePath)) return false;
  if (process.platform !== 'win32') return true;
  return /\.(exe|cmd|bat)$/i.test(filePath) || !path.extname(filePath);
}

function buildGrokInfo(target: string, source: GrokBinaryInfo['source']): GrokBinaryInfo {
  return {
    target,
    version: readGrokRelease(),
    source,
    isScript: /\.(cmd|bat)$/i.test(target),
  };
}

function resolveGrokInfo(overridePath?: string): GrokBinaryInfo {
  const cleaned = (overridePath || '').trim();
  if (cleaned) {
    const expanded = expandHome(cleaned);
    if (isExistingDir(expanded)) {
      for (const dir of [expanded, path.join(expanded, 'bin')]) {
        for (const name of grokBinaryNames()) {
          const candidate = path.join(dir, name);
          if (isExistingFile(candidate)) return buildGrokInfo(candidate, 'setting');
        }
      }
    }
    return buildGrokInfo(expanded, 'setting');
  }

  for (const key of ['GROK_BIN', 'GROK_CLI_BIN', 'GROK_EXE']) {
    const fromEnv = (process.env[key] || '').trim();
    if (fromEnv) {
      const expanded = expandHome(fromEnv);
      if (isExistingDir(expanded)) {
        for (const name of grokBinaryNames()) {
          const candidate = path.join(expanded, name);
          if (isExistingFile(candidate)) return buildGrokInfo(candidate, 'env');
        }
      }
      return buildGrokInfo(expanded, 'env');
    }
  }

  const names = grokBinaryNames();
  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    const dir = entry.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isGrokBinaryFile(candidate)) return buildGrokInfo(candidate, 'path');
    }
  }

  for (const dir of grokWellKnownDirs()) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isGrokBinaryFile(candidate)) return buildGrokInfo(candidate, 'default-location');
    }
  }

  return { target: 'grok', version: null, source: 'path-fallback', isScript: false };
}

function normalizePermissionMode(raw: unknown): PermissionMode {
  const v = String(raw ?? 'auto').trim() as PermissionMode;
  return PERMISSION_MODES.includes(v) ? v : 'auto';
}

function buildAcpFlags(cfg: Pick<PluginConfig, 'permissionMode'>): string[] {
  if (cfg.permissionMode === 'config') {
    return ['agent', 'stdio'];
  }
  return ['--permission-mode', cfg.permissionMode, 'agent', 'stdio'];
}

function buildLauncherArgs(extensionPath: string, binaryPath: string, acpFlags: string[]): string[] {
  const launcherScript = path.join(extensionPath, 'grok-launcher.mjs');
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

function effortLevelsFromModels(result: any, liveModels: any[] | null): string[] {
  const levels: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === 'string' && KNOWN_EFFORTS.has(v) && !levels.includes(v)) levels.push(v);
  };
  const available: any[] =
    liveModels && liveModels.length > 0
      ? liveModels
      : Array.isArray(result?.models?.availableModels)
        ? result.models.availableModels
        : [];
  for (const m of available) {
    const efforts = m?._meta?.reasoningEfforts;
    if (Array.isArray(efforts)) {
      for (const e of efforts) add(typeof e === 'string' ? e : e?.value ?? e?.id);
    }
  }
  const known = levels.filter((l) => KNOWN_EFFORTS.has(l));
  known.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
  return known;
}

function extractModelsFromSessionNew(
  result: any,
  liveModels: any[] | null,
): {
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
    configOptions.find((o: any) => o?.id === 'thought_level') ??
    configOptions.find((o: any) => o?.id === 'reasoning_effort');

  let thoughtLevels: string[] = Array.isArray(thoughtOption?.options)
    ? thoughtOption.options
        .map((o: any) => (typeof o?.value === 'string' ? o.value : null))
        .filter((v: unknown): v is string => typeof v === 'string' && v.length > 0)
    : [];
  if (thoughtLevels.length === 0) {
    thoughtLevels = effortLevelsFromModels(result, liveModels);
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
  if (models.length === 0 && Array.isArray(liveModels)) {
    for (const m of liveModels) {
      pushModel(m?.modelId ?? m?.id, m?.name, m?.description);
    }
  }

  return { models, currentModel, modes, thoughtLevels };
}

async function probeGrokAcp(
  nodeExe: string,
  launcherArgs: string[],
  options: { timeoutMs?: number; settleMs?: number } = {},
): Promise<AcpProbeResult> {
  const { timeoutMs = 30000, settleMs = 800 } = options;

  const empty = {
    discoveredModelCount: 0,
    models: [] as AcpProbeModel[],
    modes: [] as string[],
    thoughtLevels: [] as string[],
    currentModel: null as string | null,
    agentInfo: null as AcpProbeResult['agentInfo'],
    planTier: null as string | null,
    allowAccess: null as boolean | null,
    gateMessage: null as string | null,
  };

  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(nodeExe, launcherArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (err) {
    return { ok: false, ...empty, error: `Failed to spawn grok agent stdio: ${errorMessage(err)}` };
  }

  let settled = false;
  let stdoutBuf = '';
  let stderrBuf = '';
  let agentInfo: AcpProbeResult['agentInfo'] = null;
  let planTier: string | null = null;
  let allowAccess: boolean | null = null;
  let gateMessage: string | null = null;
  let liveModels: any[] | null = null;
  let sessionResult: any = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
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
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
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

  const completeWithSession = () => {
    const extracted = extractModelsFromSessionNew(sessionResult, liveModels);
    void finish({
      ok: true,
      discoveredModelCount: extracted.models.length,
      models: extracted.models,
      modes: extracted.modes,
      thoughtLevels: extracted.thoughtLevels,
      currentModel: extracted.currentModel,
      agentInfo,
      planTier,
      allowAccess,
      gateMessage,
    });
  };

  timer = setTimeout(() => {
    void finish({
      ok: false,
      ...empty,
      agentInfo,
      planTier,
      allowAccess,
      gateMessage,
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

      if (msg.method === '_x.ai/settings/update') {
        const p = msg.params || {};
        if (typeof p.subscription_tier_display === 'string' && p.subscription_tier_display.trim()) {
          planTier = p.subscription_tier_display.trim();
        }
        if (typeof p.allow_access === 'boolean') allowAccess = p.allow_access;
        if (typeof p.gate_message === 'string' && p.gate_message.trim()) gateMessage = p.gate_message.trim();
        if (sessionResult && !settled) completeWithSession();
        continue;
      }
      if (msg.method === '_x.ai/models/update') {
        const arr = msg.params?.availableModels;
        if (Array.isArray(arr) && arr.length > 0) liveModels = arr;
        continue;
      }

      if (msg.id === 1) {
        if (msg.error) {
          void finish({
            ok: false,
            ...empty,
            error: `initialize error: ${msg.error.message || JSON.stringify(msg.error)}`,
          });
          return;
        }
        const initRes = msg.result || {};
        const initModels = initRes?._meta?.modelState?.availableModels;
        if (Array.isArray(initModels) && initModels.length > 0) liveModels = initModels;
        agentInfo =
          initRes.agentInfo ??
          (initRes?._meta?.agentVersion
            ? { name: 'grok', title: 'Grok CLI', version: String(initRes._meta.agentVersion) }
            : null);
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
            ...empty,
            agentInfo,
            error: `session/new error: ${msg.error.message || JSON.stringify(msg.error)}`,
          });
          return;
        }
        sessionResult = msg.result || {};
        settleTimer = setTimeout(() => {
          settleTimer = null;
          if (!settled) completeWithSession();
        }, settleMs);
        if (typeof settleTimer.unref === 'function') settleTimer.unref();
        if (planTier !== null || allowAccess !== null) {
          completeWithSession();
        }
      }
    }
  });

  child.on('error', (err) => {
    void finish({
      ok: false,
      ...empty,
      agentInfo,
      error: `grok agent stdio process error: ${errorMessage(err)}`,
    });
  });

  child.on('exit', (code, signal) => {
    if (!settled) {
      void finish({
        ok: false,
        ...empty,
        agentInfo,
        error: `grok agent stdio exited early (code=${code}, signal=${signal})${stderrBuf ? `: ${redactSecrets(stderrBuf).slice(0, 240)}` : ''}`,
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

function readGrokAuthInfo(): GrokAuthFileInfo {
  const empty: GrokAuthFileInfo = {
    present: false,
    hasToken: false,
    hasRefresh: false,
    expired: false,
    expiresAt: null,
  };
  try {
    const authFile = path.join(os.homedir(), '.grok', 'auth.json');
    if (!isExistingFile(authFile)) return empty;
    const parsed = JSON.parse(fs.readFileSync(authFile, 'utf8'));
    const entries: any[] =
      parsed && typeof parsed === 'object' ? Object.values(parsed) : [];
    let hasToken = false;
    let hasRefresh = false;
    let expiresAtMs = 0;
    for (const e of entries) {
      if (!e || typeof e !== 'object') continue;
      if (typeof e.key === 'string' && e.key.trim()) hasToken = true;
      if (typeof e.refresh_token === 'string' && e.refresh_token.trim()) hasRefresh = true;
      let t = NaN;
      if (typeof e.expires_at === 'string') t = Date.parse(e.expires_at);
      else if (typeof e.expires_at === 'number') t = e.expires_at;
      if (Number.isFinite(t) && t > expiresAtMs) expiresAtMs = t;
    }
    const expired = expiresAtMs > 0 && expiresAtMs < Date.now() && !hasRefresh;
    return {
      present: true,
      hasToken,
      hasRefresh,
      expired,
      expiresAt: expiresAtMs > 0 ? new Date(expiresAtMs).toISOString() : null,
    };
  } catch {
    return empty;
  }
}

function emptyLocalUsage(): GrokLocalUsage {
  return {
    todayTokens: 0,
    todayCostUsd: 0,
    todayCalls: 0,
    weekTokens: 0,
    weekCostUsd: 0,
    weekCalls: 0,
    totalTokens: 0,
    totalCostUsd: 0,
    totalCalls: 0,
    sessionCount: 0,
    lastActivityAt: null,
  };
}

function roundUsd(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

async function listGrokUsageFiles(dir: string, depth = 0, out: string[] = []): Promise<string[]> {
  if (depth > 8) return out;
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      await listGrokUsageFiles(path.join(dir, e.name), depth + 1, out);
    } else if (e.isFile() && e.name === 'usage.json') {
      out.push(path.join(dir, e.name));
    }
  }
  return out;
}

function parseGrokUsageRecord(raw: string): {
  updatedAtMs: number;
  tokens: number;
  costUsd: number;
  calls: number;
} | null {
  try {
    const parsed = JSON.parse(raw);
    const updatedRaw = parsed?.updatedAt;
    const updatedAtMs = typeof updatedRaw === 'string' ? Date.parse(updatedRaw) : NaN;
    const s = parsed?.session && typeof parsed.session === 'object' ? parsed.session : null;
    if (!s) return null;
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    let tokens = num(s.totalTokens);
    let calls = num(s.modelCalls);
    if (tokens === 0 && Array.isArray(parsed?.turns)) {
      for (const t of parsed.turns) {
        tokens += num(t?.totalTokens);
        calls += num(t?.modelCalls);
      }
    }
    const costUsd = num(s.costUsdTicks) / 1e9;
    return {
      updatedAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : 0,
      tokens,
      costUsd,
      calls,
    };
  } catch {
    return null;
  }
}

async function collectLocalUsage(): Promise<GrokLocalUsage> {
  const usage = emptyLocalUsage();
  const root = path.join(os.homedir(), '.grok', 'sessions');
  if (!isExistingDir(root)) return usage;
  const files = await listGrokUsageFiles(root);
  const now = Date.now();
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const todayStart = startOfToday.getTime();
  const weekStart = now - 7 * 24 * 60 * 60 * 1000;
  let lastActivityMs = 0;

  for (const file of files) {
    let raw: string;
    try {
      raw = await fsp.readFile(file, 'utf8');
    } catch {
      continue;
    }
    const rec = parseGrokUsageRecord(raw);
    if (!rec) continue;
    usage.sessionCount += 1;
    usage.totalTokens += rec.tokens;
    usage.totalCostUsd += rec.costUsd;
    usage.totalCalls += rec.calls;
    if (rec.updatedAtMs > 0) {
      if (rec.updatedAtMs >= todayStart) {
        usage.todayTokens += rec.tokens;
        usage.todayCostUsd += rec.costUsd;
        usage.todayCalls += rec.calls;
      }
      if (rec.updatedAtMs >= weekStart) {
        usage.weekTokens += rec.tokens;
        usage.weekCostUsd += rec.costUsd;
        usage.weekCalls += rec.calls;
      }
      if (rec.updatedAtMs > lastActivityMs) lastActivityMs = rec.updatedAtMs;
    }
  }

  usage.todayCostUsd = roundUsd(usage.todayCostUsd);
  usage.weekCostUsd = roundUsd(usage.weekCostUsd);
  usage.totalCostUsd = roundUsd(usage.totalCostUsd);
  usage.lastActivityAt = lastActivityMs > 0 ? new Date(lastActivityMs).toISOString() : null;
  return usage;
}

function formatTokensCompact(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(n));
}

function formatUsd(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '$0.00';
  if (n >= 0.01) return `$${n.toFixed(2)}`;
  return `$${n.toFixed(4)}`;
}

function tierText(snapshot: GrokQuotaSnapshot): string {
  return snapshot.planTier ? `套餐 ${snapshot.planTier}` : '';
}

function formatStatusBarText(snapshot: GrokQuotaSnapshot | null): string {
  if (!snapshot) return 'Grok: 加载中...';
  if (!snapshot.ok) return snapshot.authState === 'unauthenticated' ? 'Grok: 未登录' : 'Grok: 异常';
  if (snapshot.authState === 'authenticated') {
    const u = snapshot.localUsage;
    return `Grok: 已登录 · 今日 ${formatTokensCompact(u.todayTokens)} tokens / ${formatUsd(u.todayCostUsd)}`;
  }
  return 'Grok: 登录未知';
}

function formatTooltip(snapshot: GrokQuotaSnapshot | null): string {
  if (!snapshot) return '正在读取 Grok 登录状态与本地用量…';
  if (!snapshot.ok) return `Grok 状态刷新失败：${snapshot.error || '未知错误'}`;
  const u = snapshot.localUsage;
  const lines: string[] = [];
  lines.push(
    `登录状态：${snapshot.authState}${snapshot.planTier ? `（${snapshot.planTier}）` : ''}` +
      (snapshot.authDetail ? ` — ${snapshot.authDetail}` : ''),
  );
  lines.push(`Grok CLI：${snapshot.release ? `v${snapshot.release}` : '版本未知'}`);
  lines.push(`今日：${formatTokensCompact(u.todayTokens)} tokens · ${formatUsd(u.todayCostUsd)} · ${u.todayCalls} 次调用`);
  lines.push(`近 7 天：${formatTokensCompact(u.weekTokens)} tokens · ${formatUsd(u.weekCostUsd)}`);
  lines.push(
    `累计：${formatTokensCompact(u.totalTokens)} tokens · ${formatUsd(u.totalCostUsd)} · ${u.sessionCount} 个会话`,
  );
  lines.push(
    `模型：已启用 ${snapshot.enabledModelCount} / 可用 ${snapshot.availableModelCount}` +
      (snapshot.thoughtLevels.length > 0 ? ` · 推理档位：${snapshot.thoughtLevels.join('/')}` : ''),
  );
  lines.push('套餐限额 / 剩余额度：请在 grok TUI 内执行 /usage 查看');
  lines.push(`更新于：${new Date(snapshot.fetchedAt).toLocaleString()}`);
  return lines.join('\n');
}

function formatNotificationSummary(snapshot: GrokQuotaSnapshot): string {
  if (!snapshot.ok) {
    if (snapshot.authState === 'unauthenticated') {
      return 'Grok 未登录（请在终端运行 grok login）';
    }
    return `Grok 状态刷新失败：${snapshot.error || '未知错误'}`;
  }
  const u = snapshot.localUsage;
  const parts: string[] = ['Grok 已登录'];
  if (snapshot.planTier) parts.push(snapshot.planTier);
  parts.push(`今日 ${formatTokensCompact(u.todayTokens)} tokens / ${formatUsd(u.todayCostUsd)}`);
  parts.push(`近 7 天 ${formatUsd(u.weekCostUsd)}`);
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
  let quotaInFlight: Promise<GrokQuotaSnapshot> | null = null;
  let lastQuotaSnapshot: GrokQuotaSnapshot | null = null;

  const disposables: Disposable[] = [];

  function enqueueGrokOp<T>(fn: () => Promise<T>): Promise<T> {
    const next = opQueue.then(fn, fn);
    opQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  const getConfig = (): PluginConfig => {
    const providerIdRaw = String(context.settings.get('providerId', 'grok-acp') ?? 'grok-acp');
    const providerId = providerIdRaw.trim() || 'grok-acp';
    const providerNameRaw = String(
      context.settings.get('providerName', 'Grok CLI (ACP)') ?? 'Grok CLI (ACP)',
    );
    const providerName = providerNameRaw.trim() || 'Grok CLI (ACP)';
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
    const info = resolveGrokInfo(cfg.binaryPath);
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
            'Grok ACP connected, but returned no models (fallback "default" only). Run "grok login" in a terminal and sync again.';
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
          const probe = await probeGrokAcp(nodeExe, launcherArgs, { timeoutMs: 45000 });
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
                'Grok ACP connected, but returned no models (fallback "default" only). Run "grok login" in a terminal and sync again.';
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
                `Grok ACP provider ${action}, but model discovery failed (${modelFetchError}).`,
                { type: 'warning', duration: 6500 },
              );
            }
          }
        } else {
          modelFetchError = fetchErr;
          context.logger.warn(`Model discovery failed for '${cfg.providerId}': ${modelFetchError}`);
          if (notify) {
            context.ui.showNotification(
              `Grok ACP provider ${action}, but model discovery failed (${modelFetchError}).`,
              { type: 'warning', duration: 6500 },
            );
          }
        }
      }
    }

    if (notify && !authWarning && !modelFetchError) {
      const summary = refreshModels
        ? `Grok ACP ${action}: ${discoveredCount} models discovered (${enabledCount} enabled, args: ${acpFlags.join(' ')}).`
        : `Grok ACP ${action} (args: ${acpFlags.join(' ')}).`;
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
    return enqueueGrokOp(() => doSyncProvider(options));
  }

  async function collectQuotaSnapshot(): Promise<GrokQuotaSnapshot> {
    const cfg = getConfig();
    const info = resolveGrokInfo(cfg.binaryPath);
    const nodeExe = resolveNodeExecutable();
    const acpFlags = buildAcpFlags(cfg);
    const launcherArgs = buildLauncherArgs(context.extensionPath, cfg.binaryPath, acpFlags);
    const fetchedAt = new Date().toISOString();

    let probe = await probeGrokAcp(nodeExe, launcherArgs, { timeoutMs: 25000 });
    if (!probe.ok && !disposed) {
      await sleep(900);
      probe = await probeGrokAcp(nodeExe, launcherArgs, { timeoutMs: 25000 });
    }

    const authInfo = readGrokAuthInfo();
    let authState = 'unknown';
    let authDetail: string | null = null;
    if (probe.ok) {
      authState = 'authenticated';
      if (authInfo.expired) {
        authDetail = '缓存令牌已过期，请在终端运行 grok login 重新登录';
      }
    } else {
      const probeErr = probe.error || 'ACP probe failed';
      const looksAuth =
        /not authenticated|unauthenticated|auth required|please log ?in|sign in|\b401\b/i.test(probeErr) ||
        !authInfo.present ||
        !authInfo.hasToken;
      if (looksAuth) {
        authState = 'unauthenticated';
        authDetail = '请在终端运行 grok login 完成登录。';
      } else {
        authState = 'error';
        authDetail = probeErr;
      }
    }

    const localUsage = await collectLocalUsage();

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
        const union = new Set<string>();
        for (const m of avail) {
          const eff = m?.capabilities?.acpEffortLevels;
          if (Array.isArray(eff)) {
            for (const v of eff) if (typeof v === 'string' && v) union.add(v);
          }
        }
        if (union.size > 0) {
          thoughtLevels = Array.from(union).sort((a, b) => {
            const ia = EFFORT_ORDER.indexOf(a);
            const ib = EFFORT_ORDER.indexOf(b);
            return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
          });
        }
      }
    } catch (err) {
      context.logger.debug?.(`Failed to read Grok provider state: ${errorMessage(err)}`);
    }

    if (thoughtLevels.length === 0 && probe.thoughtLevels.length > 0) {
      thoughtLevels = probe.thoughtLevels;
    }
    if (availableModelCount === 0 && probe.discoveredModelCount > 0) {
      availableModelCount = probe.discoveredModelCount;
    }

    const snapshot: GrokQuotaSnapshot = {
      ok: probe.ok,
      fetchedAt,
      release: probe.agentInfo?.version || info.version,
      authState,
      authDetail,
      planTier: probe.planTier,
      allowAccess: probe.allowAccess,
      gateMessage: probe.gateMessage,
      localUsage,
      enabledModelCount,
      availableModelCount,
      thoughtLevels,
      summary: '',
      ...(probe.ok ? {} : { error: probe.error || 'ACP probe failed' }),
    };
    snapshot.summary = formatNotificationSummary(snapshot);
    return snapshot;
  }

  const statusItem = context.ui.createStatusBarItem({
    id: 'quota',
    alignment: 'right',
    priority: 22,
  });
  statusItem.icon = GROK_SVG_ICON;
  statusItem.command = `${context.id}.quota`;
  disposables.push(statusItem);

  const quotaPanel = context.ui.createPanel({
    id: 'quota-panel',
    title: 'Grok 登录与用量',
    icon: GROK_SVG_ICON,
    html: QUOTA_PANEL_HTML,
  });
  disposables.push(quotaPanel);

  const getPanelState = () => ({
    loading: quotaLoading,
    snapshot: lastQuotaSnapshot,
  });

  const applyStatusItem = (snapshot: GrokQuotaSnapshot | null) => {
    if (disposed) return;
    statusItem.text = formatStatusBarText(snapshot);
    statusItem.tooltip = formatTooltip(snapshot);
  };

  try {
    const cached = await context.storage.local.get(QUOTA_STORAGE_KEY, null);
    if (cached && typeof cached === 'object' && typeof cached.fetchedAt === 'string') {
      lastQuotaSnapshot = cached as GrokQuotaSnapshot;
      applyStatusItem(lastQuotaSnapshot);
    }
  } catch (err) {
    context.logger.debug?.(`Failed to load cached Grok snapshot: ${errorMessage(err)}`);
  }

  function refreshQuota(options: { notify?: boolean } = {}): Promise<GrokQuotaSnapshot> {
    if (quotaInFlight) {
      return quotaInFlight;
    }
    const { notify = false } = options;
    quotaLoading = true;
    if (!lastQuotaSnapshot && !disposed) {
      statusItem.text = 'Grok: 加载中...';
      statusItem.tooltip = '正在读取 Grok 登录状态与本地用量…';
    }
    if (!disposed) {
      quotaPanel.postMessage(getPanelState());
    }

    const task = enqueueGrokOp(async () => {
      return await collectQuotaSnapshot();
    })
      .then(async (snapshot) => {
        quotaLoading = false;
        lastQuotaSnapshot = snapshot;
        if (snapshot.ok) {
          try {
            await context.storage.local.set(QUOTA_STORAGE_KEY, snapshot);
          } catch (err) {
            context.logger.debug?.(`Failed to persist Grok snapshot: ${errorMessage(err)}`);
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
        const failed: GrokQuotaSnapshot = {
          ok: false,
          fetchedAt: new Date().toISOString(),
          release: resolveGrokInfo(cfg.binaryPath).version,
          authState: 'error',
          authDetail: errorMessage(err),
          planTier: null,
          allowAccess: null,
          gateMessage: null,
          localUsage: emptyLocalUsage(),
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
            context.logger.debug?.(`Periodic Grok quota refresh failed: ${errorMessage(err)}`);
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
      title: 'Show Grok Login & Usage',
      description: 'Open Grok login status & usage side panel and refresh',
      handler: async () => {
        quotaPanel.show();
        quotaPanel.postMessage(getPanelState());
        return await refreshQuota({ notify: false });
      },
    }),
  );

  disposables.push(
    context.commands.register('refreshQuota', {
      title: 'Refresh Grok Login & Usage',
      description: 'Refresh Grok login status and local session usage summary',
      handler: async (opts?: { silent?: boolean }) => {
        return await refreshQuota({ notify: opts?.silent !== true });
      },
    }),
  );

  disposables.push(
    context.commands.register('sync', {
      title: 'Sync Grok ACP Provider & Models',
      description: 'Create/update Grok ACP provider and discover models & reasoning effort levels',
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
      title: 'Check Grok Login Status',
      description: 'Probe grok agent stdio initialize + session/new and local auth cache',
      handler: async () => {
        return await enqueueGrokOp(async () => {
          const cfg = getConfig();
          const nodeExe = resolveNodeExecutable();
          const info = resolveGrokInfo(cfg.binaryPath);
          const acpFlags = buildAcpFlags(cfg);
          const launcherArgs = buildLauncherArgs(context.extensionPath, cfg.binaryPath, acpFlags);

          const probe = await probeGrokAcp(nodeExe, launcherArgs, { timeoutMs: 30000 });
          const authInfo = readGrokAuthInfo();
          const state = probe.ok ? 'authenticated' : 'unauthenticated';
          const authenticated = probe.ok;

          const summary = authenticated
            ? `Grok ready (v${probe.agentInfo?.version || info.version || '?'}, ` +
              `tier: ${probe.planTier || 'unknown'}, models: ${probe.discoveredModelCount}` +
              `${probe.thoughtLevels.length ? `, effort: ${probe.thoughtLevels.join('/')}` : ''}).`
            : `Grok not ready (auth: ${state}). ${probe.error || ''}`.trim();

          const result: AuthResult = {
            authenticated,
            state,
            authDetail:
              probe.error ||
              (authInfo.expired ? '缓存令牌已过期，请在终端运行 grok login 重新登录' : null),
            planTier: probe.planTier,
            discoveredModelCount: probe.discoveredModelCount,
            thoughtLevels: probe.thoughtLevels,
            modes: probe.modes,
            currentModel: probe.currentModel,
            agentInfo: probe.agentInfo,
            release: probe.agentInfo?.version || info.version,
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
      title: 'Test Grok ACP Connection',
      description: 'Verify Alma can initialize a Grok ACP session',
      handler: async () => {
        return await enqueueGrokOp(async () => {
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
              `Grok ACP connection OK${latency ? ` (${latency}ms)` : ''}.`,
              { type: 'success' },
            );
          } else {
            context.ui.showNotification(
              `Grok ACP connection failed: ${result?.error || JSON.stringify(result)}`,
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
      title: 'Configure Grok ACP Options',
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
            title: 'Grok ACP Options',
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
      title: 'Remove Grok ACP Provider',
      description: 'Delete the managed Grok ACP provider from Alma',
      handler: async (opts?: { force?: boolean }) => {
        const cfg = getConfig();
        if (opts?.force !== true) {
          const confirmed = await context.ui.showConfirmDialog(
            `Remove provider "${cfg.providerName}" (${cfg.providerId}) from Alma?`,
            {
              title: 'Remove Grok ACP Provider',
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
        context.ui.showNotification(`Removed Grok ACP provider "${cfg.providerId}".`, {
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
      const shouldRefreshQuota = change.key === 'binaryPath' || change.key === 'permissionMode';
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
      context.logger.debug?.(`Initial Grok quota refresh failed: ${errorMessage(err)}`);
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
