import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';

const PKG_NAME = '@tencent-ai/codebuddy-code';
const QUOTA_STORAGE_KEY = 'lastQuotaSnapshot';

const PERMISSION_MODES = [
  'auto',
  'default',
  'acceptEdits',
  'plan',
  'dontAsk',
  'bypassPermissions',
] as const;
type PermissionMode = (typeof PERMISSION_MODES)[number];

const CONFIGURE_PRESETS: Array<{
  label: string;
  description: string;
  value: string;
  apply: Partial<{ permissionMode: PermissionMode; autoEnableNewModels: boolean }>;
  resyncModels?: boolean;
}> = [
  {
    label: 'Permission Mode: Auto (recommended)',
    description: 'Let CodeBuddy decide when to ask for tool permissions',
    value: 'mode-auto',
    apply: { permissionMode: 'auto' },
  },
  {
    label: 'Permission Mode: Default (Always Ask)',
    description: 'Prompt for permission on first use of each tool',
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
    description: 'Agent analyzes but does not modify files or run commands',
    value: 'mode-plan',
    apply: { permissionMode: 'plan' },
  },
  {
    label: 'Permission Mode: Do Not Ask',
    description: 'Do not prompt (denied requests fail)',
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
    label: 'Auto-enable Models: ON (enable all discovered on first sync)',
    description: 'Automatically enable every model discovered by codebuddy --acp',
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

// Chat bubble with code brackets icon, distinct from DevEco / MiniMax icons
const CODEBUDDY_SVG_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><polyline points="9 8 7 10 9 12"/><polyline points="15 8 17 10 15 12"/></svg>';

interface Disposable {
  dispose(): void;
}

interface CodebuddyBinaryInfo {
  target: string;
  packageDir: string | null;
  harnessBin: string | null;
  version: string | null;
  source: 'setting' | 'global-node-modules' | 'path-fallback';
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

interface AcpAuthProbeResult {
  ok: boolean;
  state: string;
  error?: string;
}

interface AuthResult {
  authenticated: boolean;
  state: string;
  authDetail: string | null;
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
  targetSource: CodebuddyBinaryInfo['source'];
  release: string | null;
  acpArgs: string[];
  discoveredCount: number;
  enabledCount: number;
  authWarning?: string;
  modelFetchError?: string;
}

interface LocalUsageStats {
  todayCredits: number;
  todayTokens: number;
  weekCredits: number;
  weekTokens: number;
  totalCredits: number;
  totalTokens: number;
  sessionCount: number;
  lastActivityAt: string | null;
}

interface CodebuddyQuotaSnapshot {
  ok: boolean;
  fetchedAt: string;
  release: string | null;
  authState: string;
  authDetail: string | null;
  enabledModelCount: number;
  availableModelCount: number;
  thoughtLevels: string[];
  localUsage: LocalUsageStats;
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
      <h1 class="title">CodeBuddy 登录与用量</h1>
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
      <span>本地用量（CodeBuddy 会话记录）</span>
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

  function fmtCredits(n) {
    const v = Number(n || 0);
    if (!isFinite(v)) return '0.00';
    return v.toFixed(2);
  }

  function fmtTokens(n) {
    const v = Number(n || 0);
    if (!isFinite(v) || v <= 0) return '0';
    if (v >= 1000000000) return (v / 1000000000).toFixed(2).replace(/[.]?0+$/, '') + 'B';
    if (v >= 1000000) return (v / 1000000).toFixed(1).replace(/[.]0$/, '') + 'M';
    if (v >= 1000) return (v / 1000).toFixed(1).replace(/[.]0$/, '') + 'K';
    return String(Math.round(v));
  }

  function appendUsageCell(grid, label, credits, tokens) {
    const cell = el('div', 'usage-cell');
    cell.appendChild(el('div', 'usage-label', label));
    cell.appendChild(el('div', 'usage-value', fmtCredits(credits)));
    cell.appendChild(el('div', 'usage-sub', 'credits · ' + fmtTokens(tokens) + ' tokens'));
    grid.appendChild(cell);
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
      not_required: ['无需登录', 'ok'],
      unknown: ['未知', ''],
      error: ['检查失败', 'danger'],
    };
    const pair = labels[st] || [st, ''];
    authBadgeEl.textContent = pair[0];
    if (pair[1]) authBadgeEl.className = 'badge ' + pair[1];

    authContentEl.appendChild(
      el('div', 'status-line', st === 'authenticated' ? '已登录 CodeBuddy' : st === 'unauthenticated' ? '尚未登录 CodeBuddy' : pair[0]),
    );
    let sub = '';
    if (st === 'authenticated') {
      sub = 'CodeBuddy Code v' + (snapshot.release || '?');
    } else if (st === 'unauthenticated') {
      sub = '请在终端运行 codebuddy 并完成登录，然后再回来点击“检查登录”。';
    } else {
      sub = snapshot.authDetail || '无法确认登录状态。';
    }
    authContentEl.appendChild(el('div', 'status-sub', sub));
  }

  function renderUsage(snapshot) {
    usageContentEl.replaceChildren();
    usageBadgeEl.className = 'badge';
    const u = snapshot && snapshot.localUsage ? snapshot.localUsage : null;
    if (!u) {
      usageBadgeEl.textContent = '—';
      usageContentEl.appendChild(el('div', 'hint-box', '暂无本地用量数据'));
      return;
    }
    usageBadgeEl.textContent = '今日 ' + fmtCredits(u.todayCredits) + ' 积分';
    const grid = el('div', 'usage-grid');
    appendUsageCell(grid, '今日', u.todayCredits, u.todayTokens);
    appendUsageCell(grid, '近 7 天', u.weekCredits, u.weekTokens);
    appendUsageCell(grid, '累计', u.totalCredits, u.totalTokens);
    usageContentEl.appendChild(grid);
    let metaText = '按 ~/.codebuddy/projects 本地会话记录统计 · 有用量会话 ' + (u.sessionCount || 0) + ' 个';
    if (u.lastActivityAt) metaText += ' · 最近活动 ' + fmtTime(u.lastActivityAt);
    usageContentEl.appendChild(el('div', 'status-sub', metaText));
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
    appendKv(modelContentEl, 'Deep Thinking 档位', levels.length ? levels.join(' / ') : '—');
    if (available === 0) {
      modelContentEl.appendChild(
        el('div', 'status-sub', '尚未发现模型，点击下方“同步模型”或运行 Sync CodeBuddy ACP Provider & Models。'),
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
    renderUsage(snapshot);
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

function readPackageVersion(pkgDir: string | null): string | null {
  if (!pkgDir) return null;
  const pkgPath = path.join(pkgDir, 'package.json');
  if (!isExistingFile(pkgPath)) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return typeof pkg?.version === 'string' && pkg.version.trim() ? pkg.version.trim() : null;
  } catch {
    return null;
  }
}

function isCodebuddyPackageDir(dir: string | null): boolean {
  if (!dir) return false;
  return (
    isExistingFile(path.join(dir, 'package.json')) &&
    isExistingFile(path.join(dir, 'bin', 'codebuddy'))
  );
}

function buildCodebuddyInfo(
  target: string,
  packageDir: string | null,
  source: CodebuddyBinaryInfo['source'],
): CodebuddyBinaryInfo {
  const harnessCandidate = packageDir
    ? path.join(packageDir, 'harness', 'bin', 'agent-harness-node.mjs')
    : null;
  const harnessBin = harnessCandidate && isExistingFile(harnessCandidate) ? harnessCandidate : null;
  return {
    target,
    packageDir,
    harnessBin,
    version: readPackageVersion(packageDir),
    source,
  };
}

function resolveCodebuddyInfo(overridePath?: string): CodebuddyBinaryInfo {
  const cleaned = (overridePath || '').trim();
  if (cleaned) {
    const expanded = expandHome(cleaned);
    if (isExistingDir(expanded)) {
      const candidates = [
        expanded,
        path.join(expanded, PKG_NAME),
        path.join(expanded, 'node_modules', PKG_NAME),
      ];
      for (const candidate of candidates) {
        if (isCodebuddyPackageDir(candidate)) {
          return buildCodebuddyInfo(path.join(candidate, 'bin', 'codebuddy'), candidate, 'setting');
        }
      }
      const binCandidate = path.join(expanded, 'bin', 'codebuddy');
      if (isExistingFile(binCandidate)) {
        const pkgDir = isCodebuddyPackageDir(expanded) ? expanded : null;
        return buildCodebuddyInfo(binCandidate, pkgDir, 'setting');
      }
    }
    if (isExistingFile(expanded)) {
      let pkgDir: string | null = null;
      const parent = path.dirname(expanded);
      const grandParent = path.dirname(parent);
      if (isCodebuddyPackageDir(grandParent)) pkgDir = grandParent;
      else if (isCodebuddyPackageDir(parent)) pkgDir = parent;
      return buildCodebuddyInfo(expanded, pkgDir, 'setting');
    }
    return buildCodebuddyInfo(expanded, null, 'setting');
  }

  const nodeModulesRoots = new Set<string>();
  const addRoot = (dir: string) => {
    const trimmed = String(dir || '').trim();
    if (trimmed) nodeModulesRoots.add(path.resolve(trimmed));
  };

  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    const dir = entry.trim();
    if (!dir) continue;
    addRoot(dir);
    addRoot(path.join(dir, 'node_modules'));
    addRoot(path.join(dir, '..', 'lib', 'node_modules'));
  }
  addRoot(path.join(path.dirname(process.execPath), 'node_modules'));
  if (process.platform === 'win32' && process.env.APPDATA) {
    addRoot(path.join(process.env.APPDATA, 'npm', 'node_modules'));
  }
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    addRoot(path.join(process.env.LOCALAPPDATA, 'npm', 'node_modules'));
  }
  addRoot(path.join(os.homedir(), '.npm-global', 'lib', 'node_modules'));
  addRoot(path.join(os.homedir(), '.local', 'lib', 'node_modules'));

  for (const root of nodeModulesRoots) {
    const candidates = [
      path.join(root, PKG_NAME),
      path.join(root, 'node_modules', PKG_NAME),
      path.join(root, 'lib', 'node_modules', PKG_NAME),
    ];
    for (const candidate of candidates) {
      if (isCodebuddyPackageDir(candidate)) {
        return buildCodebuddyInfo(path.join(candidate, 'bin', 'codebuddy'), candidate, 'global-node-modules');
      }
    }
  }

  return { target: 'codebuddy', packageDir: null, harnessBin: null, version: null, source: 'path-fallback' };
}

function normalizePermissionMode(raw: unknown): PermissionMode {
  const v = String(raw ?? 'auto').trim() as PermissionMode;
  return PERMISSION_MODES.includes(v) ? v : 'auto';
}

function buildAcpFlags(cfg: Pick<PluginConfig, 'permissionMode'>): string[] {
  return ['--acp', '--permission-mode', cfg.permissionMode];
}

function buildLauncherArgs(extensionPath: string, binaryPath: string, acpFlags: string[]): string[] {
  const launcherScript = path.join(extensionPath, 'codebuddy-launcher.mjs');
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

  const thoughtLevels: string[] = Array.isArray(thoughtOption?.options)
    ? thoughtOption.options
        .map((o: any) => (typeof o?.value === 'string' ? o.value : null))
        .filter((v: unknown): v is string => typeof v === 'string' && v.length > 0)
    : [];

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

async function probeCodebuddyAcp(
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
      error: `Failed to spawn codebuddy acp: ${errorMessage(err)}`,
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
      error: `codebuddy acp process error: ${errorMessage(err)}`,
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
        error: `codebuddy acp exited early (code=${code}, signal=${signal})${stderrBuf ? `: ${redactSecrets(stderrBuf).slice(0, 240)}` : ''}`,
      });
    }
  });

  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        elicitation: { form: {}, url: {} },
      },
    },
  });

  return resultPromise;
}

