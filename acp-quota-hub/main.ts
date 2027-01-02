const CACHE_STORAGE_KEY = 'hubCache';
const STALE_MS = 2 * 60_000;

const HUB_SVG_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/></svg>';

const FRIENDLY_TITLES: Record<string, string> = {
  'deveco-acp-provider': 'DevEco Code',
  'mcode-acp-provider': 'MiniMax Code',
  'codebuddy-acp-provider': 'CodeBuddy Code',
  'trae-acp-provider': 'TRAE CLI',
  'grok-acp-provider': 'Grok CLI',
};

const SOURCE_ORDER: Record<string, number> = {
  'deveco-acp-provider': 0,
  'mcode-acp-provider': 1,
  'codebuddy-acp-provider': 2,
  'trae-acp-provider': 3,
  'grok-acp-provider': 4,
  'builtin:antigravity-acp': 10,
  'builtin:codex-acp': 11,
  'builtin:claude-code-acp': 12,
};

const BUILTIN_QUOTA_SUPPORTED_KEYS = new Set([
  'agy',
  'codex',
  'claude',
  'claude-code',
  'opencode-go',
]);

type SourceKind = 'plugin' | 'builtin-acp';

interface Disposable {
  dispose(): void;
}

interface QuotaWindow {
  name: string;
  group?: string;
  used: number;
  display?: string;
  resetsAt?: string;
}

interface QuotaAccount {
  id?: string;
  provider?: string;
  name?: string;
  icon?: string;
  account?: string;
  plan?: string;
  balance?: string;
  windows?: QuotaWindow[];
}

interface SourceDescriptor {
  id: string;
  kind: SourceKind;
  pluginId?: string;
  providerId?: string;
  quotaProviders?: string[];
  title: string;
  hasCheckin: boolean;
  hasSync: boolean;
  hasAuthStatus: boolean;
  hasTest: boolean;
}

interface HubSourceEntry {
  source: SourceDescriptor;
  loading: boolean;
  checkinLoading: boolean;
  snapshot: any | null;
  lastError: string | null;
}

interface HubCacheShape {
  updatedAt: string;
  sources: SourceDescriptor[];
  snapshots: Record<string, any>;
}

