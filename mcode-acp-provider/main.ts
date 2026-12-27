import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const RELEASE_RE = /^[0-9A-Za-z][0-9A-Za-z._-]*$/;
const QUOTA_OUTPUT_PREFIX = '__MCODE_QUOTA_JSON__:';
const QUOTA_STORAGE_KEY = 'lastQuotaSnapshot';
const AUTO_CHECKIN_DATE_KEY = 'lastAutoCheckinDate';

const PTC_MODES = ['default', 'on', 'off'] as const;
type PtcMode = (typeof PTC_MODES)[number];

const AUTO_ENABLE_SCOPES = ['minimax-and-default', 'minimax-only', 'all'] as const;
type AutoEnableScope = (typeof AUTO_ENABLE_SCOPES)[number];

type ConfigurePresetValue =
  | 'ptc-default'
  | 'ptc-on'
  | 'ptc-off'
  | 'scope-minimax-default'
  | 'scope-minimax-only'
  | 'scope-all';

const CONFIGURE_PRESETS: Array<{
  label: string;
  description: string;
  value: ConfigurePresetValue;
  apply: Partial<{ ptcMode: PtcMode; autoEnableScope: AutoEnableScope }>;
  resyncModels?: boolean;
}> = [
  {
    label: 'PTC Mode: Default (inherit config.yaml)',
    description: 'Pass no PTC flag to mcode acp',
    value: 'ptc-default',
    apply: { ptcMode: 'default' },
  },
  {
    label: 'PTC Mode: Enabled (--ptc)',
    description: 'Force Programmatic Tool Calling (run_code) for new sessions',
    value: 'ptc-on',
    apply: { ptcMode: 'on' },
  },
  {
    label: 'PTC Mode: Disabled (--no-ptc)',
    description: 'Call tools directly instead of through run_code',
    value: 'ptc-off',
    apply: { ptcMode: 'off' },
  },
  {
    label: 'Auto-enable Scope: MiniMax + Default (recommended)',
    description: 'Enable official minimax/* models plus your active defaultModel',
    value: 'scope-minimax-default',
    apply: { autoEnableScope: 'minimax-and-default' },
    resyncModels: true,
  },
  {
    label: 'Auto-enable Scope: MiniMax Only',
    description: 'Enable only official minimax/* models on initial sync',
    value: 'scope-minimax-only',
    apply: { autoEnableScope: 'minimax-only' },
    resyncModels: true,
  },
  {
    label: 'Auto-enable Scope: All Discovered Models',
    description: 'Enable every model discovered by mcode acp (may be 100+)',
    value: 'scope-all',
    apply: { autoEnableScope: 'all' },
    resyncModels: true,
  },
];

// Clean layers/diamond stroke icon distinct from DevEco's gauge icon
const MCODE_SVG_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>';

interface Disposable {
  dispose(): void;
}

interface McodeBinaryInfo {
  target: string;
  release: string | null;
  source: 'setting' | 'current-release' | 'global-node-modules' | 'path-fallback';
}

interface PluginConfig {
  providerId: string;
  providerName: string;
  binaryPath: string;
  profile: string;
  ptcMode: PtcMode;
  configPath: string;
  autoSyncOnStartup: boolean;
  autoEnableNewModels: boolean;
  autoEnableScope: AutoEnableScope;
  showQuotaStatusBar: boolean;
  quotaRefreshIntervalMinutes: number;
  autoDailyCheckin: boolean;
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
  currentModel: string | null;
  agentInfo: { name?: string; title?: string; version?: string } | null;
  statusText: string | null;
  error?: string;
}

interface AuthResult {
  authenticated: boolean;
  status: string;
  authMode: string | null;
  modelSource: string | null;
  managedTokenPresent: boolean | null;
  discoveredModelCount: number;
  currentModel: string | null;
  agentInfo: { name?: string; title?: string; version?: string } | null;
  release: string | null;
  command: string;
  providerListOutput: string;
  statusText: string | null;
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
  targetSource: McodeBinaryInfo['source'];
  release: string | null;
  acpArgs: string[];
  discoveredCount: number;
  enabledCount: number;
  autoEnableScope: AutoEnableScope;
  authWarning?: string;
  modelFetchError?: string;
}

interface TokenPlanWindow {
  remainingPercent?: number;
  resetAtMs?: number;
  unlimited: boolean;
}

interface TokenPlanVideoQuota {
  remainingCount?: number;
  totalCount?: number;
  resetAtMs?: number;
  unlimited: boolean;
}

interface CheckinDay {
  dayNo: number;
  points: number;
  bonusPoints?: number;
  isToday: boolean;
  status: number; // 1 = Upcoming, 2 = Claimable, 3 = Claimed, 4 = Disabled
}

interface McodeCheckinInfo {
  status: string; // 'claimed' | 'already-claimed' | 'claimable' | 'unavailable'
  claimedJustNow: boolean;
  claimedToday: boolean;
  canClaim: boolean;
  streak: number;
  scene: number;
  dayNo: number | null;
  points: number | null;
  expireAtMs: number | null;
  days: CheckinDay[];
}