async function probeCodebuddyAuth(
  nodeExe: string,
  harnessBin: string,
  timeoutMs = 15000,
): Promise<AcpAuthProbeResult> {
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(nodeExe, [harnessBin, '--acp-version', 'v1'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (err) {
    return { ok: false, state: 'error', error: `Failed to spawn codebuddy harness: ${errorMessage(err)}` };
  }

  let settled = false;
  let stdoutBuf = '';
  let stderrBuf = '';
  let timer: ReturnType<typeof setTimeout> | null = null;

  const send = (payload: Record<string, unknown>) => {
    if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) return;
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Ignore write errors during shutdown.
    }
  };

  let resolvePromise!: (value: AcpAuthProbeResult) => void;
  const resultPromise = new Promise<AcpAuthProbeResult>((resolve) => {
    resolvePromise = resolve;
  });

  const finish = async (result: AcpAuthProbeResult) => {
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
    await waitForExit(child, 400);
    resolvePromise(result);
  };

  timer = setTimeout(() => {
    void finish({
      ok: false,
      state: 'unknown',
      error: `Harness auth/status timed out after ${timeoutMs}ms${stderrBuf ? `: ${redactSecrets(stderrBuf).slice(0, 200)}` : ''}`,
    });
  }, timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  child.stderr?.on('data', (chunk) => {
    stderrBuf += String(chunk);
    if (stderrBuf.length > 2000) stderrBuf = stderrBuf.slice(-2000);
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
            state: 'error',
            error: `harness initialize error: ${msg.error.message || JSON.stringify(msg.error)}`,
          });
          return;
        }
        send({ jsonrpc: '2.0', id: 2, method: 'auth/status', params: {} });
      } else if (msg.id === 2) {
        if (msg.error) {
          void finish({
            ok: false,
            state: 'error',
            error: `harness auth/status error: ${msg.error.message || JSON.stringify(msg.error)}`,
          });
          return;
        }
        const state =
          typeof msg.result?.state === 'string' && msg.result.state.trim()
            ? msg.result.state.trim()
            : 'unknown';
        void finish({ ok: true, state });
      }
    }
  });

  child.on('error', (err) => {
    void finish({ ok: false, state: 'error', error: `codebuddy harness process error: ${errorMessage(err)}` });
  });

  child.on('exit', (code, signal) => {
    if (!settled) {
      void finish({
        ok: false,
        state: 'error',
        error: `codebuddy harness exited early (code=${code}, signal=${signal})${stderrBuf ? `: ${redactSecrets(stderrBuf).slice(0, 200)}` : ''}`,
      });
    }
  });

  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        elicitation: { form: {}, url: {} },
      },
    },
  });

  return resultPromise;
}