const HUB_PANEL_HTML = `<!DOCTYPE html>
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
    padding: 4px 9px;
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
    transition: opacity 0.15s ease, background 0.15s ease;
    white-space: nowrap;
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
  button.header-btn {
    padding: 5px 10px;
    font-size: 12px;
  }
  .card {
    background: var(--alma-card, #f9fafb);
    border: 1px solid var(--alma-border, #e5e7eb);
    border-radius: 10px;
    padding: 12px;
    margin-bottom: 10px;
  }
  .card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 10px;
  }
  .card-title-wrap {
    min-width: 0;
  }
  .card-title {
    font-size: 13px;
    font-weight: 600;
    margin: 0;
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .card-sub {
    font-size: 11px;
    color: var(--alma-muted-foreground, #6b7280);
    margin-top: 1px;
  }
  .badge {
    display: inline-block;
    font-size: 10px;
    font-weight: 500;
    padding: 1px 6px;
    border-radius: 999px;
    border: 1px solid var(--alma-border, #e5e7eb);
    background: var(--alma-background, #ffffff);
    color: var(--alma-muted-foreground, #6b7280);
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
    border-radius: 7px;
    padding: 8px 10px;
    color: var(--alma-destructive, #dc2626);
    font-size: 11px;
    margin-bottom: 8px;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .hint-box {
    background: var(--alma-muted, #f3f4f6);
    border-radius: 7px;
    padding: 9px 10px;
    color: var(--alma-muted-foreground, #6b7280);
    font-size: 12px;
    margin-bottom: 8px;
  }
  .window-item + .window-item {
    margin-top: 10px;
    padding-top: 10px;
    border-top: 1px solid var(--alma-border, #e5e7eb);
  }
  .window-head {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 8px;
    margin-bottom: 5px;
  }
  .window-name {
    font-weight: 600;
    font-size: 12px;
  }
  .window-pct {
    font-size: 11px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  .bar-track {
    width: 100%;
    height: 7px;
    border-radius: 999px;
    background: var(--alma-muted, #e5e7eb);
    overflow: hidden;
    margin-bottom: 4px;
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
    gap: 2px 10px;
    font-size: 11px;
    color: var(--alma-muted-foreground, #6b7280);
  }
  .kpi {
    background: var(--alma-background, #ffffff);
    border: 1px solid var(--alma-border, #e5e7eb);
    border-radius: 8px;
    padding: 8px 10px;
    margin-bottom: 8px;
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
  }
  .kpi-label {
    font-size: 11px;
    color: var(--alma-muted-foreground, #6b7280);
  }
  .kpi-value {
    font-size: 18px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
  }
  .meta-row {
    font-size: 11px;
    color: var(--alma-muted-foreground, #6b7280);
    padding-top: 8px;
    margin-top: 8px;
    border-top: 1px dashed var(--alma-border, #e5e7eb);
    display: flex;
    flex-wrap: wrap;
    gap: 4px 10px;
  }
  .section {
    margin-top: 10px;
    padding-top: 10px;
    border-top: 1px solid var(--alma-border, #e5e7eb);
  }
  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 6px;
    font-size: 11px;
    font-weight: 600;
    color: var(--alma-muted-foreground, #6b7280);
  }
  .checkin-grid {
    display: grid;
    grid-template-columns: repeat(7, minmax(0, 1fr));
    gap: 4px;
    margin-bottom: 8px;
  }
  .checkin-day {
    border: 1px solid var(--alma-border, #e5e7eb);
    background: var(--alma-background, #ffffff);
    border-radius: 6px;
    padding: 5px 2px;
    text-align: center;
    font-size: 10px;
    line-height: 1.25;
  }
  .checkin-day.claimed {
    border-color: #16a34a;
    background: rgba(22, 163, 74, 0.08);
    color: #15803d;
  }
  .checkin-day.claimable {
    border-color: #d97706;
    background: rgba(217, 119, 6, 0.08);
  }
  .checkin-day.today {
    box-shadow: 0 0 0 1px var(--alma-primary, #111827);
  }
  .checkin-day.today.claimable {
    box-shadow: 0 0 0 1px #d97706;
  }
  .checkin-day.disabled {
    opacity: 0.45;
  }
  .checkin-day-label {
    color: var(--alma-muted-foreground, #6b7280);
  }
  .checkin-day.claimed .checkin-day-label {
    color: #15803d;
    font-weight: 600;
  }
  .checkin-day-mark {
    font-weight: 600;
    margin-top: 1px;
    font-variant-numeric: tabular-nums;
  }
  .checkin-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .checkin-meta {
    font-size: 11px;
    color: var(--alma-muted-foreground, #6b7280);
  }
  .checkin-meta strong {
    color: var(--alma-foreground, #111827);
  }
  .card-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 10px;
    padding-top: 9px;
    border-top: 1px solid var(--alma-border, #e5e7eb);
  }
  .account-block + .account-block {
    margin-top: 10px;
    padding-top: 10px;
    border-top: 1px solid var(--alma-border, #e5e7eb);
  }
  .account-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    margin-bottom: 6px;
    font-size: 11px;
    font-weight: 600;
  }
  .group-block + .group-block {
    margin-top: 10px;
    padding-top: 10px;
    border-top: 1px dashed var(--alma-border, #e5e7eb);
  }
  .group-title {
    font-size: 11px;
    font-weight: 600;
    color: var(--alma-muted-foreground, #6b7280);
    margin-bottom: 6px;
  }
  .empty {
    background: var(--alma-card, #f9fafb);
    border: 1px dashed var(--alma-border, #e5e7eb);
    border-radius: 10px;
    padding: 18px 14px;
    text-align: center;
    color: var(--alma-muted-foreground, #6b7280);
    font-size: 12px;
  }
</style>
</head>
<body>
  <div class="header">
    <div>
      <h1 class="title">ACP 额度总览</h1>
      <div class="meta" id="headerMeta">正在读取…</div>
    </div>
    <button id="refreshAllBtn" class="primary header-btn">全部刷新</button>
  </div>
  <div id="cards"></div>

<script>
  const headerMetaEl = document.getElementById('headerMeta');
  const refreshAllBtn = document.getElementById('refreshAllBtn');
  const cardsEl = document.getElementById('cards');

  refreshAllBtn.addEventListener('click', () => alma.postMessage({ type: 'refreshAll' }));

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

  function fmtBalance(raw) {
    const n = Number(raw);
    if (!Number.isFinite(n)) return String(raw);
    return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function fmtTimeIso(iso) {
    if (!iso) return '尚未更新';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
  }

  function fmtDateMs(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleString();
  }

  function fmtPct(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return '0';
    const clamped = Math.min(100, Math.max(0, n));
    if (Math.abs(clamped - Math.round(clamped)) < 0.05) return String(Math.round(clamped));
    return clamped.toFixed(1).replace(/\.0$/, '');
  }

  function localizeWindowLabel(name) {
    const s = String(name || '').trim();
    if (/5\s*h|five\s*hour/i.test(s)) return '5 小时额度';
    if (/7\s*d/i.test(s)) return '7 天额度';
    if (/week/i.test(s)) return '周额度';
    if (/24\s*h|daily/i.test(s)) return '24h 额度';
    return s || '额度';
  }

  function appendUsedBar(parent, w) {
    const used = Number(w && w.used);
    const usedPct = Number.isFinite(used) ? Math.min(100, Math.max(0, used)) : 0;
    const remPct = Math.max(0, 100 - usedPct);

    const wrap = el('div', 'window-item');
    const head = el('div', 'window-head');
    head.appendChild(el('span', 'window-name', localizeWindowLabel(w && w.name)));
    head.appendChild(el('span', 'window-pct', '已用 ' + fmtPct(usedPct) + '% · 剩余 ' + fmtPct(remPct) + '%'));
    wrap.appendChild(head);

    const track = el('div', 'bar-track');
    const fill = el('div', 'bar-fill' + (usedPct >= 90 ? ' danger' : usedPct >= 75 ? ' warn' : ''));
    fill.style.width = Math.max(usedPct > 0 ? 1.5 : 0, usedPct) + '%';
    track.appendChild(fill);
    wrap.appendChild(track);

    const sub = el('div', 'window-sub');
    let hasSub = false;
    if (w && w.display) {
      sub.appendChild(el('span', '', String(w.display)));
      hasSub = true;
    }
    if (w && w.resetsAt) {
      const rt = fmtTimeIso(w.resetsAt);
      if (rt && rt !== '尚未更新') {
        sub.appendChild(el('span', '', '重置时间：' + rt));
        hasSub = true;
      }
    }
    if (hasSub) wrap.appendChild(sub);
    parent.appendChild(wrap);
  }

  function renderBuiltinAcpBody(body, source, snapshot, loading) {
    if (!snapshot) {
      body.appendChild(el('div', 'hint-box', loading ? '正在获取 ' + source.title + ' 额度…' : '暂无额度数据'));
      return;
    }
    const accounts = Array.isArray(snapshot.accounts) ? snapshot.accounts : [];
    if (accounts.length === 0) {
      body.appendChild(el('div', 'hint-box', 'Alma 暂未返回匹配的额度账号，请确认 CLI 已登录。'));
      return;
    }

    for (const acct of accounts) {
      const block = el('div', 'account-block');
      if (accounts.length > 1) {
        const ahead = el('div', 'account-head');
        ahead.appendChild(el('span', '', acct.account || acct.name || source.title));
        if (acct.plan) ahead.appendChild(el('span', 'badge', acct.plan));
        block.appendChild(ahead);
      }

      if (acct.balance) {
        const kpi = el('div', 'kpi');
        kpi.appendChild(el('span', 'kpi-label', '账户余额'));
        kpi.appendChild(el('span', 'kpi-value', String(acct.balance)));
        block.appendChild(kpi);
      }

      const windows = Array.isArray(acct.windows) ? acct.windows : [];
      const hasGroups = windows.some((w) => w && w.group);
      if (hasGroups) {
        const groups = [];
        const groupMap = new Map();
        for (const w of windows) {
          const g = (w && w.group) ? String(w.group) : '其他';
          if (!groupMap.has(g)) {
            const arr = [];
            groupMap.set(g, arr);
            groups.push([g, arr]);
          }
          groupMap.get(g).push(w);
        }
        for (const [gName, gWindows] of groups) {
          const gBlock = el('div', 'group-block');
          gBlock.appendChild(el('div', 'group-title', gName));
          for (const w of gWindows) appendUsedBar(gBlock, w);
          block.appendChild(gBlock);
        }
      } else {
        for (const w of windows) appendUsedBar(block, w);
      }

      body.appendChild(block);
    }

    const meta = el('div', 'meta-row');
    if (accounts.length === 1) {
      if (accounts[0].account) meta.appendChild(el('span', '', '账号：' + accounts[0].account));
      if (accounts[0].plan) meta.appendChild(el('span', '', '套餐：' + accounts[0].plan));
    }
    if (source.providerId) meta.appendChild(el('span', '', 'Provider：' + source.providerId));
    if (meta.childNodes.length > 0) body.appendChild(meta);
  }

  function renderDevecoBody(body, snapshot, loading) {
    if (!snapshot || !snapshot.quota) {
      body.appendChild(el('div', 'hint-box', loading ? '正在获取 DevEco 配额…' : '暂无配额数据'));
      return;
    }

    const keys = [
      ['hourly', (w) => (w && w.periodHours > 0 ? w.periodHours + 'h 额度' : '小时额度')],
      ['weekly', () => '周额度'],
      ['monthly', () => '月额度'],
    ];

    let activeCount = 0;
    for (const [k, labelFn] of keys) {
      const w = snapshot.quota[k];
      if (!w || !w.enabled) continue;
      activeCount++;
      const total = Number(w.total ?? 0);
      const used = Number(w.used ?? 0);
      const remaining = Number(w.remaining ?? Math.max(0, total - used));
      const usedPct = total > 0 ? Math.min(100, Math.max(0, (used / total) * 100)) : 0;
      const remPct = Math.max(0, 100 - usedPct);
      const pctText = usedPct > 0 && usedPct < 0.01 ? '<0.01%' : usedPct.toFixed(usedPct < 1 ? 2 : 1) + '%';

      const wrap = el('div', 'window-item');
      const head = el('div', 'window-head');
      head.appendChild(el('span', 'window-name', labelFn(w)));
      head.appendChild(el('span', 'window-pct', '已用 ' + pctText));
      wrap.appendChild(head);

      const track = el('div', 'bar-track');
      const fill = el('div', 'bar-fill' + (usedPct >= 90 ? ' danger' : usedPct >= 75 ? ' warn' : ''));
      fill.style.width = Math.max(usedPct > 0 ? 1.5 : 0, usedPct) + '%';
      track.appendChild(fill);
      wrap.appendChild(track);

      const sub = el('div', 'window-sub');
      sub.appendChild(el('span', '', fmtCompact(used) + ' / ' + fmtCompact(total)));
      sub.appendChild(el('span', '', '剩余 ' + fmtCompact(remaining) + '（' + remPct.toFixed(remPct > 99 ? 2 : 1) + '%）'));
      wrap.appendChild(sub);

      if (w.nextResetTime) {
        const rr = el('div', 'window-sub');
        rr.appendChild(el('span', '', '重置时间：' + w.nextResetTime));
        wrap.appendChild(rr);
      }
      body.appendChild(wrap);
    }

    if (activeCount === 0) {
      body.appendChild(el('div', 'hint-box', '未返回已启用窗口，请在终端执行 deveco providers login 后刷新。'));
    }

    const total = snapshot.usage && snapshot.usage.total;
    if (total) {
      const tokens = total.tokens || {};
      const sum = Number(tokens.input ?? 0) + Number(tokens.output ?? 0) + Number(tokens.reasoning ?? 0);
      const row = el('div', 'meta-row');
      row.appendChild(el('span', '', '近 7 天：' + fmtNum(total.sessions ?? 0) + ' 会话'));
      row.appendChild(el('span', '', fmtNum(total.messages ?? 0) + ' 消息'));
      row.appendChild(el('span', '', fmtCompact(sum) + ' Tokens'));
      if (Number(total.cost ?? 0) > 0) {
        row.appendChild(el('span', '', '$' + Number(total.cost).toFixed(4)));
      }
      body.appendChild(row);
    }
  }

  function appendRemainingBar(parent, label, win) {
    const wrap = el('div', 'window-item');
    const head = el('div', 'window-head');
    head.appendChild(el('span', 'window-name', label));
    if (win.unlimited) {
      head.appendChild(el('span', 'window-pct', '无限制'));
      wrap.appendChild(head);
    } else {
      const remPct = typeof win.remainingPercent === 'number'
        ? Math.min(100, Math.max(0, win.remainingPercent))
        : null;
      head.appendChild(el('span', 'window-pct', remPct === null ? '—' : '剩余 ' + remPct + '%'));
      wrap.appendChild(head);
      if (remPct !== null) {
        const track = el('div', 'bar-track');
        const fill = el('div', 'bar-fill' + (remPct <= 10 ? ' danger' : remPct <= 25 ? ' warn' : ''));
        fill.style.width = Math.max(remPct > 0 ? 1.5 : 0, remPct) + '%';
        track.appendChild(fill);
        wrap.appendChild(track);
      }
    }
    if (win.resetAtMs) {
      const rr = el('div', 'window-sub');
      rr.appendChild(el('span', '', '重置时间：' + fmtDateMs(win.resetAtMs)));
      wrap.appendChild(rr);
    }
    parent.appendChild(wrap);
  }

  function renderMcodeBody(body, source, snapshot, loading, checkinLoading) {
    if (!snapshot) {
      body.appendChild(el('div', 'hint-box', loading ? '正在获取 MiniMax Code 状态…' : '暂无状态数据'));
      return;
    }

    if (snapshot.tokenPlanQuotaState === 'available' && snapshot.tokenPlanQuota) {
      if (snapshot.tokenPlanQuota.fiveHour) {
        appendRemainingBar(body, '5 小时额度', snapshot.tokenPlanQuota.fiveHour);
      }
      if (snapshot.tokenPlanQuota.weekly) {
        appendRemainingBar(body, '周额度', snapshot.tokenPlanQuota.weekly);
      }
      if (snapshot.tokenPlanQuota.video) {
        const v = snapshot.tokenPlanQuota.video;
        const wrap = el('div', 'window-item');
        const head = el('div', 'window-head');
        head.appendChild(el('span', 'window-name', '视频额度'));
        head.appendChild(el('span', 'window-pct', v.unlimited ? '无限制' : (v.remainingCount ?? 0) + ' / ' + (v.totalCount ?? 0)));
        wrap.appendChild(head);
        body.appendChild(wrap);
      }
    }

    const summary = snapshot.tokenPlanSummary;
    if (summary && summary.creditBalance !== undefined && summary.creditBalance !== null) {
      const kpi = el('div', 'kpi');
      kpi.appendChild(el('span', 'kpi-label', '账户余额 (Credits)'));
      kpi.appendChild(el('span', 'kpi-value', fmtBalance(summary.creditBalance)));
      body.appendChild(kpi);
    }

    const meta = el('div', 'meta-row');
    if (snapshot.tokenPlanQuotaState === 'not-subscribed') {
      meta.appendChild(el('span', '', 'Token Plan：未订阅'));
    } else if (summary && summary.tier) {
      meta.appendChild(el('span', '', '套餐：' + summary.tier));
    }
    if (snapshot.authMode) meta.appendChild(el('span', '', '认证：' + snapshot.authMode));
    if (snapshot.modelSource) meta.appendChild(el('span', '', '来源：' + snapshot.modelSource));
    if (typeof snapshot.sessionCount === 'number') {
      meta.appendChild(el('span', '', snapshot.sessionCount + ' 会话'));
    }
    body.appendChild(meta);

    if (source.hasCheckin) {
      const ci = snapshot.checkin || null;
      const section = el('div', 'section');
      const head = el('div', 'section-head');
      head.appendChild(el('span', '', '每日签到'));
      const ciBadge = el('span', 'badge');
      if (ci && ci.claimedToday) {
        ciBadge.className = 'badge ok';
        ciBadge.textContent = '今日已签';
      } else if (ci && ci.canClaim) {
        ciBadge.className = 'badge warn';
        ciBadge.textContent = '今日可签';
      } else if (!snapshot.managedTokenPresent) {
        ciBadge.className = 'badge warn';
        ciBadge.textContent = '未登录';
      } else {
        ciBadge.textContent = ci ? '暂不可用' : '—';
      }
      head.appendChild(ciBadge);
      section.appendChild(head);

      if (ci && Array.isArray(ci.days) && ci.days.length > 0) {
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
        section.appendChild(grid);
      }

      const row = el('div', 'checkin-row');
      const ciMeta = el('div', 'checkin-meta');
      if (ci && ci.claimedJustNow && typeof ci.points === 'number') {
        ciMeta.appendChild(document.createTextNode('已领 '));
        ciMeta.appendChild(el('strong', '', '+' + ci.points));
        if (ci.streak > 0) ciMeta.appendChild(document.createTextNode(' · 连续 ' + ci.streak + ' 天'));
      } else if (ci && ci.claimedToday) {
        ciMeta.appendChild(el('span', '', ci.streak > 0 ? '本周期连续签到 ' + ci.streak + ' 天' : '今日已完成签到'));
      } else if (ci && ci.canClaim) {
        const today = Array.isArray(ci.days) ? ci.days.find((d) => d.isToday || d.status === 2) : null;
        const pts = today ? Number(today.points || 0) + Number(today.bonusPoints || 0) : 0;
        ciMeta.appendChild(document.createTextNode(pts > 0 ? '可领 ' : '今日可签到'));
        if (pts > 0) ciMeta.appendChild(el('strong', '', '+' + pts + ' Credits'));
      } else {
        ciMeta.appendChild(el('span', '', snapshot.managedTokenPresent ? '暂不可签到' : '请先执行 mcode login'));
      }
      row.appendChild(ciMeta);

      const ciBtn = el(
        'button',
        ci && ci.canClaim ? 'primary' : '',
        checkinLoading ? '签到中…' : ci && ci.claimedToday ? '今日已签' : '立即签到',
      );
      ciBtn.disabled = Boolean(loading || checkinLoading || !snapshot.managedTokenPresent || (ci && (ci.claimedToday || !ci.canClaim)));
      ciBtn.addEventListener('click', () => alma.postMessage({ type: 'checkin', sourceId: source.id, pluginId: source.pluginId }));
      row.appendChild(ciBtn);
      section.appendChild(row);
      body.appendChild(section);
    }
  }

  function renderGenericBody(body, source, snapshot, loading, checkinLoading) {
    if (!snapshot) {
      body.appendChild(el('div', 'hint-box', loading ? '正在读取…' : '暂无数据'));
      return;
    }
    const text = snapshot.summary || (snapshot.ok ? '状态正常' : snapshot.error || '拉取失败');
    body.appendChild(el('div', 'hint-box', text));
    if (source.hasCheckin) {
      const btn = el('button', 'primary', checkinLoading ? '签到中…' : '签到');
      btn.disabled = Boolean(loading || checkinLoading);
      btn.addEventListener('click', () => alma.postMessage({ type: 'checkin', sourceId: source.id, pluginId: source.pluginId }));
      body.appendChild(btn);
    }
  }

  function renderCard(entry) {
    const { source, loading, checkinLoading, snapshot, lastError } = entry;
    const isBuiltin = source.kind === 'builtin-acp';
    const card = el('div', 'card');

    const head = el('div', 'card-head');
    const titleWrap = el('div', 'card-title-wrap');
    const titleLine = el('div', 'card-title');
    titleLine.appendChild(el('span', '', source.title));
    if (isBuiltin) {
      titleLine.appendChild(el('span', 'badge', '内置 ACP'));
      const accts = snapshot && Array.isArray(snapshot.accounts) ? snapshot.accounts : [];
      if (accts.length === 1 && accts[0].plan) {
        titleLine.appendChild(el('span', 'badge', accts[0].plan));
      }
    } else if (snapshot && snapshot.release) {
      titleLine.appendChild(el('span', 'badge', 'v' + snapshot.release));
    }
    titleWrap.appendChild(titleLine);
    titleWrap.appendChild(
      el(
        'div',
        'card-sub',
        checkinLoading ? '正在执行签到…' : loading ? '正在刷新…' : snapshot ? '更新于 ' + fmtTimeIso(snapshot.fetchedAt) : '尚未更新',
      ),
    );
    head.appendChild(titleWrap);

    const statusBadge = el('span', 'badge');
    if (loading || checkinLoading) {
      statusBadge.textContent = '进行中';
    } else if (lastError || (snapshot && !snapshot.ok)) {
      statusBadge.className = 'badge danger';
      statusBadge.textContent = '异常';
    } else if (snapshot && snapshot.ok) {
      statusBadge.className = 'badge ok';
      statusBadge.textContent = '正常';
    } else {
      statusBadge.textContent = '待刷新';
    }
    head.appendChild(statusBadge);
    card.appendChild(head);

    const errText = lastError || (snapshot && !snapshot.ok ? snapshot.error : '');
    if (errText) {
      card.appendChild(el('div', 'error-box', errText));
    }

    const body = el('div');
    if (isBuiltin) {
      renderBuiltinAcpBody(body, source, snapshot, loading);
    } else if (source.pluginId === 'deveco-acp-provider' || (snapshot && snapshot.quota && snapshot.quota.hourly !== undefined)) {
      renderDevecoBody(body, snapshot, loading);
    } else if (
      source.pluginId === 'mcode-acp-provider' ||
      (snapshot && (snapshot.tokenPlanSummary !== undefined || snapshot.checkin !== undefined))
    ) {
      renderMcodeBody(body, source, snapshot, loading, checkinLoading);
    } else {
      renderGenericBody(body, source, snapshot, loading, checkinLoading);
    }
    card.appendChild(body);

    const actions = el('div', 'card-actions');
    const rfBtn = el('button', '', loading ? '刷新中…' : '刷新');
    rfBtn.disabled = Boolean(loading || checkinLoading);
    rfBtn.addEventListener('click', () => alma.postMessage({ type: 'refreshOne', sourceId: source.id, pluginId: source.pluginId }));
    actions.appendChild(rfBtn);

    if (!isBuiltin) {
      if (source.hasSync) {
        const btn = el('button', '', '同步模型');
        btn.addEventListener('click', () => alma.postMessage({ type: 'action', sourceId: source.id, pluginId: source.pluginId, action: 'sync' }));
        actions.appendChild(btn);
      }
      if (source.hasAuthStatus) {
        const btn = el('button', '', '检查登录');
        btn.addEventListener('click', () => alma.postMessage({ type: 'action', sourceId: source.id, pluginId: source.pluginId, action: 'authStatus' }));
        actions.appendChild(btn);
      }
      if (source.hasTest) {
        const btn = el('button', '', '测试连接');
        btn.addEventListener('click', () => alma.postMessage({ type: 'action', sourceId: source.id, pluginId: source.pluginId, action: 'test' }));
        actions.appendChild(btn);
      }
    }
    card.appendChild(actions);

    return card;
  }

  function render(state) {
    const entries = state && Array.isArray(state.entries) ? state.entries : [];
    const anyLoading = Boolean(state && state.anyLoading);
    refreshAllBtn.disabled = anyLoading;
    refreshAllBtn.textContent = anyLoading ? '刷新中…' : '全部刷新';

    const metaParts = ['已接入 ' + entries.length + ' 个来源'];
    if (state && state.updatedAt) {
      metaParts.push('更新于 ' + fmtTimeIso(state.updatedAt));
    }
    headerMetaEl.textContent = metaParts.join(' · ');

    cardsEl.replaceChildren();
    if (entries.length === 0) {
      cardsEl.appendChild(
        el('div', 'empty', '暂未发现已启用的 ACP 额度来源（插件或 Alma 内置 ACP）。'),
      );
      return;
    }

    for (const entry of entries) {
      cardsEl.appendChild(renderCard(entry));
    }
  }

  alma.onMessage(render);
  alma.postMessage({ type: 'ready' });
</script>
</body>
</html>`;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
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