interface McodeQuotaSnapshot {
  ok: boolean;
  fetchedAt: string;
  release: string | null;
  dataDir: string | null;
  status: string;
  authMode: string | null;
  modelSource: string | null;
  managedTokenPresent: boolean;
  defaultModel: string | null;
  warnings: string[];
  tokenPlanQuotaState: string | null;
  tokenPlanQuota: {
    fiveHour?: TokenPlanWindow;
    weekly?: TokenPlanWindow;
    video?: TokenPlanVideoQuota;
  } | null;
  tokenPlanSummary: {
    tier?: string;
    expiresAtMs?: number;
    creditBalance?: string;
  } | null;
  checkin: McodeCheckinInfo | null;
  sessionCount: number;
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
    border-color: var(--alma-destructive, #dc2626);
    color: var(--alma-destructive, #dc2626);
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
  .kpi {
    background: var(--alma-background, #ffffff);
    border: 1px solid var(--alma-border, #e5e7eb);
    border-radius: 8px;
    padding: 10px 12px;
    margin-bottom: 10px;
  }
  .kpi-label {
    font-size: 11px;
    color: var(--alma-muted-foreground, #6b7280);
  }
  .kpi-value {
    font-size: 22px;
    font-weight: 700;
    margin-top: 2px;
    font-variant-numeric: tabular-nums;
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
    font-variant-numeric: tabular-nums;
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
  .bar-fill.warn {
    background: #d97706;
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
    min-width: 0;
  }
  .stat-cell.full {
    grid-column: 1 / -1;
  }
  .stat-label {
    font-size: 11px;
    color: var(--alma-muted-foreground, #6b7280);
  }
  .stat-val {
    font-size: 12px;
    font-weight: 600;
    margin-top: 2px;
    word-break: break-word;
    font-variant-numeric: tabular-nums;
  }
  .warn-list {
    margin-top: 8px;
    padding-top: 8px;
    border-top: 1px dashed var(--alma-border, #e5e7eb);
    font-size: 11px;
    color: #b45309;
  }
  .actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
    margin-top: 4px;
  }
  .checkin-grid {
    display: grid;
    grid-template-columns: repeat(7, minmax(0, 1fr));
    gap: 5px;
    margin-bottom: 10px;
  }
  .checkin-day {
    border: 1px solid var(--alma-border, #e5e7eb);
    background: var(--alma-background, #ffffff);
    border-radius: 7px;
    padding: 6px 2px;
    text-align: center;
    font-size: 11px;
    line-height: 1.3;
  }
  .checkin-day.claimed {
    border-color: #16a34a;
    background: rgba(22, 163, 74, 0.08);
    color: #15803d;
  }
  .checkin-day.today {
    border-color: var(--alma-primary, #111827);
    box-shadow: 0 0 0 1px var(--alma-primary, #111827);
  }
  .checkin-day.today.claimable {
    border-color: #d97706;
    box-shadow: 0 0 0 1px #d97706;
    background: rgba(217, 119, 6, 0.08);
  }
  .checkin-day.disabled {
    opacity: 0.45;
  }
  .checkin-day-label {
    font-size: 10px;
    color: var(--alma-muted-foreground, #6b7280);
  }
  .checkin-day.claimed .checkin-day-label {
    color: #15803d;
    font-weight: 600;
  }
  .checkin-day-mark {
    font-size: 11px;
    font-weight: 600;
    margin-top: 2px;
    font-variant-numeric: tabular-nums;
  }
  .checkin-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .checkin-meta {
    font-size: 12px;
    color: var(--alma-muted-foreground, #6b7280);
  }
  .checkin-meta strong {
    color: var(--alma-foreground, #111827);
  }
</style>
</head>
<body>
  <div class="header">
    <div>
      <h1 class="title">MiniMax Code 额度与余额</h1>
      <div class="meta" id="updatedAt">正在读取…</div>
    </div>
    <button id="refreshBtn" class="primary">刷新</button>
  </div>

  <div id="errorBox" class="error-box" style="display:none"></div>

  <div class="card">
    <div class="card-title">
      <span>Token Plan 配额</span>
      <span id="planBadge" class="badge">—</span>
    </div>
    <div id="quotaContent"></div>
  </div>

  <div class="card">
    <div class="card-title">
      <span>每日签到</span>
      <span id="checkinBadge" class="badge">—</span>
    </div>
    <div id="checkinContent"></div>
  </div>

  <div class="card">
    <div class="card-title">
      <span>账户余额与状态</span>
      <span id="statusBadge" class="badge">—</span>
    </div>
    <div id="accountContent"></div>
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
  const planBadgeEl = document.getElementById('planBadge');
  const checkinBadgeEl = document.getElementById('checkinBadge');
  const statusBadgeEl = document.getElementById('statusBadge');
  const quotaContentEl = document.getElementById('quotaContent');
  const checkinContentEl = document.getElementById('checkinContent');
  const accountContentEl = document.getElementById('accountContent');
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

  function fmtBalance(raw) {
    const n = Number(raw);
    if (!Number.isFinite(n)) return String(raw);
    return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function fmtDateMs(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString();
  }

  function fmtUpdated(snapshot) {
    if (!snapshot) return '尚未获取';
    const parts = [];
    if (snapshot.release) parts.push('mcode ' + snapshot.release);
    if (snapshot.fetchedAt) {
      const d = new Date(snapshot.fetchedAt);
      if (!Number.isNaN(d.getTime())) {
        parts.push('更新于 ' + d.toLocaleString());
      }
    }
    return parts.length > 0 ? parts.join(' · ') : '已更新';
  }

  function appendWindowBar(parent, label, win) {
    const wrap = el('div', 'window-item');
    const head = el('div', 'window-head');
    head.appendChild(el('span', 'window-name', label));

    if (win.unlimited) {
      head.appendChild(el('span', 'window-pct', '无限制'));
      wrap.appendChild(head);
      if (win.resetAtMs) {
        const sub = el('div', 'window-sub');
        sub.appendChild(el('span', '', '重置时间：' + fmtDateMs(win.resetAtMs)));
        wrap.appendChild(sub);
      }
      parent.appendChild(wrap);
      return;
    }

    const remPct = typeof win.remainingPercent === 'number'
      ? Math.min(100, Math.max(0, win.remainingPercent))
      : null;
    head.appendChild(el('span', 'window-pct', remPct === null ? '—' : '剩余 ' + remPct + '%'));
    wrap.appendChild(head);

    if (remPct !== null) {
      const track = el('div', 'bar-track');
      const cls = remPct <= 10 ? ' danger' : remPct <= 25 ? ' warn' : '';
      const fill = el('div', 'bar-fill' + cls);
      fill.style.width = Math.max(remPct > 0 ? 1.5 : 0, remPct) + '%';
      track.appendChild(fill);
      wrap.appendChild(track);
    }

    if (win.resetAtMs) {
      const sub = el('div', 'window-sub');
      sub.appendChild(el('span', '', '重置时间：' + fmtDateMs(win.resetAtMs)));
      wrap.appendChild(sub);
    }
    parent.appendChild(wrap);
  }

  function renderQuota(snapshot, loading) {
    quotaContentEl.replaceChildren();
    if (!snapshot) {
      planBadgeEl.className = 'badge';
      planBadgeEl.textContent = loading ? '加载中' : '—';
      quotaContentEl.appendChild(el('div', 'hint-box', loading ? '正在读取 MiniMax Code Token Plan 配额…' : '暂无配额数据，请点击「刷新」。'));
      return;
    }

    const qState = snapshot.tokenPlanQuotaState;
    const quota = snapshot.tokenPlanQuota;

    if (qState === 'available' && quota) {
      planBadgeEl.className = 'badge ok';
      planBadgeEl.textContent = (snapshot.tokenPlanSummary && snapshot.tokenPlanSummary.tier) || '已订阅';
      if (quota.fiveHour) {
        appendWindowBar(quotaContentEl, '5 小时额度窗口', quota.fiveHour);
      }
      if (quota.weekly) {
        appendWindowBar(quotaContentEl, '周额度窗口', quota.weekly);
      }
      if (quota.video) {
        const v = quota.video;
        const wrap = el('div', 'window-item');
        const head = el('div', 'window-head');
        head.appendChild(el('span', 'window-name', '视频额度'));
        head.appendChild(
          el(
            'span',
            'window-pct',
            v.unlimited
              ? '无限制'
              : (v.remainingCount ?? 0) + ' / ' + (v.totalCount ?? 0),
          ),
        );
        wrap.appendChild(head);
        if (!v.unlimited && typeof v.totalCount === 'number' && v.totalCount > 0) {
          const pct = Math.min(100, Math.max(0, ((v.remainingCount ?? 0) / v.totalCount) * 100));
          const track = el('div', 'bar-track');
          const fill = el('div', 'bar-fill' + (pct <= 10 ? ' danger' : pct <= 25 ? ' warn' : ''));
          fill.style.width = Math.max(pct > 0 ? 1.5 : 0, pct) + '%';
          track.appendChild(fill);
          wrap.appendChild(track);
        }
        if (v.resetAtMs) {
          const sub = el('div', 'window-sub');
          sub.appendChild(el('span', '', '重置时间：' + fmtDateMs(v.resetAtMs)));
          wrap.appendChild(sub);
        }
        quotaContentEl.appendChild(wrap);
      }
      return;
    }

    if (qState === 'not-subscribed') {
      planBadgeEl.className = 'badge';
      planBadgeEl.textContent = '未订阅';
      const hint = el('div', 'hint-box');
      hint.appendChild(document.createTextNode('当前账户未订阅 MiniMax Token Plan，不会显示 5 小时 / 周额度窗口。如需切换或查看登录状态，请在终端执行 '));
      hint.appendChild(el('span', 'code', 'mcode login'));
      hint.appendChild(document.createTextNode('。'));
      quotaContentEl.appendChild(hint);
      return;
    }

    if (snapshot.status === 'needs-login') {
      planBadgeEl.className = 'badge warn';
      planBadgeEl.textContent = '未登录';
      const hint = el('div', 'hint-box');
      hint.appendChild(document.createTextNode('未检测到有效 MiniMax 登录凭据，请在终端运行 '));
      hint.appendChild(el('span', 'code', 'mcode login'));
      hint.appendChild(document.createTextNode(' 后刷新。'));
      quotaContentEl.appendChild(hint);
      return;
    }

    planBadgeEl.className = 'badge warn';
    planBadgeEl.textContent = qState === 'unavailable' ? '暂不可用' : '无数据';
    quotaContentEl.appendChild(
      el(
        'div',
        'hint-box',
        qState === 'unavailable'
          ? 'Token Plan 配额接口暂时不可用，请稍后点击「刷新」重试。'
          : '当前模型来源未返回 Token Plan 配额信息。',
      ),
    );
  }

  function renderAccount(snapshot) {
    accountContentEl.replaceChildren();
    if (!snapshot) {
      statusBadgeEl.className = 'badge';
      statusBadgeEl.textContent = '—';
      accountContentEl.appendChild(el('div', 'hint-box', '暂无账户状态数据。'));
      return;
    }

    const st = snapshot.status || 'unknown';
    statusBadgeEl.textContent = st;
    statusBadgeEl.className =
      st === 'ready'
        ? 'badge ok'
        : st === 'needs-login' || st === 'warning'
          ? 'badge warn'
          : snapshot.ok
            ? 'badge'
            : 'badge danger';

    const summary = snapshot.tokenPlanSummary || null;
    if (summary && summary.creditBalance !== undefined && summary.creditBalance !== null) {
      const kpi = el('div', 'kpi');
      kpi.appendChild(el('div', 'kpi-label', '账户余额 (Credit Balance)'));
      kpi.appendChild(el('div', 'kpi-value', fmtBalance(summary.creditBalance)));
      accountContentEl.appendChild(kpi);
    }

    const grid = el('div', 'stats-grid');
    const addCell = (label, value, full) => {
      const cell = el('div', 'stat-cell' + (full ? ' full' : ''));
      cell.appendChild(el('div', 'stat-label', label));
      cell.appendChild(el('div', 'stat-val', value || '—'));
      grid.appendChild(cell);
    };

    if (summary && summary.tier) {
      addCell('套餐等级', summary.tier, false);
    }
    if (summary && summary.expiresAtMs) {
      addCell('套餐到期', fmtDateMs(summary.expiresAtMs), false);
    }
    addCell('认证方式', snapshot.authMode || '—', false);
    addCell('模型来源', snapshot.modelSource || '—', false);
    addCell('托管令牌', snapshot.managedTokenPresent ? '已登录 (present)' : '未检测到', false);
    addCell('本地会话数', String(snapshot.sessionCount ?? 0), false);
    if (snapshot.defaultModel) {
      addCell('默认模型', snapshot.defaultModel, true);
    }
    accountContentEl.appendChild(grid);

    if (Array.isArray(snapshot.warnings) && snapshot.warnings.length > 0) {
      const warnBox = el('div', 'warn-list');
      for (const w of snapshot.warnings) {
        warnBox.appendChild(el('div', '', '• ' + w));
      }
      accountContentEl.appendChild(warnBox);
    }
  }

  function renderCheckin(snapshot, loading, checkinLoading) {
    checkinContentEl.replaceChildren();
    const ci = snapshot && snapshot.checkin ? snapshot.checkin : null;

    if (!ci) {
      if (snapshot && !snapshot.managedTokenPresent) {
        checkinBadgeEl.className = 'badge warn';
        checkinBadgeEl.textContent = '未登录';
        const hint = el('div', 'hint-box');
        hint.appendChild(document.createTextNode('需要托管登录才能每日签到，请在终端执行 '));
        hint.appendChild(el('span', 'code', 'mcode login'));
        hint.appendChild(document.createTextNode(' 后重试。'));
        checkinContentEl.appendChild(hint);
        return;
      }
      checkinBadgeEl.className = 'badge';
      checkinBadgeEl.textContent = checkinLoading ? '签到中' : loading ? '读取中' : '—';
      const row = el('div', 'checkin-row');
      row.appendChild(
        el(
          'div',
          'checkin-meta',
          checkinLoading ? '正在提交每日签到…' : loading ? '正在获取签到状态…' : '暂无签到数据',
        ),
      );
      const btn = el('button', 'primary', checkinLoading ? '签到中…' : '立即签到');
      btn.id = 'checkinBtn';
      btn.disabled = Boolean(loading || checkinLoading);
      btn.addEventListener('click', () => alma.postMessage({ type: 'checkin' }));
      row.appendChild(btn);
      checkinContentEl.appendChild(row);
      return;
    }

    if (ci.claimedToday) {
      checkinBadgeEl.className = 'badge ok';
      checkinBadgeEl.textContent = '今日已签';
    } else if (ci.canClaim) {
      checkinBadgeEl.className = 'badge warn';
      checkinBadgeEl.textContent = '今日可签';
    } else {
      checkinBadgeEl.className = 'badge';
      checkinBadgeEl.textContent = '暂不可用';
    }

    if (Array.isArray(ci.days) && ci.days.length > 0) {
      const grid = el('div', 'checkin-grid');
      for (const d of ci.days) {
        const cls = ['checkin-day'];
        if (d.status === 3) cls.push('claimed');
        else if (d.status === 2) cls.push('claimable');
        else if (d.status === 4) cls.push('disabled');
        if (d.isToday) cls.push('today');
        const cell = el('div', cls.join(' '));
        cell.appendChild(el('div', 'checkin-day-label', d.isToday ? '今天' : 'D' + d.dayNo));
        const totalPts = Number(d.points || 0) + Number(d.bonusPoints || 0);
        cell.appendChild(el('div', 'checkin-day-mark', d.status === 3 ? '✓' : '+' + totalPts));
        cell.title = '第 ' + d.dayNo + ' 天：+' + d.points + (d.bonusPoints ? '（额外 +' + d.bonusPoints + '）' : '') + ' Credits';
        grid.appendChild(cell);
      }
      checkinContentEl.appendChild(grid);
    }

    const row = el('div', 'checkin-row');
    const meta = el('div', 'checkin-meta');
    if (ci.claimedJustNow && typeof ci.points === 'number') {
      meta.appendChild(document.createTextNode('已领取 '));
      meta.appendChild(el('strong', '', '+' + ci.points + ' Credits'));
      if (ci.streak > 0) meta.appendChild(document.createTextNode(' · 连续 ' + ci.streak + ' 天'));
    } else if (ci.claimedToday) {
      meta.appendChild(
        document.createTextNode(
          ci.streak > 0 ? '本周期已连续签到 ' + ci.streak + ' 天' : '今日已完成签到',
        ),
      );
    } else if (ci.canClaim) {
      const todayDay = Array.isArray(ci.days) ? ci.days.find((d) => d.isToday || d.status === 2) : null;
      const pts = todayDay ? Number(todayDay.points || 0) + Number(todayDay.bonusPoints || 0) : 0;
      meta.appendChild(document.createTextNode(pts > 0 ? '今日可领 ' : '今日可签到'));
      if (pts > 0) meta.appendChild(el('strong', '', '+' + pts + ' Credits'));
    } else {
      meta.appendChild(document.createTextNode('当前周期暂不可签到'));
    }
    row.appendChild(meta);

    const btnLabel = checkinLoading ? '签到中…' : ci.claimedToday ? '今日已签' : '立即签到';
    const btn = el('button', ci.canClaim ? 'primary' : '', btnLabel);
    btn.id = 'checkinBtn';
    btn.disabled = Boolean(loading || checkinLoading || ci.claimedToday || !ci.canClaim);
    btn.addEventListener('click', () => alma.postMessage({ type: 'checkin' }));
    row.appendChild(btn);
    checkinContentEl.appendChild(row);
  }

  function render(state) {
    const loading = Boolean(state && state.loading);
    const checkinLoading = Boolean(state && state.checkinLoading);
    const snapshot = state && state.snapshot ? state.snapshot : null;
    refreshBtn.disabled = loading || checkinLoading;
    refreshActionBtn.disabled = loading || checkinLoading;
    refreshBtn.textContent = loading ? '刷新中…' : '刷新';
    updatedAtEl.textContent = checkinLoading
      ? '正在执行每日签到…'
      : loading
        ? '正在拉取最新状态…'
        : fmtUpdated(snapshot);

    if (snapshot && !snapshot.ok && snapshot.error) {
      errorBoxEl.style.display = 'block';
      errorBoxEl.textContent = snapshot.error;
    } else {
      errorBoxEl.style.display = 'none';
      errorBoxEl.textContent = '';
    }

    renderQuota(snapshot, loading);
    renderCheckin(snapshot, loading, checkinLoading);
    renderAccount(snapshot);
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

function readInstallJson(): { prefix?: string; releasesDirectory?: string; nodeExecutable?: string } | null {
  const installFile = path.join(os.homedir(), '.minimax-code', 'install.json');
  if (!isExistingFile(installFile)) return null;
  try {
    return JSON.parse(fs.readFileSync(installFile, 'utf8'));
  } catch {
    return null;
  }
}

function resolveNodeExecutable(): string {
  const install = readInstallJson();
  if (typeof install?.nodeExecutable === 'string' && install.nodeExecutable.trim()) {
    const candidate = install.nodeExecutable.trim();
    if (isExistingFile(candidate)) return candidate;
  }
  const base = path.basename(process.execPath).toLowerCase();
  if (/^(node|bun)(\.exe)?$/.test(base)) {
    return process.execPath;
  }
  return 'node';
}

function readPackageVersion(pkgDir: string): string | null {
  const pkgPath = path.join(pkgDir, 'package.json');
  if (!isExistingFile(pkgPath)) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return typeof pkg?.version === 'string' && pkg.version.trim() ? pkg.version.trim() : null;
  } catch {
    return null;
  }
}

function resolveMcodeInfo(overridePath?: string): McodeBinaryInfo {
  const cleaned = (overridePath || '').trim();
  if (cleaned) {
    const expanded = expandHome(cleaned);
    let release: string | null = null;
    if (isExistingFile(expanded) && path.basename(expanded).toLowerCase() === 'cli.js') {
      release = readPackageVersion(path.dirname(expanded));
    } else if (isExistingDir(expanded)) {
      release =
        readPackageVersion(expanded) ||
        readPackageVersion(path.join(expanded, 'node_modules', '@minimax-ai', 'code'));
    }
    return { target: expanded, release, source: 'setting' };
  }

  const mcodeRoot = path.join(os.homedir(), '.minimax-code');
  const install = readInstallJson();
  const prefix =
    typeof install?.prefix === 'string' && install.prefix.trim()
      ? install.prefix.trim()
      : mcodeRoot;
  const releasesDirName =
    typeof install?.releasesDirectory === 'string' && install.releasesDirectory.trim()
      ? install.releasesDirectory.trim()
      : 'releases';

  const currentFile = path.join(mcodeRoot, 'current');
  if (isExistingFile(currentFile)) {
    try {
      const currentRel = fs.readFileSync(currentFile, 'utf8').trim();
      if (RELEASE_RE.test(currentRel)) {
        const pkgDir = path.join(prefix, releasesDirName, currentRel, 'node_modules', '@minimax-ai', 'code');
        const cliJs = path.join(pkgDir, 'cli.js');
        if (isExistingFile(cliJs)) {
          return {
            target: cliJs,
            release: readPackageVersion(pkgDir) || currentRel,
            source: 'current-release',
          };
        }
      }
    } catch {
      // Fall through to global node_modules lookup.
    }
  }

  const nodeModulesDirs = new Set<string>();
  const addNm = (dir: string) => {
    if (!dir) return;
    nodeModulesDirs.add(path.resolve(dir));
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

  for (const nm of nodeModulesDirs) {
    const pkgDir = path.join(nm, '@minimax-ai', 'code');
    const cliJs = path.join(pkgDir, 'cli.js');
    if (isExistingFile(cliJs)) {
      return {
        target: cliJs,
        release: readPackageVersion(pkgDir),
        source: 'global-node-modules',
      };
    }
  }

  return { target: 'mcode', release: null, source: 'path-fallback' };
}

function buildAcpFlags(cfg: Pick<PluginConfig, 'profile' | 'ptcMode' | 'configPath'>): string[] {
  const args = ['acp'];
  const profile = cfg.profile.trim();
  if (profile) {
    args.push('--profile', profile);
  }
  if (cfg.ptcMode === 'on') {
    args.push('--ptc');
  } else if (cfg.ptcMode === 'off') {
    args.push('--no-ptc');
  }
  const configPath = cfg.configPath.trim();
  if (configPath) {
    args.push('--config', expandHome(configPath));
  }
  return args;
}

function buildLauncherArgs(
  extensionPath: string,
  binaryPath: string,
  mcodeArgs: string[],
): string[] {
  const launcherScript = path.join(extensionPath, 'mcode-launcher.mjs');
  const args = [launcherScript];
  const override = binaryPath.trim();
  if (override) {
    args.push('--binary', expandHome(override));
  }
  args.push('--', ...mcodeArgs);
  return args;
}

function resolveDataDir(profile: string): string {
  const p = profile.trim();
  if (p && p !== 'default') {
    return path.join(os.homedir(), `.minimax-${p}`);
  }
  return path.join(os.homedir(), '.minimax');
}

function readConfiguredDefaultModel(profile: string): string | null {
  try {
    const configFile = path.join(resolveDataDir(profile), 'config.yaml');
    if (!isExistingFile(configFile)) return null;
    const raw = fs.readFileSync(configFile, 'utf8');
    // Match ONLY the non-secret top-level defaultModel line.
    const match = raw.match(/^defaultModel:\s*["']?([^"'\r\n#]+)["']?/m);
    const model = match?.[1]?.trim();
    return model || null;
  } catch {
    return null;
  }
}

function normalizePtcMode(raw: unknown): PtcMode {
  const v = String(raw ?? 'default').trim() as PtcMode;
  return PTC_MODES.includes(v) ? v : 'default';
}

function normalizeAutoEnableScope(raw: unknown): AutoEnableScope {
  const v = String(raw ?? 'minimax-and-default').trim() as AutoEnableScope;
  return AUTO_ENABLE_SCOPES.includes(v) ? v : 'minimax-and-default';
}

function selectAutoEnabledModels(
  discoveredIds: string[],
  scope: AutoEnableScope,
  defaultModel: string | null,
): string[] {
  if (discoveredIds.length === 0) return [];
  if (scope === 'all') {
    return discoveredIds;
  }

  const minimaxModels = discoveredIds.filter((id) => id.startsWith('minimax/'));
  if (scope === 'minimax-only') {
    return minimaxModels.length > 0 ? minimaxModels : discoveredIds;
  }

  // minimax-and-default
  const selected = [...minimaxModels];
  if (defaultModel && discoveredIds.includes(defaultModel) && !selected.includes(defaultModel)) {
    selected.push(defaultModel);
  }
  return selected.length > 0 ? selected : discoveredIds;
}

function formatCreditBalance(raw: string): string {
  const n = Number(raw);
  if (!Number.isFinite(n)) return raw;
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatResetTime(ms: number | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString();
}

function getLocalDateKey(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatCheckinNotification(snapshot: McodeQuotaSnapshot): string {
  if (!snapshot.ok) {
    return `MiniMax Code 签到失败：${snapshot.error || '未知错误'}`;
  }
  const ci = snapshot.checkin;
  const balPart =
    snapshot.tokenPlanSummary?.creditBalance !== undefined
      ? `，余额 ${formatCreditBalance(snapshot.tokenPlanSummary.creditBalance)}`
      : '';
  if (!ci) {
    return `MiniMax Code 当前暂不可签到${balPart}`;
  }
  if (ci.status === 'claimed') {
    const dayStr = ci.dayNo ? `第 ${ci.dayNo} 天 ` : '';
    const ptsStr = typeof ci.points === 'number' ? `+${ci.points} Credits` : '奖励已到账';
    const streakStr = ci.streak > 0 ? `连续 ${ci.streak} 天` : '签到已完成';
    return `MiniMax Code 签到成功！${dayStr}${ptsStr}（${streakStr}${balPart}）`;
  }
  if (ci.status === 'already-claimed') {
    const streakStr = ci.streak > 0 ? `本周期连续 ${ci.streak} 天` : '今日已完成';
    return `MiniMax Code 今日已签到（${streakStr}${balPart}）`;
  }
  return 'MiniMax Code 当前暂不可签到';
}

function formatStatusBarText(snapshot: McodeQuotaSnapshot | null): string {
  if (!snapshot) return 'MCode: 加载中...';
  if (!snapshot.ok) return 'MCode: 额度异常';
  if (snapshot.status === 'needs-login') return 'MCode: 未登录';

  if (snapshot.tokenPlanQuotaState === 'available' && snapshot.tokenPlanQuota?.fiveHour) {
    const fh = snapshot.tokenPlanQuota.fiveHour;
    if (fh.unlimited) return 'MCode 5h: 无限';
    if (typeof fh.remainingPercent === 'number') {
      return `MCode 5h: 剩余 ${fh.remainingPercent}%`;
    }
  }

  const bal = snapshot.tokenPlanSummary?.creditBalance;
  if (bal !== undefined && bal !== null && String(bal).trim() !== '') {
    return `MCode 余额: ${formatCreditBalance(String(bal))}`;
  }

  if (snapshot.status === 'ready') return 'MCode: Ready';
  return `MCode: ${snapshot.status || 'Unknown'}`;
}

function formatTooltip(snapshot: McodeQuotaSnapshot | null): string {
  if (!snapshot) {
    return 'MiniMax Code 额度与余额\n点击查看详情与刷新';
  }

  const lines: string[] = [];
  if (!snapshot.ok) {
    lines.push(`MiniMax Code 状态拉取失败：${snapshot.error || '未知错误'}`);
  } else {
    if (snapshot.tokenPlanQuotaState === 'available' && snapshot.tokenPlanQuota) {
      const { fiveHour, weekly, video } = snapshot.tokenPlanQuota;
      if (fiveHour) {
        const text = fiveHour.unlimited
          ? '无限'
          : typeof fiveHour.remainingPercent === 'number'
            ? `剩余 ${fiveHour.remainingPercent}%`
            : '未知';
        const reset = formatResetTime(fiveHour.resetAtMs);
        lines.push(`5h 额度：${text}${reset ? `（重置于 ${reset}）` : ''}`);
      }
      if (weekly) {
        const text = weekly.unlimited
          ? '无限'
          : typeof weekly.remainingPercent === 'number'
            ? `剩余 ${weekly.remainingPercent}%`
            : '未知';
        const reset = formatResetTime(weekly.resetAtMs);
        lines.push(`周额度：${text}${reset ? `（重置于 ${reset}）` : ''}`);
      }
      if (video) {
        const text = video.unlimited
          ? '无限'
          : `${video.remainingCount ?? 0} / ${video.totalCount ?? 0}`;
        lines.push(`视频额度：${text}`);
      }
    } else if (snapshot.tokenPlanQuotaState === 'not-subscribed') {
      lines.push('Token Plan：未订阅');
    } else if (snapshot.tokenPlanQuotaState === 'unavailable') {
      lines.push('Token Plan：配额暂时不可用');
    }

    if (snapshot.tokenPlanSummary?.tier) {
      const exp = formatResetTime(snapshot.tokenPlanSummary.expiresAtMs);
      lines.push(`套餐等级：${snapshot.tokenPlanSummary.tier}${exp ? `（到期 ${exp}）` : ''}`);
    }
    if (snapshot.tokenPlanSummary?.creditBalance !== undefined) {
      lines.push(`账户余额：${formatCreditBalance(snapshot.tokenPlanSummary.creditBalance)}`);
    }

    lines.push(
      `状态：${snapshot.status} · 认证：${snapshot.authMode || '未知'} · 来源：${snapshot.modelSource || '未知'}`,
    );
    if (snapshot.defaultModel) {
      lines.push(`默认模型：${snapshot.defaultModel}`);
    }
    lines.push(`本地会话：${snapshot.sessionCount ?? 0} 个`);
    if (snapshot.checkin) {
      if (snapshot.checkin.claimedToday) {
        lines.push(
          snapshot.checkin.streak > 0
            ? `每日签到：今日已签（本周期连续 ${snapshot.checkin.streak} 天）`
            : '每日签到：今日已签',
        );
      } else if (snapshot.checkin.canClaim) {
        const today = snapshot.checkin.days.find((d) => d.isToday || d.status === 2);
        const pts = today ? today.points + (today.bonusPoints ?? 0) : 0;
        lines.push(
          pts > 0
            ? `每日签到：今日可签（可领 +${pts} Credits，点击面板领取）`
            : '每日签到：今日可签（点击面板领取）',
        );
      } else {
        lines.push('每日签到：暂不可用');
      }
    }
  }

  const fetchedDate = new Date(snapshot.fetchedAt);
  if (!Number.isNaN(fetchedDate.getTime())) {
    lines.push(`最后更新：${fetchedDate.toLocaleString()}`);
  }
  lines.push('点击查看详情与刷新');
  return lines.join('\n');
}

function formatNotificationSummary(snapshot: McodeQuotaSnapshot): string {
  if (!snapshot.ok) {
    return `MiniMax Code 额度刷新失败：${snapshot.error || '未知错误'}`;
  }
  const parts: string[] = [];
  if (snapshot.tokenPlanQuotaState === 'available' && snapshot.tokenPlanQuota) {
    const fh = snapshot.tokenPlanQuota.fiveHour;
    const wk = snapshot.tokenPlanQuota.weekly;
    if (fh) {
      parts.push(fh.unlimited ? '5h 无限' : `5h 剩余 ${fh.remainingPercent ?? '?'}%`);
    }
    if (wk) {
      parts.push(wk.unlimited ? '周 无限' : `周 剩余 ${wk.remainingPercent ?? '?'}%`);
    }
  } else if (snapshot.tokenPlanQuotaState === 'not-subscribed') {
    parts.push('未订阅 Token Plan');
  }
  if (snapshot.tokenPlanSummary?.creditBalance !== undefined) {
    parts.push(`余额 ${formatCreditBalance(snapshot.tokenPlanSummary.creditBalance)}`);
  }
  if (parts.length === 0) {
    parts.push(`状态 ${snapshot.status}`);
  }
  return `MiniMax Code：${parts.join(' · ')}`;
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

  let currentModel: string | null =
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

  return { models, currentModel, modes };
}

async function probeMcodeAcp(
  nodeExe: string,
  launcherArgs: string[],
  options: { includeStatus?: boolean; timeoutMs?: number } = {},
): Promise<AcpProbeResult> {
  const { includeStatus = false, timeoutMs = 25000 } = options;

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
      currentModel: null,
      agentInfo: null,
      statusText: null,
      error: `Failed to spawn mcode acp: ${errorMessage(err)}`,
    };
  }

  let settled = false;
  let stdoutBuf = '';
  let stderrBuf = '';
  let sessionId: string | null = null;
  let agentInfo: AcpProbeResult['agentInfo'] = null;
  let models: AcpProbeModel[] = [];
  let modes: string[] = [];
  let currentModel: string | null = null;
  let statusChunks = '';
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
      discoveredModelCount: models.length,
      models,
      modes,
      currentModel,
      agentInfo,
      statusText: statusChunks.trim() || null,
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
            currentModel: null,
            agentInfo: null,
            statusText: null,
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
            currentModel: null,
            agentInfo,
            statusText: null,
            error: `session/new error: ${msg.error.message || JSON.stringify(msg.error)}`,
          });
          return;
        }
        sessionId = typeof msg.result?.sessionId === 'string' ? msg.result.sessionId : null;
        const extracted = extractModelsFromSessionNew(msg.result);
        models = extracted.models;
        currentModel = extracted.currentModel;
        modes = extracted.modes;

        if (includeStatus && sessionId) {
          send({
            jsonrpc: '2.0',
            id: 3,
            method: 'session/prompt',
            params: {
              sessionId,
              prompt: [{ type: 'text', text: '/status' }],
            },
          });
        } else if (sessionId) {
          send({
            jsonrpc: '2.0',
            id: 4,
            method: 'session/close',
            params: { sessionId },
          });
        } else {
          void finish({
            ok: true,
            discoveredModelCount: models.length,
            models,
            modes,
            currentModel,
            agentInfo,
            statusText: null,
          });
        }
      } else if (msg.method === 'session/update') {
        const upd = msg.params?.update;
        if (
          includeStatus &&
          upd?.sessionUpdate === 'agent_message_chunk' &&
          upd?.content?.type === 'text' &&
          typeof upd.content.text === 'string'
        ) {
          statusChunks += upd.content.text;
        }
      } else if (msg.id === 3) {
        if (sessionId) {
          send({
            jsonrpc: '2.0',
            id: 4,
            method: 'session/close',
            params: { sessionId },
          });
        } else {
          void finish({
            ok: true,
            discoveredModelCount: models.length,
            models,
            modes,
            currentModel,
            agentInfo,
            statusText: redactSecrets(statusChunks.trim()) || null,
          });
        }
      } else if (msg.id === 4) {
        void finish({
          ok: true,
          discoveredModelCount: models.length,
          models,
          modes,
          currentModel,
          agentInfo,
          statusText: redactSecrets(statusChunks.trim()) || null,
        });
      }
    }
  });

  child.on('error', (err) => {
    void finish({
      ok: false,
      discoveredModelCount: models.length,
      models,
      modes,
      currentModel,
      agentInfo,
      statusText: null,
      error: `mcode acp process error: ${errorMessage(err)}`,
    });
  });

  child.on('exit', (code, signal) => {
    if (!settled) {
      void finish({
        ok: false,
        discoveredModelCount: models.length,
        models,
        modes,
        currentModel,
        agentInfo,
        statusText: null,
        error: `mcode acp exited early (code=${code}, signal=${signal})${stderrBuf ? `: ${redactSecrets(stderrBuf).slice(0, 240)}` : ''}`,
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
      },
    },
  });

  return resultPromise;
}

function parseStatusField(statusText: string | null, label: string): string | null {
  if (!statusText) return null;
  const re = new RegExp(`^${label}:\\s*(.+)$`, 'im');
  const m = statusText.match(re);
  return m?.[1]?.trim() || null;
}

async function fetchMcodeQuota(
  nodeExe: string,
  extensionPath: string,
  binaryPath: string,
  profile: string,
  options: { checkin?: boolean; timeoutMs?: number } = {},
): Promise<McodeQuotaSnapshot> {
  const { checkin = false, timeoutMs = 20000 } = options;
  const fetchedAt = new Date().toISOString();
  const probeScript = path.join(extensionPath, 'quota-probe.mjs');
  const args = [probeScript];
  if (binaryPath.trim()) {
    args.push('--binary', expandHome(binaryPath));
  }
  if (profile.trim()) {
    args.push('--profile', profile.trim());
  }
  if (checkin) {
    args.push('--checkin');
  }

  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(nodeExe, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (err) {
    const failed: McodeQuotaSnapshot = {
      ok: false,
      fetchedAt,
      release: resolveMcodeInfo(binaryPath).release,
      dataDir: resolveDataDir(profile),
      status: 'error',
      authMode: null,
      modelSource: null,
      managedTokenPresent: false,
      defaultModel: null,
      warnings: [],
      tokenPlanQuotaState: null,
      tokenPlanQuota: null,
      tokenPlanSummary: null,
      checkin: null,
      sessionCount: 0,
      summary: '',
      error: `Failed to start quota-probe.mjs: ${errorMessage(err)}`,
    };
    failed.summary = formatNotificationSummary(failed);
    return failed;
  }

  let stdout = '';
  let stderr = '';
  let timedOut = false;

  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
      child.once('close', (code, signal) => resolve({ code, signal }));
      child.once('error', () => resolve({ code: -1, signal: null }));
    },
  );

  const timer = setTimeout(() => {
    timedOut = true;
    try {
      child.kill();
    } catch {
      // Ignore.
    }
  }, timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  child.stdout?.on('data', (chunk) => {
    stdout += String(chunk);
  });
  child.stderr?.on('data', (chunk) => {
    stderr += String(chunk);
    if (stderr.length > 4000) stderr = stderr.slice(-4000);
  });

  const { code, signal } = await exitPromise;
  clearTimeout(timer);

  if (timedOut) {
    const failed: McodeQuotaSnapshot = {
      ok: false,
      fetchedAt,
      release: resolveMcodeInfo(binaryPath).release,
      dataDir: resolveDataDir(profile),
      status: 'error',
      authMode: null,
      modelSource: null,
      managedTokenPresent: false,
      defaultModel: null,
      warnings: [],
      tokenPlanQuotaState: null,
      tokenPlanQuota: null,
      tokenPlanSummary: null,
      checkin: null,
      sessionCount: 0,
      summary: '',
      error: `quota-probe.mjs timed out after ${timeoutMs}ms`,
    };
    failed.summary = formatNotificationSummary(failed);
    return failed;
  }

  const lines = stdout.split(/\r?\n/);
  let payloadLine = '';
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith(QUOTA_OUTPUT_PREFIX)) {
      payloadLine = lines[i].slice(QUOTA_OUTPUT_PREFIX.length);
      break;
    }
  }

  if (!payloadLine) {
    const failed: McodeQuotaSnapshot = {
      ok: false,
      fetchedAt,
      release: resolveMcodeInfo(binaryPath).release,
      dataDir: resolveDataDir(profile),
      status: 'error',
      authMode: null,
      modelSource: null,
      managedTokenPresent: false,
      defaultModel: null,
      warnings: [],
      tokenPlanQuotaState: null,
      tokenPlanQuota: null,
      tokenPlanSummary: null,
      checkin: null,
      sessionCount: 0,
      summary: '',
      error: `quota-probe.mjs returned no JSON payload (exit code=${code}, signal=${signal})${stderr ? `: ${redactSecrets(stderr).slice(0, 260)}` : ''}`,
    };
    failed.summary = formatNotificationSummary(failed);
    return failed;
  }

  try {
    const raw = JSON.parse(payloadLine);
    const snapshot: McodeQuotaSnapshot = {
      ok: Boolean(raw?.ok),
      fetchedAt,
      release: typeof raw?.release === 'string' ? raw.release : null,
      dataDir: typeof raw?.dataDir === 'string' ? raw.dataDir : resolveDataDir(profile),
      status: typeof raw?.status === 'string' ? raw.status : raw?.ok ? 'ready' : 'error',
      authMode: typeof raw?.authMode === 'string' ? raw.authMode : null,
      modelSource: typeof raw?.modelSource === 'string' ? raw.modelSource : null,
      managedTokenPresent: Boolean(raw?.managedTokenPresent),
      defaultModel: typeof raw?.defaultModel === 'string' ? raw.defaultModel : null,
      warnings: Array.isArray(raw?.warnings) ? raw.warnings.map((w: unknown) => String(w)) : [],
      tokenPlanQuotaState:
        typeof raw?.tokenPlanQuotaState === 'string' ? raw.tokenPlanQuotaState : null,
      tokenPlanQuota: raw?.tokenPlanQuota && typeof raw.tokenPlanQuota === 'object' ? raw.tokenPlanQuota : null,
      tokenPlanSummary:
        raw?.tokenPlanSummary && typeof raw.tokenPlanSummary === 'object'
          ? raw.tokenPlanSummary
          : null,
      checkin: raw?.checkin && typeof raw.checkin === 'object' ? (raw.checkin as McodeCheckinInfo) : null,
      sessionCount: typeof raw?.sessionCount === 'number' ? raw.sessionCount : 0,
      summary: '',
      ...(raw?.error ? { error: String(raw.error) } : {}),
    };
    snapshot.summary = formatNotificationSummary(snapshot);
    return snapshot;
  } catch (err) {
    const failed: McodeQuotaSnapshot = {
      ok: false,
      fetchedAt,
      release: resolveMcodeInfo(binaryPath).release,
      dataDir: resolveDataDir(profile),
      status: 'error',
      authMode: null,
      modelSource: null,
      managedTokenPresent: false,
      defaultModel: null,
      warnings: [],
      tokenPlanQuotaState: null,
      tokenPlanQuota: null,
      tokenPlanSummary: null,
      checkin: null,
      sessionCount: 0,
      summary: '',
      error: `Failed to parse quota-probe output: ${errorMessage(err)}`,
    };
    failed.summary = formatNotificationSummary(failed);
    return failed;
  }
}

export async function activate(context: any): Promise<Disposable> {
  let disposed = false;
  let startupTimer: ReturnType<typeof setTimeout> | null = null;
  let initialQuotaTimer: ReturnType<typeof setTimeout> | null = null;
  let quotaInterval: ReturnType<typeof setInterval> | null = null;
  let autoCheckinInterval: ReturnType<typeof setInterval> | null = null;
  let opQueue: Promise<unknown> = Promise.resolve();
  let suppressSettingsSync = false;
  let quotaLoading = false;
  let checkinLoading = false;
  let quotaInFlight: Promise<McodeQuotaSnapshot> | null = null;
  let checkinInFlight: Promise<McodeQuotaSnapshot> | null = null;
  let lastQuotaSnapshot: McodeQuotaSnapshot | null = null;
  let lastAutoCheckinDate: string | null = null;

  const disposables: Disposable[] = [];

  function enqueueMcodeOp<T>(fn: () => Promise<T>): Promise<T> {
    const next = opQueue.then(fn, fn);
    opQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  const getConfig = (): PluginConfig => {
    const providerIdRaw = String(context.settings.get('providerId', 'mcode-acp') ?? 'mcode-acp');
    const providerId = providerIdRaw.trim() || 'mcode-acp';
    const providerNameRaw = String(
      context.settings.get('providerName', 'MiniMax Code (ACP)') ?? 'MiniMax Code (ACP)',
    );
    const providerName = providerNameRaw.trim() || 'MiniMax Code (ACP)';
    const binaryPath = String(context.settings.get('binaryPath', '') ?? '');
    const profile = String(context.settings.get('profile', '') ?? '');
    const ptcMode = normalizePtcMode(context.settings.get('ptcMode', 'default'));
    const configPath = String(context.settings.get('configPath', '') ?? '');
    const autoSyncOnStartup = Boolean(context.settings.get('autoSyncOnStartup', true));
    const autoEnableNewModels = Boolean(context.settings.get('autoEnableNewModels', true));
    const autoEnableScope = normalizeAutoEnableScope(
      context.settings.get('autoEnableScope', 'minimax-and-default'),
    );
    const showQuotaStatusBar = Boolean(context.settings.get('showQuotaStatusBar', true));
    const autoDailyCheckin = Boolean(context.settings.get('autoDailyCheckin', true));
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
      profile,
      ptcMode,
      configPath,
      autoSyncOnStartup,
      autoEnableNewModels,
      autoEnableScope,
      showQuotaStatusBar,
      quotaRefreshIntervalMinutes,
      autoDailyCheckin,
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
    const info = resolveMcodeInfo(cfg.binaryPath);
    const mcodeFlags = buildAcpFlags(cfg);
    const launcherArgs = buildLauncherArgs(context.extensionPath, cfg.binaryPath, mcodeFlags);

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
        `Created ACP provider '${cfg.providerId}' (${cfg.providerName}) using ${info.target} (${info.source}, release=${info.release || 'unknown'})`,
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
        `Updated ACP provider '${cfg.providerId}' (${cfg.providerName}) using ${info.target} (${info.source}, release=${info.release || 'unknown'})`,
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
      const configuredDefault =
        readConfiguredDefaultModel(cfg.profile) || lastQuotaSnapshot?.defaultModel || null;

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
          const nextEnabled = isFallbackOnly
            ? discoveredIds
            : selectAutoEnabledModels(discoveredIds, cfg.autoEnableScope, configuredDefault);
          await almaApiRequest(`/api/providers/${encodeURIComponent(cfg.providerId)}/models`, {
            method: 'PUT',
            body: JSON.stringify({ models: nextEnabled }),
          });
          enabledCount = nextEnabled.length;
          context.logger.info(
            `Enabled ${enabledCount}/${discoveredCount} discovered models for '${cfg.providerId}' (scope=${cfg.autoEnableScope})`,
          );
        }

        if (isFallbackOnly) {
          authWarning =
            'MiniMax Code ACP connected, but returned no models (fallback "default" only). Run "mcode login" in a terminal and sync again.';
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
          const probe = await probeMcodeAcp(nodeExe, launcherArgs, { timeoutMs: 45000 });
          if (probe.ok) {
            if (probe.models.length > 0) {
              const discoveredIds = probe.models.map((m) => m.id);
              const nextEnabled = shouldAutoEnable(false)
                ? selectAutoEnabledModels(
                    discoveredIds,
                    cfg.autoEnableScope,
                    probe.currentModel || configuredDefault,
                  )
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
                'MiniMax Code ACP connected, but returned no models (fallback "default" only). Run "mcode login" in a terminal and sync again.';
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
                `MiniMax Code ACP provider ${action}, but model discovery failed (${modelFetchError}).`,
                { type: 'warning', duration: 6500 },
              );
            }
          }
        } else {
          modelFetchError = fetchErr;
          context.logger.warn(`Model discovery failed for '${cfg.providerId}': ${modelFetchError}`);
          if (notify) {
            context.ui.showNotification(
              `MiniMax Code ACP provider ${action}, but model discovery failed (${modelFetchError}).`,
              { type: 'warning', duration: 6500 },
            );
          }
        }
      }
    }

    if (notify && !authWarning && !modelFetchError) {
      const summary = refreshModels
        ? `MiniMax Code ACP ${action}: ${discoveredCount} models discovered (${enabledCount} enabled, scope: ${cfg.autoEnableScope}).`
        : `MiniMax Code ACP ${action} (args: ${mcodeFlags.join(' ')}).`;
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
      release: info.release,
      acpArgs: mcodeFlags,
      discoveredCount,
      enabledCount,
      autoEnableScope: cfg.autoEnableScope,
      ...(authWarning ? { authWarning } : {}),
      ...(modelFetchError ? { modelFetchError } : {}),
    };
  }

  function syncProvider(options: SyncOptions = {}): Promise<SyncResult> {
    return enqueueMcodeOp(() => doSyncProvider(options));
  }

  const statusItem = context.ui.createStatusBarItem({
    id: 'quota',
    alignment: 'right',
    priority: 19,
  });
  statusItem.icon = MCODE_SVG_ICON;
  statusItem.command = `${context.id}.quota`;
  disposables.push(statusItem);

  const quotaPanel = context.ui.createPanel({
    id: 'quota-panel',
    title: 'MiniMax Code 额度',
    icon: MCODE_SVG_ICON,
    html: QUOTA_PANEL_HTML,
  });
  disposables.push(quotaPanel);

  const getPanelState = () => ({
    loading: quotaLoading,
    checkinLoading,
    snapshot: lastQuotaSnapshot,
  });

  const applyStatusItem = (snapshot: McodeQuotaSnapshot | null) => {
    if (disposed) return;
    statusItem.text = formatStatusBarText(snapshot);
    statusItem.tooltip = formatTooltip(snapshot);
  };

  try {
    const cached = await context.storage.local.get(QUOTA_STORAGE_KEY, null);
    if (cached && typeof cached === 'object' && typeof cached.fetchedAt === 'string') {
      lastQuotaSnapshot = cached as McodeQuotaSnapshot;
    }
  } catch (err) {
    context.logger.debug?.(`Failed to load cached mcode quota snapshot: ${errorMessage(err)}`);
  }

  try {
    const storedDate = await context.storage.local.get(AUTO_CHECKIN_DATE_KEY, null);
    if (typeof storedDate === 'string' && storedDate.trim()) {
      lastAutoCheckinDate = storedDate.trim();
    }
  } catch (err) {
    context.logger.debug?.(`Failed to load last auto check-in date: ${errorMessage(err)}`);
  }

  applyStatusItem(lastQuotaSnapshot);
  if (getConfig().showQuotaStatusBar) {
    statusItem.show();
  }

  async function persistAutoCheckinDate(dateKey: string): Promise<void> {
    lastAutoCheckinDate = dateKey;
    try {
      await context.storage.local.set(AUTO_CHECKIN_DATE_KEY, dateKey);
    } catch (err) {
      context.logger.debug?.(`Failed to persist last auto check-in date: ${errorMessage(err)}`);
    }
  }

  function runCheckin(options: { notify?: boolean; isAuto?: boolean } = {}): Promise<McodeQuotaSnapshot> {
    if (checkinInFlight) {
      return checkinInFlight;
    }
    const { notify = true, isAuto = false } = options;
    checkinLoading = true;
    if (!disposed) {
      quotaPanel.postMessage(getPanelState());
    }

    const task = enqueueMcodeOp(async () => {
      const cfg = getConfig();
      const nodeExe = resolveNodeExecutable();
      return await fetchMcodeQuota(nodeExe, context.extensionPath, cfg.binaryPath, cfg.profile, {
        checkin: true,
        timeoutMs: 25000,
      });
    })
      .then(async (snapshot) => {
        checkinLoading = false;
        lastQuotaSnapshot = snapshot;
        if (snapshot.ok) {
          try {
            await context.storage.local.set(QUOTA_STORAGE_KEY, snapshot);
          } catch (err) {
            context.logger.debug?.(`Failed to persist mcode quota snapshot: ${errorMessage(err)}`);
          }
          if (
            snapshot.checkin?.status === 'claimed' ||
            snapshot.checkin?.status === 'already-claimed'
          ) {
            await persistAutoCheckinDate(getLocalDateKey());
          }
        }
        if (!disposed) {
          applyStatusItem(snapshot);
          quotaPanel.postMessage(getPanelState());
          if (notify) {
            const msg = formatCheckinNotification(snapshot);
            if (isAuto) {
              // Stay quiet on auto runs when already claimed so restarts are not noisy.
              if (snapshot.ok && snapshot.checkin?.status === 'claimed') {
                context.ui.showNotification(msg, { type: 'success', duration: 6000 });
              }
            } else {
              const type = !snapshot.ok
                ? 'warning'
                : snapshot.checkin?.status === 'claimed'
                  ? 'success'
                  : snapshot.checkin?.status === 'already-claimed'
                    ? 'info'
                    : 'warning';
              context.ui.showNotification(msg, {
                type,
                duration: type === 'success' ? 6000 : 4500,
              });
            }
          }
        }
        return snapshot;
      })
      .catch((err) => {
        checkinLoading = false;
        const cfg = getConfig();
        const failed: McodeQuotaSnapshot = {
          ok: false,
          fetchedAt: new Date().toISOString(),
          release: resolveMcodeInfo(cfg.binaryPath).release,
          dataDir: resolveDataDir(cfg.profile),
          status: 'error',
          authMode: null,
          modelSource: null,
          managedTokenPresent: lastQuotaSnapshot?.managedTokenPresent ?? false,
          defaultModel: lastQuotaSnapshot?.defaultModel ?? null,
          warnings: [],
          tokenPlanQuotaState: lastQuotaSnapshot?.tokenPlanQuotaState ?? null,
          tokenPlanQuota: lastQuotaSnapshot?.tokenPlanQuota ?? null,
          tokenPlanSummary: lastQuotaSnapshot?.tokenPlanSummary ?? null,
          checkin: lastQuotaSnapshot?.checkin ?? null,
          sessionCount: lastQuotaSnapshot?.sessionCount ?? 0,
          summary: '',
          error: errorMessage(err),
        };
        failed.summary = formatNotificationSummary(failed);
        if (!disposed) {
          applyStatusItem(failed);
          quotaPanel.postMessage({ loading: quotaLoading, checkinLoading: false, snapshot: failed });
          if (notify && !isAuto) {
            context.ui.showNotification(formatCheckinNotification(failed), {
              type: 'warning',
              duration: 6500,
            });
          }
        }
        return failed;
      })
      .finally(() => {
        checkinInFlight = null;
      });

    checkinInFlight = task;
    return task;
  }

  function maybeAutoCheckin(snapshot: McodeQuotaSnapshot): void {
    if (disposed || !getConfig().autoDailyCheckin || !snapshot.ok || !snapshot.managedTokenPresent) {
      return;
    }
    const todayKey = getLocalDateKey();
    if (lastAutoCheckinDate === todayKey) {
      return;
    }
    if (snapshot.checkin?.claimedToday) {
      void persistAutoCheckinDate(todayKey);
      return;
    }
    if (snapshot.checkin?.canClaim || !snapshot.checkin) {
      void runCheckin({ notify: true, isAuto: true }).catch((err) => {
        context.logger.debug?.(`Auto daily check-in failed: ${errorMessage(err)}`);
      });
    }
  }

  function refreshQuota(options: { notify?: boolean } = {}): Promise<McodeQuotaSnapshot> {
    if (quotaInFlight) {
      return quotaInFlight;
    }
    const { notify = false } = options;
    quotaLoading = true;
    if (!lastQuotaSnapshot && !disposed) {
      statusItem.text = 'MCode: 加载中...';
      statusItem.tooltip = '正在读取 MiniMax Code 额度与余额…';
    }
    if (!disposed) {
      quotaPanel.postMessage(getPanelState());
    }

    const task = enqueueMcodeOp(async () => {
      const cfg = getConfig();
      const nodeExe = resolveNodeExecutable();
      return await fetchMcodeQuota(nodeExe, context.extensionPath, cfg.binaryPath, cfg.profile, {
        checkin: false,
        timeoutMs: 20000,
      });
    })
      .then(async (snapshot) => {
        quotaLoading = false;
        lastQuotaSnapshot = snapshot;
        if (snapshot.ok) {
          try {
            await context.storage.local.set(QUOTA_STORAGE_KEY, snapshot);
          } catch (err) {
            context.logger.debug?.(`Failed to persist mcode quota snapshot: ${errorMessage(err)}`);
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
          if (snapshot.ok) {
            maybeAutoCheckin(snapshot);
          }
        }
        return snapshot;
      })
      .catch((err) => {
        quotaLoading = false;
        const cfg = getConfig();
        const failed: McodeQuotaSnapshot = {
          ok: false,
          fetchedAt: new Date().toISOString(),
          release: resolveMcodeInfo(cfg.binaryPath).release,
          dataDir: resolveDataDir(cfg.profile),
          status: 'error',
          authMode: null,
          modelSource: null,
          managedTokenPresent: false,
          defaultModel: lastQuotaSnapshot?.defaultModel ?? null,
          warnings: [],
          tokenPlanQuotaState: lastQuotaSnapshot?.tokenPlanQuotaState ?? null,
          tokenPlanQuota: lastQuotaSnapshot?.tokenPlanQuota ?? null,
          tokenPlanSummary: lastQuotaSnapshot?.tokenPlanSummary ?? null,
          checkin: lastQuotaSnapshot?.checkin ?? null,
          sessionCount: lastQuotaSnapshot?.sessionCount ?? 0,
          summary: '',
          error: errorMessage(err),
        };
        failed.summary = formatNotificationSummary(failed);
        if (!disposed) {
          applyStatusItem(failed);
          quotaPanel.postMessage({ loading: false, checkinLoading, snapshot: failed });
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
    } else if (msg.type === 'checkin') {
      void runCheckin({ notify: true, isAuto: false });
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
            context.logger.debug?.(`Periodic mcode quota refresh failed: ${errorMessage(err)}`);
          });
        }
      }, minutes * 60_000);
      if (typeof (quotaInterval as { unref?: () => void }).unref === 'function') {
        (quotaInterval as { unref: () => void }).unref();
      }
    }
  };

  const scheduleAutoCheckinTimer = () => {
    if (autoCheckinInterval) {
      clearInterval(autoCheckinInterval);
      autoCheckinInterval = null;
    }
    if (getConfig().autoDailyCheckin && !disposed) {
      autoCheckinInterval = setInterval(() => {
        if (disposed || !getConfig().autoDailyCheckin) return;
        const todayKey = getLocalDateKey();
        if (lastAutoCheckinDate === todayKey) return;
        void runCheckin({ notify: true, isAuto: true }).catch((err) => {
          context.logger.debug?.(`Cross-day auto check-in failed: ${errorMessage(err)}`);
        });
      }, 60 * 60_000);
      if (typeof (autoCheckinInterval as { unref?: () => void }).unref === 'function') {
        (autoCheckinInterval as { unref: () => void }).unref();
      }
    }
  };

  disposables.push(
    context.commands.register('checkin', {
      title: 'MiniMax Code Daily Check-in',
      description: 'Claim MiniMax Code daily check-in Credits and refresh balance',
      handler: async (opts?: { silent?: boolean }) => {
        return await runCheckin({ notify: opts?.silent !== true, isAuto: false });
      },
    }),
  );

  disposables.push(
    context.commands.register('quota', {
      title: 'Show MiniMax Code Quota & Balance',
      description: 'Open MiniMax Code quota & balance side panel and refresh',
      handler: async () => {
        quotaPanel.show();
        quotaPanel.postMessage(getPanelState());
        return await refreshQuota({ notify: false });
      },
    }),
  );

  disposables.push(
    context.commands.register('refreshQuota', {
      title: 'Refresh MiniMax Code Quota & Balance',
      description: 'Refresh MiniMax Code Token Plan quota and account balance',
      handler: async (opts?: { silent?: boolean }) => {
        return await refreshQuota({ notify: opts?.silent !== true });
      },
    }),
  );

  disposables.push(
    context.commands.register('sync', {
      title: 'Sync MiniMax Code ACP Provider & Models',
      description: 'Create/update MiniMax Code ACP provider and discover models',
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
      title: 'Check MiniMax Code Login & Provider Status',
      description: 'Run mcode provider list and probe ACP /status for login and model readiness',
      handler: async () => {
        return await enqueueMcodeOp(async () => {
          const cfg = getConfig();
          const nodeExe = resolveNodeExecutable();
          const info = resolveMcodeInfo(cfg.binaryPath);
          const profileArgs = cfg.profile.trim() ? ['--profile', cfg.profile.trim()] : [];

          let providerListOutput = '';
          try {
            const listArgs = buildLauncherArgs(context.extensionPath, cfg.binaryPath, [
              'provider',
              'list',
              ...profileArgs,
            ]);
            const { stdout, stderr } = await execFileAsync(nodeExe, listArgs, {
              timeout: 15000,
              windowsHide: true,
            });
            providerListOutput = redactSecrets(String(stdout || stderr || '').trim());
          } catch (err) {
            const e = err as { stdout?: string; stderr?: string; message?: string };
            providerListOutput = redactSecrets(String(e?.stderr || e?.stdout || e?.message || err).trim());
          }

          const acpArgs = buildLauncherArgs(context.extensionPath, cfg.binaryPath, buildAcpFlags(cfg));
          const probe = await probeMcodeAcp(nodeExe, acpArgs, {
            includeStatus: true,
            timeoutMs: 25000,
          });

          const statusVal = parseStatusField(probe.statusText, 'Account status') || (probe.ok ? 'unknown' : 'error');
          const authMode = parseStatusField(probe.statusText, 'Authentication');
          const modelSource = parseStatusField(probe.statusText, 'Model source');
          const managedTokenStr = parseStatusField(probe.statusText, 'Managed token');
          const managedTokenPresent =
            managedTokenStr === 'present' ? true : managedTokenStr === 'missing' ? false : null;

          const authenticated =
            probe.ok &&
            statusVal !== 'needs-login' &&
            (statusVal === 'ready' || probe.discoveredModelCount > 0);

          const summary = authenticated
            ? `MiniMax Code ready (mcode ${probe.agentInfo?.version || info.release || '?'}, auth: ${authMode || 'ok'}, models: ${probe.discoveredModelCount}).`
            : probe.error
              ? `MiniMax Code check failed: ${probe.error}`
              : `MiniMax Code needs login (status: ${statusVal}). Run "mcode login" in a terminal.`;

          const result: AuthResult = {
            authenticated,
            status: statusVal,
            authMode,
            modelSource,
            managedTokenPresent,
            discoveredModelCount: probe.discoveredModelCount,
            currentModel: probe.currentModel,
            agentInfo: probe.agentInfo,
            release: probe.agentInfo?.version || info.release,
            command: info.target,
            providerListOutput,
            statusText: probe.statusText,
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
      title: 'Test MiniMax Code ACP Connection',
      description: 'Verify Alma can initialize a MiniMax Code ACP session',
      handler: async () => {
        return await enqueueMcodeOp(async () => {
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
              `MiniMax Code ACP connection OK${latency ? ` (${latency}ms)` : ''}.`,
              { type: 'success' },
            );
          } else {
            context.ui.showNotification(
              `MiniMax Code ACP connection failed: ${result?.error || JSON.stringify(result)}`,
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
      title: 'Configure MiniMax Code ACP Options',
      description: 'Select PTC mode or initial model auto-enable scope preset',
      handler: async () => {
        const cfg = getConfig();
        const picked = await context.ui.showQuickPick(
          CONFIGURE_PRESETS.map((preset) => ({
            label: preset.label,
            description: preset.description,
            value: preset.value,
            detail:
              (preset.apply.ptcMode && preset.apply.ptcMode === cfg.ptcMode) ||
              (preset.apply.autoEnableScope && preset.apply.autoEnableScope === cfg.autoEnableScope)
                ? 'Currently active'
                : undefined,
          })),
          {
            title: 'MiniMax Code ACP Options',
            placeholder: `Select preset (ptc=${cfg.ptcMode}, scope=${cfg.autoEnableScope})`,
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
          if (chosen.apply.ptcMode !== undefined) {
            await context.settings.update('ptcMode', chosen.apply.ptcMode);
          }
          if (chosen.apply.autoEnableScope !== undefined) {
            await context.settings.update('autoEnableScope', chosen.apply.autoEnableScope);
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
      title: 'Remove MiniMax Code ACP Provider',
      description: 'Delete the managed MiniMax Code ACP provider from Alma',
      handler: async (opts?: { force?: boolean }) => {
        const cfg = getConfig();
        if (opts?.force !== true) {
          const confirmed = await context.ui.showConfirmDialog(
            `Remove provider "${cfg.providerName}" (${cfg.providerId}) from Alma?`,
            {
              title: 'Remove MiniMax Code ACP Provider',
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
        context.ui.showNotification(`Removed MiniMax Code ACP provider "${cfg.providerId}".`, {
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
    if (change.key === 'autoDailyCheckin') {
      scheduleAutoCheckinTimer();
      if (getConfig().autoDailyCheckin && lastAutoCheckinDate !== getLocalDateKey()) {
        if (lastQuotaSnapshot?.ok) {
          maybeAutoCheckin(lastQuotaSnapshot);
        } else {
          void refreshQuota({ notify: false });
        }
      }
      return;
    }
    if (
      change.key === 'providerId' ||
      change.key === 'providerName' ||
      change.key === 'binaryPath' ||
      change.key === 'profile' ||
      change.key === 'ptcMode' ||
      change.key === 'configPath'
    ) {
      const shouldRefreshQuota = change.key === 'profile' || change.key === 'binaryPath';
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
  scheduleAutoCheckinTimer();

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
      context.logger.debug?.(`Initial mcode quota refresh failed: ${errorMessage(err)}`);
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
      if (autoCheckinInterval) {
        clearInterval(autoCheckinInterval);
        autoCheckinInterval = null;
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