function emptyUsageStats(): LocalUsageStats {
  return {
    todayCredits: 0,
    todayTokens: 0,
    weekCredits: 0,
    weekTokens: 0,
    totalCredits: 0,
    totalTokens: 0,
    sessionCount: 0,
    lastActivityAt: null,
  };
}

function collectLocalUsage(): LocalUsageStats {
  const projectsDir = path.join(os.homedir(), '.codebuddy', 'projects');
  const stats = emptyUsageStats();
  if (!isExistingDir(projectsDir)) return stats;

  const now = Date.now();
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const todayStart = startOfDay.getTime();
  const weekStart = now - 7 * 24 * 60 * 60 * 1000;

  const files: string[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(full);
    }
  };
  walk(projectsDir);

  const seenIds = new Set<string>();
  const sessions = new Set<string>();
  let lastTs = 0;

  for (const file of files) {
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const lines = raw.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      let obj: any;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!obj || typeof obj !== 'object') continue;
      const pd = obj.providerData;
      const rawUsage = pd && typeof pd === 'object' ? pd.rawUsage : null;
      if (!rawUsage || typeof rawUsage !== 'object') continue;

      const credit =
        typeof rawUsage.credit === 'number' && Number.isFinite(rawUsage.credit)
          ? rawUsage.credit
          : typeof pd.credit === 'number' && Number.isFinite(pd.credit)
            ? pd.credit
            : 0;
      const tokens =
        typeof rawUsage.total_tokens === 'number' && Number.isFinite(rawUsage.total_tokens)
          ? rawUsage.total_tokens
          : 0;
      if (credit === 0 && tokens === 0) continue;

      const idKey =
        typeof obj.id === 'string' && obj.id ? obj.id : `${file}#${i}#${typeof obj.timestamp === 'number' ? obj.timestamp : 0}`;
      if (seenIds.has(idKey)) continue;
      seenIds.add(idKey);

      const ts = typeof obj.timestamp === 'number' && Number.isFinite(obj.timestamp) ? obj.timestamp : 0;
      stats.totalCredits += credit;
      stats.totalTokens += tokens;
      if (ts >= weekStart) {
        stats.weekCredits += credit;
        stats.weekTokens += tokens;
      }
      if (ts >= todayStart) {
        stats.todayCredits += credit;
        stats.todayTokens += tokens;
      }
      if (ts > lastTs) lastTs = ts;

      const sessionId =
        typeof obj.sessionId === 'string' && obj.sessionId
          ? obj.sessionId
          : path.basename(file);
      sessions.add(sessionId);
    }
  }

  stats.sessionCount = sessions.size;
  stats.lastActivityAt = lastTs > 0 ? new Date(lastTs).toISOString() : null;
  return stats;
}