function formatCompactNumber(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${(n / 1e9).toFixed(2).replace(/\.?0+$/, '')}B`;
  if (abs >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
  if (abs >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}K`;
  return String(Math.round(n));
}

function formatCreditBalance(raw: unknown): string {
  const n = Number(raw);
  if (!Number.isFinite(n)) return String(raw ?? '');
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatPct(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const clamped = Math.min(100, Math.max(0, n));
  if (Math.abs(clamped - Math.round(clamped)) < 0.05) return String(Math.round(clamped));
  return clamped.toFixed(1).replace(/\.0$/, '');
}

function shortWindowName(name: string): string {
  const s = String(name || '').trim();
  if (/5\s*h|five\s*hour/i.test(s)) return '5h';
  if (/7\s*d/i.test(s)) return '7d';
  if (/week/i.test(s)) return '周';
  if (/24\s*h|day|daily/i.test(s)) return '日';
  return s;
}

function shortGroupName(group: string): string {
  const s = String(group || '').trim();
  if (/gemini/i.test(s)) return 'Gemini';
  if (/claude.*gpt|gpt.*claude/i.test(s)) return 'Claude/GPT';
  return s;
}

function formatAccountSummary(account: QuotaAccount): string {
  const windows = Array.isArray(account.windows) ? account.windows : [];
  if (windows.length === 0) {
    if (account.balance) return `余额 ${account.balance}`;
    return account.plan ? `正常（${account.plan}）` : '暂无窗口';
  }

  const hasGroups = windows.some((w) => w && w.group);
  let body = '';
  if (hasGroups) {
    const groups: Array<[string, QuotaWindow[]]> = [];
    const map = new Map<string, QuotaWindow[]>();
    for (const w of windows) {
      const g = w.group ? String(w.group) : '其他';
      let list = map.get(g);
      if (!list) {
        list = [];
        map.set(g, list);
        groups.push([g, list]);
      }
      list.push(w);
    }
    body = groups
      .map(([g, list]) => {
        const sg = shortGroupName(g);
        const allFull = list.every((w) => Number(w.used ?? 0) <= 0);
        if (allFull) return `${sg} 剩 100%`;
        const parts = list.map((w) => {
          const used = Math.min(100, Math.max(0, Number(w.used ?? 0)));
          const rem = Math.max(0, 100 - used);
          return `${shortWindowName(w.name)} 剩 ${formatPct(rem)}%`;
        });
        return `${sg} ${parts.join(' / ')}`;
      })
      .join(' · ');
  } else {
    body = windows
      .map((w) => {
        const sw = shortWindowName(w.name);
        const used = Math.min(100, Math.max(0, Number(w.used ?? 0)));
        if (w.display && used >= 100) return `${sw} ${w.display}`;
        const rem = Math.max(0, 100 - used);
        return `${sw} 剩 ${formatPct(rem)}%`;
      })
      .join(' · ');
  }

  return account.plan ? `${body}（${account.plan}）` : body;
}

function formatBuiltinAcpSummary(accounts: QuotaAccount[]): string {
  if (!Array.isArray(accounts) || accounts.length === 0) {
    return '暂未返回额度账号';
  }
  if (accounts.length === 1) {
    return formatAccountSummary(accounts[0]);
  }
  return accounts
    .map((a) => `${a.account || a.name || '账号'}: ${formatAccountSummary(a)}`)
    .join(' | ');
}

function resolveBuiltinQuotaKeys(provider: any): { keys: string[]; title: string } {
  const id = String(provider?.id || '');
  const idLower = id.toLowerCase();
  const name = String(provider?.name || id);
  const cmd = String(provider?.acpCommand || '');
  const args = Array.isArray(provider?.acpArgs) ? provider.acpArgs.join(' ') : '';
  const haystack = `${id} ${name} ${cmd} ${args}`.toLowerCase();

  if (haystack.includes('antigravity') || /(^|[^a-z0-9])agy([^a-z0-9]|$)/.test(haystack)) {
    return { keys: ['agy', 'antigravity'], title: 'Antigravity CLI' };
  }
  if (haystack.includes('codex')) {
    return { keys: ['codex', 'openai-codex', 'chatgpt'], title: 'Codex CLI' };
  }
  if (haystack.includes('claude') || haystack.includes('acp-extension-claude')) {
    return { keys: ['claude', 'claude-code', 'anthropic'], title: 'Claude Code' };
  }
  if (haystack.includes('gemini')) {
    return { keys: ['gemini', 'gemini-cli'], title: 'Gemini CLI' };
  }
  if (haystack.includes('opencode')) {
    return { keys: ['opencode-go', 'opencode'], title: 'OpenCode' };
  }
  const stripped = idLower.replace(/-acp$/, '');
  const keys = stripped && stripped !== idLower ? [idLower, stripped] : [idLower];
  const cleanTitle = name.replace(/\s*\(ACP\)\s*$/i, '').trim() || id;
  return { keys, title: cleanTitle };
}

function matchQuotaAccounts(allAccounts: QuotaAccount[], keys: string[]): QuotaAccount[] {
  const keySet = new Set(keys.map((k) => k.toLowerCase()));
  return allAccounts.filter((a) => {
    const prov = String(a?.provider || '').toLowerCase();
    return Boolean(prov && keySet.has(prov));
  });
}

function formatSourceSummaryLine(entry: HubSourceEntry): string {
  const { source, snapshot, lastError, loading } = entry;
  if (lastError) {
    return `• ${source.title}：异常（${lastError.slice(0, 60)}）`;
  }
  if (!snapshot) {
    return `• ${source.title}：${loading ? '刷新中…' : '待刷新'}`;
  }
  if (!snapshot.ok) {
    return `• ${source.title}：${snapshot.error || '异常'}`;
  }

  // Alma built-in ACP style
  if (source.kind === 'builtin-acp' || snapshot.kind === 'builtin-acp') {
    const summary = snapshot.summary || formatBuiltinAcpSummary(snapshot.accounts || []);
    return `• ${source.title}：${summary}`;
  }

  // DevEco style
  if (snapshot.quota && typeof snapshot.quota === 'object') {
    const order: Array<[string, string]> = [
      ['hourly', snapshot.quota.hourly?.periodHours > 0 ? `${snapshot.quota.hourly.periodHours}h` : '小时'],
      ['weekly', '周'],
      ['monthly', '月'],
    ];
    for (const [k, label] of order) {
      const w = snapshot.quota[k];
      if (!w || !w.enabled) continue;
      const total = Number(w.total ?? 0);
      const used = Number(w.used ?? 0);
      const remPct = total > 0 ? Math.max(0, 100 - Math.min(100, (used / total) * 100)) : 0;
      return `• ${source.title}：${label} 已用 ${formatCompactNumber(used)}/${formatCompactNumber(total)}（剩余 ${remPct.toFixed(remPct > 99 ? 2 : 1)}%）`;
    }
    return `• ${source.title}：未登录或无启用窗口`;
  }

  // MiniMax Code style
  if (snapshot.tokenPlanSummary !== undefined || snapshot.tokenPlanQuota !== undefined || snapshot.checkin !== undefined) {
    const parts: string[] = [];
    if (snapshot.tokenPlanQuotaState === 'available' && snapshot.tokenPlanQuota?.fiveHour) {
      const fh = snapshot.tokenPlanQuota.fiveHour;
      parts.push(fh.unlimited ? '5h 无限' : `5h 剩余 ${fh.remainingPercent ?? '?'}%`);
    } else if (snapshot.tokenPlanSummary?.creditBalance !== undefined) {
      parts.push(`余额 ${formatCreditBalance(snapshot.tokenPlanSummary.creditBalance)}`);
    } else {
      parts.push(`状态 ${snapshot.status || 'ok'}`);
    }
    if (snapshot.checkin) {
      if (snapshot.checkin.claimedToday) {
        parts.push(
          snapshot.checkin.streak > 0
            ? `今日已签（连签 ${snapshot.checkin.streak} 天）`
            : '今日已签',
        );
      } else if (snapshot.checkin.canClaim) {
        parts.push('今日可签');
      }
    }
    return `• ${source.title}：${parts.join(' · ')}`;
  }

  return `• ${source.title}：${snapshot.summary || '正常'}`;
}

function formatHubTooltip(entries: HubSourceEntry[], updatedAt: string | null): string {
  const lines: string[] = ['ACP 额度总览'];
  if (entries.length === 0) {
    lines.push('• 暂未发现已接入的 ACP 额度插件');
  } else {
    for (const entry of entries) {
      lines.push(formatSourceSummaryLine(entry));
    }
  }
  if (updatedAt) {
    const d = new Date(updatedAt);
    if (!Number.isNaN(d.getTime())) {
      lines.push(`最后更新：${d.toLocaleString()}`);
    }
  }
  lines.push('点击打开 / 收起汇总面板');
  return lines.join('\n');
}

export async function activate(context: any): Promise<Disposable> {
  let disposed = false;
  let startupTimer: ReturnType<typeof setTimeout> | null = null;
  let refreshInterval: ReturnType<typeof setInterval> | null = null;
  let refreshAllInFlight: Promise<{ ok: boolean; updatedAt: string; sources: SourceDescriptor[]; results: Record<string, any> }> | null = null;
  let sources: SourceDescriptor[] = [];
  let updatedAt: string | null = null;
  const entries = new Map<string, HubSourceEntry>();
  const disposables: Disposable[] = [];

  const getConfig = () => {
    const showToolbarButton = Boolean(context.settings.get('showToolbarButton', true));
    const includeBuiltinAcp = Boolean(context.settings.get('includeBuiltinAcp', true));
    const rawInterval = context.settings.get('refreshIntervalMinutes', 10);
    const parsed = Number(rawInterval);
    const refreshIntervalMinutes =
      rawInterval === 0 || rawInterval === '0'
        ? 0
        : Number.isFinite(parsed)
          ? Math.min(1440, Math.max(0, parsed))
          : 10;
    return { showToolbarButton, includeBuiltinAcp, refreshIntervalMinutes };
  };

  async function almaGet(pathname: string, retries = 0): Promise<any> {
    const url = `${getAlmaBaseUrl()}${pathname}`;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (disposed) throw new Error('Plugin disposed');
      try {
        const resp = await fetch(url, { method: 'GET' });
        if (!resp.ok) {
          throw new Error(`GET ${pathname} failed (${resp.status})`);
        }
        return await resp.json();
      } catch (err) {
        if (attempt < retries && isRetryableConnectionError(err) && !disposed) {
          await sleep(Math.min(500 * (attempt + 1), 2000));
          continue;
        }
        throw err;
      }
    }
  }

  async function almaPost(pathname: string, body?: unknown, retries = 0): Promise<any> {
    const url = `${getAlmaBaseUrl()}${pathname}`;
    const init: RequestInit = { method: 'POST' };
    if (body !== undefined) {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(body);
    }
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (disposed) throw new Error('Plugin disposed');
      try {
        const resp = await fetch(url, init);
        if (!resp.ok) {
          throw new Error(`POST ${pathname} failed (${resp.status})`);
        }
        return await resp.json();
      } catch (err) {
        if (attempt < retries && isRetryableConnectionError(err) && !disposed) {
          await sleep(Math.min(500 * (attempt + 1), 2000));
          continue;
        }
        throw err;
      }
    }
  }

  async function fetchAlmaQuotasAccounts(refresh: boolean, retries = 0): Promise<QuotaAccount[]> {
    let data: any;
    if (refresh) {
      try {
        data = await almaPost('/api/quotas/refresh', undefined, retries);
      } catch {
        data = await almaGet('/api/quotas', retries);
      }
    } else {
      data = await almaGet('/api/quotas', retries);
    }
    return Array.isArray(data?.accounts) ? data.accounts : [];
  }

  async function fetchAgyUsageAccount(retries = 0): Promise<QuotaAccount | null> {
    const data = await almaGet('/api/acp/agy-usage', retries);
    const windows = Array.isArray(data?.windows) ? data.windows : [];
    if (windows.length === 0) return null;
    return {
      id: 'agy:live',
      provider: 'agy',
      name: 'Antigravity',
      windows: windows.map((w: any) => ({
        name:
          w.window === 'fiveHour'
            ? '5 hours'
            : w.window === 'weekly'
              ? 'Weekly'
              : String(w.window || ''),
        group: w.group ? String(w.group) : undefined,
        used: Math.max(0, Math.min(100, 100 - Number(w.remaining ?? 0))),
        resetsAt: w.resetsAt ? String(w.resetsAt) : undefined,
      })),
    };
  }

  function buildBuiltinSnapshot(source: SourceDescriptor, accounts: QuotaAccount[]) {
    const fetchedAt = new Date().toISOString();
    const ok = accounts.length > 0;
    return {
      ok,
      kind: 'builtin-acp' as const,
      providerId: source.providerId || '',
      fetchedAt,
      accounts,
      summary: formatBuiltinAcpSummary(accounts),
      ...(ok ? {} : { error: 'Alma 暂未返回匹配的额度账号' }),
    };
  }

  function getOrderedEntries(): HubSourceEntry[] {
    return sources
      .map((s) => entries.get(s.id))
      .filter((e): e is HubSourceEntry => Boolean(e));
  }

  function getPanelState() {
    const ordered = getOrderedEntries();
    return {
      updatedAt,
      anyLoading: ordered.some((e) => e.loading || e.checkinLoading),
      entries: ordered.map((e) => ({
        source: e.source,
        loading: e.loading,
        checkinLoading: e.checkinLoading,
        snapshot: e.snapshot,
        lastError: e.lastError,
      })),
    };
  }

  const toolbarButton = context.ui.createToolbarButton({
    id: 'hub',
    icon: HUB_SVG_ICON,
    tooltip: 'ACP 额度总览\n点击打开 / 收起汇总面板',
    priority: 25,
    onClick: () => {
      panel.toggle();
      panel.postMessage(getPanelState());
      if (isStaleOrEmpty()) {
        void refreshAll({ notify: false });
      }
    },
  });
  disposables.push(toolbarButton);

  const panel = context.ui.createPanel({
    id: 'panel',
    title: 'ACP 额度总览',
    icon: HUB_SVG_ICON,
    html: HUB_PANEL_HTML,
  });
  disposables.push(panel);

  function syncUi() {
    if (disposed) return;
    toolbarButton.tooltip = formatHubTooltip(getOrderedEntries(), updatedAt);
    panel.postMessage(getPanelState());
  }

  function isStaleOrEmpty(): boolean {
    if (sources.length === 0 || !updatedAt) return true;
    const t = new Date(updatedAt).getTime();
    if (Number.isNaN(t)) return true;
    return Date.now() - t > STALE_MS;
  }

  async function persistCache(): Promise<void> {
    const snapshots: Record<string, any> = {};
    for (const [sourceId, entry] of entries.entries()) {
      if (entry.snapshot) {
        snapshots[sourceId] = entry.snapshot;
      }
    }
    const payload: HubCacheShape = {
      updatedAt: updatedAt || new Date().toISOString(),
      sources,
      snapshots,
    };
    try {
      await context.storage.local.set(CACHE_STORAGE_KEY, payload);
    } catch (err) {
      context.logger.debug?.(`Failed to persist hub cache: ${errorMessage(err)}`);
    }
  }

  async function discoverSources(retries = 0): Promise<SourceDescriptor[]> {
    const includeBuiltin = getConfig().includeBuiltinAcp;
    const [cmdsRaw, pluginsRaw, providersRaw, quotasRaw] = await Promise.all([
      almaGet('/api/plugins/commands', retries),
      almaGet('/api/plugins', retries),
      includeBuiltin ? almaGet('/api/providers', retries).catch(() => []) : Promise.resolve([]),
      includeBuiltin ? almaGet('/api/quotas', retries).catch(() => ({ accounts: [] })) : Promise.resolve({ accounts: [] }),
    ]);

    const cmds: any[] = Array.isArray(cmdsRaw) ? cmdsRaw : [];
    const plugins: any[] = Array.isArray(pluginsRaw)
      ? pluginsRaw
      : Array.isArray(pluginsRaw?.plugins)
        ? pluginsRaw.plugins
        : [];
    const providers: any[] = Array.isArray(providersRaw)
      ? providersRaw
      : Array.isArray(providersRaw?.providers)
        ? providersRaw.providers
        : [];
    const quotaAccounts: QuotaAccount[] = Array.isArray(quotasRaw?.accounts) ? quotasRaw.accounts : [];

    const pluginById = new Map<string, any>();
    for (const p of plugins) {
      if (p && typeof p.id === 'string') {
        pluginById.set(p.id, p);
      }
    }

    const cmdSetByPlugin = new Map<string, Set<string>>();
    for (const c of cmds) {
      if (!c || typeof c.id !== 'string' || typeof c.pluginId !== 'string') continue;
      if (c.pluginId === context.id) continue;
      let set = cmdSetByPlugin.get(c.pluginId);
      if (!set) {
        set = new Set<string>();
        cmdSetByPlugin.set(c.pluginId, set);
      }
      set.add(c.id);
    }

    const discovered: SourceDescriptor[] = [];
    const discoveredPluginIds = new Set<string>();
    for (const [pluginId, cmdIds] of cmdSetByPlugin.entries()) {
      if (!cmdIds.has(`${pluginId}.refreshQuota`)) continue;
      const pluginMeta = pluginById.get(pluginId);
      if (pluginMeta && pluginMeta.enabled === false) continue;

      discoveredPluginIds.add(pluginId);
      discovered.push({
        id: pluginId,
        kind: 'plugin',
        pluginId,
        title:
          FRIENDLY_TITLES[pluginId] ||
          (typeof pluginMeta?.name === 'string' && pluginMeta.name.trim()
            ? pluginMeta.name.trim()
            : pluginId),
        hasCheckin: cmdIds.has(`${pluginId}.checkin`),
        hasSync: cmdIds.has(`${pluginId}.sync`),
        hasAuthStatus: cmdIds.has(`${pluginId}.authStatus`),
        hasTest: cmdIds.has(`${pluginId}.test`),
      });
    }

    if (includeBuiltin) {
      const excludedProviderIds = new Set<string>(['doubao-acp']);
      if (discoveredPluginIds.has('deveco-acp-provider')) excludedProviderIds.add('deveco-acp');
      if (discoveredPluginIds.has('mcode-acp-provider')) excludedProviderIds.add('mcode-acp');
      if (discoveredPluginIds.has('codebuddy-acp-provider')) excludedProviderIds.add('codebuddy-acp');
      if (discoveredPluginIds.has('trae-acp-provider')) excludedProviderIds.add('trae-acp');
      if (discoveredPluginIds.has('grok-acp-provider')) excludedProviderIds.add('grok-acp');

      for (const p of providers) {
        if (!p || typeof p.id !== 'string') continue;
        if (p.type !== 'acp' || p.enabled === false) continue;
        if (excludedProviderIds.has(p.id)) continue;

        const { keys, title } = resolveBuiltinQuotaKeys(p);
        const matched = matchQuotaAccounts(quotaAccounts, keys);
        const isKnownBuiltin = keys.some((k) => BUILTIN_QUOTA_SUPPORTED_KEYS.has(k));
        if (matched.length === 0 && !isKnownBuiltin) continue;

        discovered.push({
          id: `builtin:${p.id}`,
          kind: 'builtin-acp',
          providerId: p.id,
          quotaProviders: keys,
          title,
          hasCheckin: false,
          hasSync: false,
          hasAuthStatus: false,
          hasTest: false,
        });
      }
    }

    discovered.sort((a, b) => {
      const oa = SOURCE_ORDER[a.id] ?? (a.kind === 'plugin' ? 50 : 60);
      const ob = SOURCE_ORDER[b.id] ?? (b.kind === 'plugin' ? 50 : 60);
      if (oa !== ob) return oa - ob;
      return a.title.localeCompare(b.title);
    });

    sources = discovered;
    const activeIds = new Set(discovered.map((s) => s.id));
    for (const id of Array.from(entries.keys())) {
      if (!activeIds.has(id)) entries.delete(id);
    }
    for (const s of discovered) {
      const prev = entries.get(s.id);
      if (prev) {
        prev.source = s;
      } else {
        entries.set(s.id, {
          source: s,
          loading: false,
          checkinLoading: false,
          snapshot: null,
          lastError: null,
        });
      }
    }

    return discovered;
  }

  async function refreshOne(
    sourceId: string,
    options: { notify?: boolean } = {},
  ): Promise<any> {
    let entry = entries.get(sourceId);
    if (!entry) {
      await discoverSources(0);
      entry = entries.get(sourceId);
    }
    if (!entry) {
      throw new Error(`Quota source not found: ${sourceId}`);
    }

    entry.loading = true;
    entry.lastError = null;
    syncUi();

    try {
      let result: any;
      if (entry.source.kind === 'builtin-acp') {
        const keys = entry.source.quotaProviders || [];
        let matched: QuotaAccount[] = [];
        if (keys.includes('agy')) {
          try {
            const live = await fetchAgyUsageAccount(0);
            if (live) matched = [live];
          } catch (err) {
            context.logger.debug?.(`Direct agy-usage fallback failed: ${errorMessage(err)}`);
          }
        }
        if (matched.length === 0) {
          const allAccounts = await fetchAlmaQuotasAccounts(true, 0);
          matched = matchQuotaAccounts(allAccounts, keys);
          // Opportunistically update sibling built-in ACP entries from the same refresh response.
          for (const sibling of entries.values()) {
            if (sibling.source.kind !== 'builtin-acp' || sibling.source.id === entry.source.id) continue;
            const sibMatched = matchQuotaAccounts(allAccounts, sibling.source.quotaProviders || []);
            if (sibMatched.length > 0) {
              sibling.snapshot = buildBuiltinSnapshot(sibling.source, sibMatched);
              sibling.lastError = null;
            }
          }
        }
        result = buildBuiltinSnapshot(entry.source, matched);
      } else {
        const pluginId = entry.source.pluginId || entry.source.id;
        result = await context.commands.execute(`${pluginId}.refreshQuota`, { silent: true });
      }

      entry.snapshot = result ?? null;
      entry.lastError = null;
      updatedAt = new Date().toISOString();
      await persistCache();
      if (options.notify && !disposed) {
        context.ui.showNotification(
          `${entry.source.title}：${result?.summary || '已刷新'}`,
          { type: result?.ok === false ? 'warning' : 'success', duration: 4000 },
        );
      }
      return result;
    } catch (err) {
      const msg = errorMessage(err);
      entry.lastError = msg;
      if (options.notify && !disposed) {
        context.ui.showNotification(`${entry.source.title} 刷新失败：${msg}`, {
          type: 'warning',
          duration: 6000,
        });
      }
      throw err;
    } finally {
      entry.loading = false;
      syncUi();
    }
  }

  function refreshAll(options: { notify?: boolean; retries?: number } = {}) {
    if (refreshAllInFlight) return refreshAllInFlight;
    const { notify = false, retries = 0 } = options;

    const task = (async () => {
      const discovered = await discoverSources(retries);
      for (const s of discovered) {
        const entry = entries.get(s.id);
        if (entry) {
          entry.loading = true;
          entry.lastError = null;
        }
      }
      syncUi();

      const pluginSources = discovered.filter((s) => s.kind === 'plugin' && s.pluginId);
      const builtinSources = discovered.filter((s) => s.kind === 'builtin-acp');
      const results: Record<string, any> = {};

      const tasks: Array<Promise<void>> = pluginSources.map(async (s) => {
        const entry = entries.get(s.id)!;
        const pluginId = s.pluginId!;
        try {
          const res = await context.commands.execute(`${pluginId}.refreshQuota`, {
            silent: true,
          });
          entry.snapshot = res ?? null;
          entry.lastError = null;
          results[s.id] = res;
        } catch (err) {
          const msg = errorMessage(err);
          entry.lastError = msg;
          results[s.id] = { ok: false, error: msg };
        } finally {
          entry.loading = false;
        }
      });

      if (builtinSources.length > 0) {
        tasks.push(
          (async () => {
            let allAccounts: QuotaAccount[] | null = null;
            let quotaErr: string | null = null;
            try {
              allAccounts = await fetchAlmaQuotasAccounts(true, retries);
            } catch (err) {
              quotaErr = errorMessage(err);
            }

            await Promise.allSettled(
              builtinSources.map(async (s) => {
                const entry = entries.get(s.id)!;
                const keys = s.quotaProviders || [];
                try {
                  let matched = allAccounts ? matchQuotaAccounts(allAccounts, keys) : [];
                  if (matched.length === 0 && keys.includes('agy')) {
                    try {
                      const live = await fetchAgyUsageAccount(0);
                      if (live) matched = [live];
                    } catch (err) {
                      if (!quotaErr) quotaErr = errorMessage(err);
                    }
                  }

                  if (matched.length === 0 && quotaErr) {
                    entry.lastError = quotaErr;
                    results[s.id] = { ok: false, error: quotaErr };
                  } else {
                    const snap = buildBuiltinSnapshot(s, matched);
                    entry.snapshot = snap;
                    entry.lastError = null;
                    results[s.id] = snap;
                  }
                } catch (err) {
                  const msg = errorMessage(err);
                  entry.lastError = msg;
                  results[s.id] = { ok: false, error: msg };
                } finally {
                  entry.loading = false;
                }
              }),
            );
          })(),
        );
      }

      await Promise.allSettled(tasks);

      updatedAt = new Date().toISOString();
      await persistCache();
      syncUi();

      const okCount = discovered.filter((s) => results[s.id]?.ok !== false && !entries.get(s.id)?.lastError).length;
      if (notify && !disposed) {
        context.ui.showNotification(
          `ACP 额度已刷新（${okCount}/${discovered.length} 正常）`,
          { type: okCount === discovered.length ? 'success' : 'warning', duration: 4000 },
        );
      }

      return {
        ok: okCount === discovered.length,
        updatedAt,
        sources: discovered,
        results,
      };
    })().finally(() => {
      refreshAllInFlight = null;
    });

    refreshAllInFlight = task;
    return task;
  }

  async function runCheckin(
    sourceId: string,
    options: { notify?: boolean } = {},
  ): Promise<any> {
    let entry = entries.get(sourceId);
    if (!entry) {
      await discoverSources(0);
      entry = entries.get(sourceId);
    }
    if (!entry) {
      throw new Error(`Check-in source not found: ${sourceId}`);
    }
    if (entry.source.kind !== 'plugin' || !entry.source.pluginId || !entry.source.hasCheckin) {
      throw new Error(`Source ${sourceId} does not support check-in`);
    }

    const pluginId = entry.source.pluginId;
    entry.checkinLoading = true;
    entry.lastError = null;
    syncUi();

    try {
      const result = await context.commands.execute(`${pluginId}.checkin`, { silent: true });
      entry.snapshot = result ?? entry.snapshot;
      updatedAt = new Date().toISOString();
      await persistCache();
      if (options.notify && !disposed) {
        const ci = result?.checkin;
        const msg = !result?.ok
          ? `${entry.source.title} 签到失败：${result?.error || '未知错误'}`
          : ci?.status === 'claimed'
            ? `${entry.source.title} 签到成功！+${ci.points ?? '?'} Credits（连续 ${ci.streak ?? 0} 天）`
            : ci?.status === 'already-claimed'
              ? `${entry.source.title} 今日已签到（连续 ${ci.streak ?? 0} 天）`
              : `${entry.source.title}：${result?.summary || '暂不可签到'}`;
        const type = !result?.ok
          ? 'warning'
          : ci?.status === 'claimed'
            ? 'success'
            : ci?.status === 'already-claimed'
              ? 'info'
              : 'warning';
        context.ui.showNotification(msg, { type, duration: type === 'success' ? 6000 : 4500 });
      }
      return result;
    } catch (err) {
      const msg = errorMessage(err);
      entry.lastError = msg;
      if (options.notify && !disposed) {
        context.ui.showNotification(`${entry.source.title} 签到失败：${msg}`, {
          type: 'warning',
          duration: 6000,
        });
      }
      throw err;
    } finally {
      entry.checkinLoading = false;
      syncUi();
    }
  }

  async function runAction(sourceId: string, action: string): Promise<void> {
    if (!['sync', 'authStatus', 'test'].includes(action)) return;
    const entry = entries.get(sourceId);
    if (!entry || entry.source.kind !== 'plugin' || !entry.source.pluginId) return;
    const pluginId = entry.source.pluginId;
    try {
      await context.commands.execute(`${pluginId}.${action}`);
    } catch (err) {
      context.logger.warn(`Hub action ${pluginId}.${action} failed: ${errorMessage(err)}`);
      if (!disposed) {
        context.ui.showNotification(`${pluginId}.${action} 失败：${errorMessage(err)}`, {
          type: 'warning',
          duration: 6000,
        });
      }
    }
  }

  // Load cached state so hover tooltip & panel render immediately on restart.
  try {
    const cached = (await context.storage.local.get(CACHE_STORAGE_KEY, null)) as HubCacheShape | null;
    if (cached && Array.isArray(cached.sources)) {
      const includeBuiltin = getConfig().includeBuiltinAcp;
      const snaps = cached.snapshots && typeof cached.snapshots === 'object' ? cached.snapshots : {};
      const normalizedSources: SourceDescriptor[] = [];
      for (const raw of cached.sources as Array<any>) {
        if (!raw || typeof raw !== 'object') continue;
        const kind: SourceKind = raw.kind === 'builtin-acp' ? 'builtin-acp' : 'plugin';
        if (kind === 'builtin-acp' && !includeBuiltin) continue;
        const id = typeof raw.id === 'string' && raw.id ? raw.id : typeof raw.pluginId === 'string' ? raw.pluginId : '';
        if (!id) continue;
        const source: SourceDescriptor = {
          id,
          kind,
          pluginId: typeof raw.pluginId === 'string' ? raw.pluginId : kind === 'plugin' ? id : undefined,
          providerId: typeof raw.providerId === 'string' ? raw.providerId : undefined,
          quotaProviders: Array.isArray(raw.quotaProviders) ? raw.quotaProviders : undefined,
          title: typeof raw.title === 'string' && raw.title ? raw.title : id,
          hasCheckin: Boolean(raw.hasCheckin),
          hasSync: Boolean(raw.hasSync),
          hasAuthStatus: Boolean(raw.hasAuthStatus),
          hasTest: Boolean(raw.hasTest),
        };
        normalizedSources.push(source);
        entries.set(id, {
          source,
          loading: false,
          checkinLoading: false,
          snapshot: snaps[id] ?? (source.pluginId ? snaps[source.pluginId] : null) ?? null,
          lastError: null,
        });
      }
      sources = normalizedSources;
      updatedAt = typeof cached.updatedAt === 'string' ? cached.updatedAt : null;
    }
  } catch (err) {
    context.logger.debug?.(`Failed to load hub cache: ${errorMessage(err)}`);
  }

  if (!getConfig().showToolbarButton) {
    toolbarButton.hide();
  }
  syncUi();

  const panelSub = panel.onMessage((msg: any) => {
    if (disposed || !msg || typeof msg !== 'object') return;
    const targetId = typeof msg.sourceId === 'string' ? msg.sourceId : typeof msg.pluginId === 'string' ? msg.pluginId : '';
    if (msg.type === 'ready') {
      panel.postMessage(getPanelState());
    } else if (msg.type === 'refreshAll') {
      void refreshAll({ notify: false });
    } else if (msg.type === 'refreshOne' && targetId) {
      void refreshOne(targetId, { notify: false }).catch((err) => {
        context.logger.warn(`refreshOne failed: ${errorMessage(err)}`);
      });
    } else if (msg.type === 'checkin' && targetId) {
      void runCheckin(targetId, { notify: true }).catch((err) => {
        context.logger.warn(`checkin failed: ${errorMessage(err)}`);
      });
    } else if (
      msg.type === 'action' &&
      targetId &&
      typeof msg.action === 'string'
    ) {
      void runAction(targetId, msg.action);
    }
  });
  disposables.push(panelSub);

  const scheduleRefreshTimer = () => {
    if (refreshInterval) {
      clearInterval(refreshInterval);
      refreshInterval = null;
    }
    const minutes = getConfig().refreshIntervalMinutes;
    if (minutes > 0 && !disposed) {
      refreshInterval = setInterval(() => {
        if (!disposed) {
          void refreshAll({ notify: false }).catch((err) => {
            context.logger.debug?.(`Periodic hub refresh failed: ${errorMessage(err)}`);
          });
        }
      }, minutes * 60_000);
      if (typeof (refreshInterval as { unref?: () => void }).unref === 'function') {
        (refreshInterval as { unref: () => void }).unref();
      }
    }
  };

  disposables.push(
    context.commands.register('open', {
      title: 'Open ACP Quota Hub',
      description: 'Open unified ACP quota & check-in panel and refresh all sources',
      handler: async () => {
        panel.show();
        panel.postMessage(getPanelState());
        return await refreshAll({ notify: false });
      },
    }),
  );

  disposables.push(
    context.commands.register('refreshAll', {
      title: 'Refresh All ACP Quotas',
      description: 'Discover and refresh quotas across all enabled ACP plugins',
      handler: async (opts?: { silent?: boolean }) => {
        return await refreshAll({ notify: opts?.silent !== true });
      },
    }),
  );

  disposables.push(
    context.commands.register('checkinAll', {
      title: 'Run All ACP Daily Check-ins',
      description: 'Run daily check-in for every discovered ACP plugin that supports it',
      handler: async () => {
        const discovered = await discoverSources(0);
        const checkinSources = discovered.filter((s) => s.kind === 'plugin' && s.pluginId && s.hasCheckin);
        const results: Record<string, any> = {};
        let allOk = true;
        for (const s of checkinSources) {
          const pluginId = s.pluginId!;
          try {
            const res = await runCheckin(s.id, { notify: true });
            results[pluginId] = res;
            if (res?.ok === false) allOk = false;
          } catch (err) {
            results[pluginId] = { ok: false, error: errorMessage(err) };
            allOk = false;
          }
        }
        return {
          ok: allOk,
          count: checkinSources.length,
          results,
        };
      },
    }),
  );

  const settingsSub = context.settings.onDidChange((change: { key: string }) => {
    if (disposed) return;
    if (change.key === 'showToolbarButton') {
      if (getConfig().showToolbarButton) toolbarButton.show();
      else toolbarButton.hide();
    } else if (change.key === 'refreshIntervalMinutes') {
      scheduleRefreshTimer();
    } else if (change.key === 'includeBuiltinAcp') {
      void refreshAll({ notify: false }).catch((err) => {
        context.logger.debug?.(`Settings refresh failed: ${errorMessage(err)}`);
      });
    }
  });
  disposables.push(settingsSub);

  scheduleRefreshTimer();

  startupTimer = setTimeout(() => {
    startupTimer = null;
    if (disposed) return;
    void refreshAll({ notify: false, retries: 10 }).catch((err) => {
      context.logger.debug?.(`Startup hub refresh failed: ${errorMessage(err)}`);
    });
  }, 1500);

  return {
    dispose() {
      disposed = true;
      if (startupTimer) {
        clearTimeout(startupTimer);
        startupTimer = null;
      }
      if (refreshInterval) {
        clearInterval(refreshInterval);
        refreshInterval = null;
      }
      for (const d of disposables) {
        try {
          d.dispose();
        } catch (err) {
          context.logger.warn(`Error disposing resource: ${errorMessage(err)}`);
        }
      }
    },
  };
}