function formatCredits(n: number): string {
  if (!Number.isFinite(n)) return '0.00';
  return n.toFixed(2);
}

function formatTokensCompact(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1e9) return `${(n / 1e9).toFixed(2).replace(/\.?0+$/, '')}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}K`;
  return String(Math.round(n));
}

function formatStatusBarText(snapshot: CodebuddyQuotaSnapshot | null): string {
  if (!snapshot) return 'CB: 加载中...';
  if (!snapshot.ok) return 'CB: 异常';
  if (snapshot.authState === 'authenticated') {
    return `CB: 已登录 · 今日 ${formatCredits(snapshot.localUsage.todayCredits)} 积分`;
  }
  if (snapshot.authState === 'unauthenticated') return 'CB: 未登录';
  if (snapshot.authState === 'not_required') return 'CB: 正常';
  return 'CB: 登录未知';
}

function formatTooltip(snapshot: CodebuddyQuotaSnapshot | null): string {
  if (!snapshot) return '正在读取 CodeBuddy 登录状态与本地用量…';
  if (!snapshot.ok) return `CodeBuddy 状态刷新失败：${snapshot.error || '未知错误'}`;
  const lines: string[] = [];
  lines.push(`登录状态：${snapshot.authState}${snapshot.authDetail ? `（${snapshot.authDetail}）` : ''}`);
  lines.push(`CodeBuddy Code：${snapshot.release ? `v${snapshot.release}` : '版本未知'}`);
  lines.push(
    `模型：已启用 ${snapshot.enabledModelCount} / 可用 ${snapshot.availableModelCount}` +
      (snapshot.thoughtLevels.length > 0 ? ` · 推理档位：${snapshot.thoughtLevels.join('/')}` : ''),
  );
  const u = snapshot.localUsage;
  lines.push(`今日：${formatCredits(u.todayCredits)} credits · ${formatTokensCompact(u.todayTokens)} tokens`);
  lines.push(`近 7 天：${formatCredits(u.weekCredits)} credits · ${formatTokensCompact(u.weekTokens)} tokens`);
  lines.push(`累计：${formatCredits(u.totalCredits)} credits · ${formatTokensCompact(u.totalTokens)} tokens`);
  lines.push(`本地有用量会话：${u.sessionCount} 个`);
  lines.push(`更新于：${new Date(snapshot.fetchedAt).toLocaleString()}`);
  return lines.join('\n');
}

function formatNotificationSummary(snapshot: CodebuddyQuotaSnapshot): string {
  if (!snapshot.ok) return `CodeBuddy 状态刷新失败：${snapshot.error || '未知错误'}`;
  const authText =
    snapshot.authState === 'authenticated'
      ? '已登录'
      : snapshot.authState === 'unauthenticated'
        ? '未登录（请在终端运行 codebuddy 完成登录）'
        : `登录状态：${snapshot.authState}`;
  const u = snapshot.localUsage;
  return (
    `CodeBuddy ${authText} · 今日 ${formatCredits(u.todayCredits)} credits / ${formatTokensCompact(u.todayTokens)} tokens` +
    ` · 近 7 天 ${formatCredits(u.weekCredits)} credits` +
    (snapshot.availableModelCount > 0 ? ` · 模型 ${snapshot.enabledModelCount}/${snapshot.availableModelCount}` : '')
  );
}

export async function activate(context: any): Promise<Disposable> {
  let disposed = false;
  let startupTimer: ReturnType<typeof setTimeout> | null = null;
  let initialQuotaTimer: ReturnType<typeof setTimeout> | null = null;
  let quotaInterval: ReturnType<typeof setInterval> | null = null;
  let opQueue: Promise<unknown> = Promise.resolve();
  let suppressSettingsSync = false;
  let quotaLoading = false;
  let quotaInFlight: Promise<CodebuddyQuotaSnapshot> | null = null;
  let lastQuotaSnapshot: CodebuddyQuotaSnapshot | null = null;

  const disposables: Disposable[] = [];

  function enqueueCodebuddyOp<T>(fn: () => Promise<T>): Promise<T> {
    const next = opQueue.then(fn, fn);
    opQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  const getConfig = (): PluginConfig => {
    const providerIdRaw = String(context.settings.get('providerId', 'codebuddy-acp') ?? 'codebuddy-acp');
    const providerId = providerIdRaw.trim() || 'codebuddy-acp';
    const providerNameRaw = String(
      context.settings.get('providerName', 'CodeBuddy Code (ACP)') ?? 'CodeBuddy Code (ACP)',
    );
    const providerName = providerNameRaw.trim() || 'CodeBuddy Code (ACP)';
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
    const info = resolveCodebuddyInfo(cfg.binaryPath);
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
        `Created ACP provider '${cfg.providerId}' (${cfg.providerName}) using ${info.target} (${info.source}, version=${info.version || 'unknown'})`,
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
        `Updated ACP provider '${cfg.providerId}' (${cfg.providerName}) using ${info.target} (${info.source}, version=${info.version || 'unknown'})`,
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
            'CodeBuddy ACP connected, but returned no models (fallback "default" only). Run "codebuddy" in a terminal to sign in and sync again.';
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
          const probe = await probeCodebuddyAcp(nodeExe, launcherArgs, { timeoutMs: 45000 });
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
                'CodeBuddy ACP connected, but returned no models (fallback "default" only). Run "codebuddy" in a terminal to sign in and sync again.';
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
                `CodeBuddy ACP provider ${action}, but model discovery failed (${modelFetchError}).`,
                { type: 'warning', duration: 6500 },
              );
            }
          }
        } else {
          modelFetchError = fetchErr;
          context.logger.warn(`Model discovery failed for '${cfg.providerId}': ${modelFetchError}`);
          if (notify) {
            context.ui.showNotification(
              `CodeBuddy ACP provider ${action}, but model discovery failed (${modelFetchError}).`,
              { type: 'warning', duration: 6500 },
            );
          }
        }
      }
    }

    if (notify && !authWarning && !modelFetchError) {
      const summary = refreshModels
        ? `CodeBuddy ACP ${action}: ${discoveredCount} models discovered (${enabledCount} enabled, args: ${acpFlags.join(' ')}).`
        : `CodeBuddy ACP ${action} (args: ${acpFlags.join(' ')}).`;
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
    return enqueueCodebuddyOp(() => doSyncProvider(options));
  }

  async function collectQuotaSnapshot(): Promise<CodebuddyQuotaSnapshot> {
    const cfg = getConfig();
    const info = resolveCodebuddyInfo(cfg.binaryPath);
    const nodeExe = resolveNodeExecutable();
    const fetchedAt = new Date().toISOString();

    let authState = 'unknown';
    let authDetail: string | null = null;
    if (info.harnessBin) {
      let auth = await probeCodebuddyAuth(nodeExe, info.harnessBin, 15000);
      if (!auth.ok && !disposed) {
        await sleep(900);
        auth = await probeCodebuddyAuth(nodeExe, info.harnessBin, 15000);
      }
      authState = auth.state;
      if (auth.error) authDetail = auth.error;
    } else {
      authDetail = 'CodeBuddy harness entry not found (bin/codebuddy-acp-server / harness/bin/agent-harness-node.mjs).';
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
        const avail = Array.isArray(provider.availableModels) ? provider.availableModels : [];
        availableModelCount = avail.length;
        const levels: string[] = [];
        for (const m of avail) {
          const caps = m && typeof m === 'object' ? m.capabilities : null;
          const eff = caps && Array.isArray(caps.acpEffortLevels) ? caps.acpEffortLevels : null;
          if (eff && eff.length > levels.length) {
            levels.length = 0;
            for (const v of eff) {
              if (typeof v === 'string' && v) levels.push(v);
            }
          }
        }
        thoughtLevels = levels;
      }
    } catch (err) {
      context.logger.debug?.(`Failed to read CodeBuddy provider state: ${errorMessage(err)}`);
    }

    const localUsage = collectLocalUsage();
    const snapshot: CodebuddyQuotaSnapshot = {
      ok: true,
      fetchedAt,
      release: info.version,
      authState,
      authDetail,
      enabledModelCount,
      availableModelCount,
      thoughtLevels,
      localUsage,
      summary: '',
    };

    if (authState === 'unauthenticated') {
      snapshot.authDetail = authDetail || 'Run "codebuddy" in a terminal to sign in.';
    }
    snapshot.summary = formatNotificationSummary(snapshot);
    return snapshot;
  }

  const statusItem = context.ui.createStatusBarItem({
    id: 'quota',
    alignment: 'right',
    priority: 20,
  });
  statusItem.icon = CODEBUDDY_SVG_ICON;
  statusItem.command = `${context.id}.quota`;
  disposables.push(statusItem);

  const quotaPanel = context.ui.createPanel({
    id: 'quota-panel',
    title: 'CodeBuddy 登录与用量',
    icon: CODEBUDDY_SVG_ICON,
    html: QUOTA_PANEL_HTML,
  });
  disposables.push(quotaPanel);

  const getPanelState = () => ({
    loading: quotaLoading,
    snapshot: lastQuotaSnapshot,
  });

  const applyStatusItem = (snapshot: CodebuddyQuotaSnapshot | null) => {
    if (disposed) return;
    statusItem.text = formatStatusBarText(snapshot);
    statusItem.tooltip = formatTooltip(snapshot);
  };

  try {
    const cached = await context.storage.local.get(QUOTA_STORAGE_KEY, null);
    if (cached && typeof cached === 'object' && typeof cached.fetchedAt === 'string') {
      lastQuotaSnapshot = cached as CodebuddyQuotaSnapshot;
      applyStatusItem(lastQuotaSnapshot);
    }
  } catch (err) {
    context.logger.debug?.(`Failed to load cached CodeBuddy snapshot: ${errorMessage(err)}`);
  }

  function refreshQuota(options: { notify?: boolean } = {}): Promise<CodebuddyQuotaSnapshot> {
    if (quotaInFlight) {
      return quotaInFlight;
    }
    const { notify = false } = options;
    quotaLoading = true;
    if (!lastQuotaSnapshot && !disposed) {
      statusItem.text = 'CB: 加载中...';
      statusItem.tooltip = '正在读取 CodeBuddy 登录状态与本地用量…';
    }
    if (!disposed) {
      quotaPanel.postMessage(getPanelState());
    }

    const task = enqueueCodebuddyOp(async () => {
      return await collectQuotaSnapshot();
    })
      .then(async (snapshot) => {
        quotaLoading = false;
        lastQuotaSnapshot = snapshot;
        if (snapshot.ok) {
          try {
            await context.storage.local.set(QUOTA_STORAGE_KEY, snapshot);
          } catch (err) {
            context.logger.debug?.(`Failed to persist CodeBuddy snapshot: ${errorMessage(err)}`);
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
        const failed: CodebuddyQuotaSnapshot = {
          ok: false,
          fetchedAt: new Date().toISOString(),
          release: resolveCodebuddyInfo(cfg.binaryPath).version,
          authState: 'error',
          authDetail: errorMessage(err),
          enabledModelCount: lastQuotaSnapshot?.enabledModelCount ?? 0,
          availableModelCount: lastQuotaSnapshot?.availableModelCount ?? 0,
          thoughtLevels: lastQuotaSnapshot?.thoughtLevels ?? [],
          localUsage: lastQuotaSnapshot?.localUsage ?? emptyUsageStats(),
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
            context.logger.debug?.(`Periodic codebuddy quota refresh failed: ${errorMessage(err)}`);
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
      title: 'Show CodeBuddy Login & Usage',
      description: 'Open CodeBuddy login status & usage side panel and refresh',
      handler: async () => {
        quotaPanel.show();
        quotaPanel.postMessage(getPanelState());
        return await refreshQuota({ notify: false });
      },
    }),
  );

  disposables.push(
    context.commands.register('refreshQuota', {
      title: 'Refresh CodeBuddy Login & Usage',
      description: 'Refresh CodeBuddy login status and local usage statistics',
      handler: async (opts?: { silent?: boolean }) => {
        return await refreshQuota({ notify: opts?.silent !== true });
      },
    }),
  );

  disposables.push(
    context.commands.register('sync', {
      title: 'Sync CodeBuddy ACP Provider & Models',
      description: 'Create/update CodeBuddy ACP provider and discover models & reasoning effort levels',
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
      title: 'Check CodeBuddy Login Status',
      description: 'Probe CodeBuddy harness auth/status and ACP session readiness',
      handler: async () => {
        return await enqueueCodebuddyOp(async () => {
          const cfg = getConfig();
          const nodeExe = resolveNodeExecutable();
          const info = resolveCodebuddyInfo(cfg.binaryPath);
          const acpFlags = buildAcpFlags(cfg);
          const launcherArgs = buildLauncherArgs(context.extensionPath, cfg.binaryPath, acpFlags);

          let auth: AcpAuthProbeResult;
          if (info.harnessBin) {
            auth = await probeCodebuddyAuth(nodeExe, info.harnessBin, 15000);
          } else {
            auth = { ok: false, state: 'unknown', error: 'harness entry not found' };
          }

          const probe = await probeCodebuddyAcp(nodeExe, launcherArgs, { timeoutMs: 30000 });
          const state = auth.state;
          const authenticated =
            state === 'authenticated' ||
            state === 'not_required' ||
            (state === 'unknown' && probe.ok && probe.discoveredModelCount > 0);

          const summary = authenticated
            ? `CodeBuddy ready (v${info.version || probe.agentInfo?.version || '?'}, auth: ${state}, models: ${probe.discoveredModelCount}${probe.thoughtLevels.length ? `, effort: ${probe.thoughtLevels.join('/')}` : ''}).`
            : state === 'unauthenticated'
              ? 'CodeBuddy needs login. Run "codebuddy" in a terminal and sign in.'
              : probe.error
                ? `CodeBuddy check failed: ${probe.error}`
                : `CodeBuddy not ready (auth: ${state}). ${auth.error || ''}`.trim();

          const result: AuthResult = {
            authenticated,
            state,
            authDetail: auth.error || null,
            discoveredModelCount: probe.discoveredModelCount,
            thoughtLevels: probe.thoughtLevels,
            modes: probe.modes,
            currentModel: probe.currentModel,
            agentInfo: probe.agentInfo,
            release: info.version || probe.agentInfo?.version || null,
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
      title: 'Test CodeBuddy ACP Connection',
      description: 'Verify Alma can initialize a CodeBuddy ACP session',
      handler: async () => {
        return await enqueueCodebuddyOp(async () => {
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
              `CodeBuddy ACP connection OK${latency ? ` (${latency}ms)` : ''}.`,
              { type: 'success' },
            );
          } else {
            context.ui.showNotification(
              `CodeBuddy ACP connection failed: ${result?.error || JSON.stringify(result)}`,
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
      title: 'Configure CodeBuddy ACP Options',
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
            title: 'CodeBuddy ACP Options',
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

        const syncRes = await syncProvider({
          notify: true,
          refreshModels: Boolean(chosen.resyncModels),
        });
        return { preset: chosen.value, applied: chosen.apply, sync: syncRes };
      },
    }),
  );

  disposables.push(
    context.commands.register('remove', {
      title: 'Remove CodeBuddy ACP Provider',
      description: 'Delete the managed CodeBuddy ACP provider from Alma',
      handler: async (opts?: { force?: boolean }) => {
        const cfg = getConfig();
        if (opts?.force !== true) {
          const confirmed = await context.ui.showConfirmDialog(
            `Remove provider "${cfg.providerName}" (${cfg.providerId}) from Alma?`,
            {
              title: 'Remove CodeBuddy ACP Provider',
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
        context.ui.showNotification(`Removed CodeBuddy ACP provider "${cfg.providerId}".`, {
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
      context.logger.debug?.(`Initial codebuddy quota refresh failed: ${errorMessage(err)}`);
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
