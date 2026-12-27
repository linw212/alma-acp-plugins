// Capture raw stdout writer and redirect console output to stderr BEFORE loading @minimax-ai/code.
const writeStdout = process.stdout.write.bind(process.stdout);
const writeStderr = (...args) => {
  try {
    const line = args
      .map((item) => (typeof item === 'string' ? item : JSON.stringify(item)))
      .join(' ');
    process.stderr.write(`${line}\n`);
  } catch {
    // Ignore formatting errors from library logs.
  }
};
console.log = writeStderr;
console.info = writeStderr;
console.debug = writeStderr;
console.warn = writeStderr;

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

const OUTPUT_PREFIX = '__MCODE_QUOTA_JSON__:';
const RELEASE_RE = /^[0-9A-Za-z][0-9A-Za-z._-]*$/;

function emit(payload) {
  writeStdout(`${OUTPUT_PREFIX}${JSON.stringify(payload)}\n`);
}

function expandHome(input) {
  const trimmed = String(input || '').trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function isExistingFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExistingDir(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function readPackageVersion(pkgDir) {
  const pkgPath = path.join(pkgDir, 'package.json');
  if (!isExistingFile(pkgPath)) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return typeof pkg?.version === 'string' && pkg.version.trim() ? pkg.version.trim() : null;
  } catch {
    return null;
  }
}

function parseArgs(argv) {
  let binaryOverride = '';
  let profile = '';
  let doCheckin = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--binary' && i + 1 < argv.length) {
      binaryOverride = argv[++i];
    } else if (arg.startsWith('--binary=')) {
      binaryOverride = arg.slice('--binary='.length);
    } else if (arg === '--profile' && i + 1 < argv.length) {
      profile = argv[++i];
    } else if (arg.startsWith('--profile=')) {
      profile = arg.slice('--profile='.length);
    } else if (arg === '--checkin') {
      doCheckin = true;
    }
  }
  return { binaryOverride: binaryOverride.trim(), profile: profile.trim(), doCheckin };
}

function resolvePackageDir(binaryOverride) {
  if (binaryOverride) {
    const expanded = expandHome(binaryOverride);
    if (isExistingFile(expanded) && path.basename(expanded).toLowerCase() === 'cli.js') {
      const pkgDir = path.dirname(expanded);
      return { pkgDir, release: readPackageVersion(pkgDir) };
    }
    if (isExistingDir(expanded)) {
      const directCli = path.join(expanded, 'cli.js');
      if (isExistingFile(directCli)) {
        return { pkgDir: expanded, release: readPackageVersion(expanded) };
      }
      const nestedPkg = path.join(expanded, 'node_modules', '@minimax-ai', 'code');
      if (isExistingFile(path.join(nestedPkg, 'cli.js'))) {
        return { pkgDir: nestedPkg, release: readPackageVersion(nestedPkg) };
      }
    }
  }

  const mcodeRoot = path.join(os.homedir(), '.minimax-code');
  const currentFile = path.join(mcodeRoot, 'current');
  const installFile = path.join(mcodeRoot, 'install.json');

  let releasesDirName = 'releases';
  let prefix = mcodeRoot;
  if (isExistingFile(installFile)) {
    try {
      const install = JSON.parse(fs.readFileSync(installFile, 'utf8'));
      if (typeof install?.releasesDirectory === 'string' && install.releasesDirectory.trim()) {
        releasesDirName = install.releasesDirectory.trim();
      }
      if (typeof install?.prefix === 'string' && install.prefix.trim()) {
        prefix = install.prefix.trim();
      }
    } catch {
      // Ignore malformed install.json and use defaults.
    }
  }

  if (isExistingFile(currentFile)) {
    try {
      const release = fs.readFileSync(currentFile, 'utf8').trim();
      if (RELEASE_RE.test(release)) {
        const pkgDir = path.join(prefix, releasesDirName, release, 'node_modules', '@minimax-ai', 'code');
        if (isExistingFile(path.join(pkgDir, 'cli.js'))) {
          return { pkgDir, release: readPackageVersion(pkgDir) || release };
        }
      }
    } catch {
      // Continue to global fallbacks.
    }
  }

  const nodeModulesDirs = new Set();
  const addNm = (dir) => {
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
    if (isExistingFile(path.join(pkgDir, 'cli.js'))) {
      return { pkgDir, release: readPackageVersion(pkgDir) };
    }
  }

  return { pkgDir: null, release: null };
}

function resolveDataDir(profile) {
  if (profile && profile !== 'default') {
    return path.join(os.homedir(), `.minimax-${profile}`);
  }
  return path.join(os.homedir(), '.minimax');
}

function countLocalSessions(dataDir) {
  try {
    const sessionsDir = path.join(dataDir, 'sessions');
    return fs.readdirSync(sessionsDir).length;
  } catch {
    return 0;
  }
}

async function runBootstrap(pkgDir, dataDir) {
  const cliPath = path.join(pkgDir, 'cli.js');
  const cliTxt = fs.readFileSync(cliPath, 'utf8');
  const callMatch = cliTxt.match(
    /([A-Za-z_$][\w$]*)\(\{\.\.\.[A-Za-z_$][\w$]*\?\{dataDir:[A-Za-z_$][\w$]*\}:\{\}/,
  );
  if (!callMatch) {
    throw new Error('Could not locate dataDir bootstrap call in @minimax-ai/code/cli.js');
  }

  const alias = callMatch[1];
  const impRe = /import\{([^}]*)\}from"(\.\/chunks\/[^"]+)"/g;
  let exportName = null;
  let chunkRel = null;
  let match;
  while ((match = impRe.exec(cliTxt)) !== null) {
    const specifiers = match[1].split(',').map((s) => s.trim());
    for (const spec of specifiers) {
      const asMatch = spec.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
      if (asMatch && asMatch[2] === alias) {
        exportName = asMatch[1];
        chunkRel = match[2];
        break;
      }
      if (spec === alias) {
        exportName = spec;
        chunkRel = match[2];
        break;
      }
    }
    if (exportName && chunkRel) break;
  }

  if (!exportName || !chunkRel) {
    throw new Error(`Could not resolve bootstrap import for alias "${alias}" in cli.js`);
  }

  const bootstrapMod = await import(pathToFileURL(path.resolve(pkgDir, chunkRel)).href);
  const initFn = bootstrapMod[exportName];
  if (typeof initFn !== 'function') {
    throw new Error(`Bootstrap export "${exportName}" in ${chunkRel} is not a function`);
  }
  initFn({ dataDir });
}

function sanitizeSummary(summary) {
  if (!summary || typeof summary !== 'object') return null;
  const out = {};
  if (summary.tier) out.tier = String(summary.tier);
  if (typeof summary.expiresAtMs === 'number' && Number.isFinite(summary.expiresAtMs)) {
    out.expiresAtMs = summary.expiresAtMs;
  }
  if (summary.creditBalance !== undefined && summary.creditBalance !== null) {
    out.creditBalance = String(summary.creditBalance);
  }
  return Object.keys(out).length > 0 ? out : null;
}

function sanitizeQuota(quota) {
  if (!quota || typeof quota !== 'object') return null;
  const sanitizeWindow = (win) => {
    if (!win || typeof win !== 'object') return undefined;
    return {
      ...(typeof win.remainingPercent === 'number' ? { remainingPercent: win.remainingPercent } : {}),
      ...(typeof win.resetAtMs === 'number' ? { resetAtMs: win.resetAtMs } : {}),
      unlimited: Boolean(win.unlimited),
    };
  };
  const sanitizeVideo = (vid) => {
    if (!vid || typeof vid !== 'object') return undefined;
    return {
      ...(typeof vid.remainingCount === 'number' ? { remainingCount: vid.remainingCount } : {}),
      ...(typeof vid.totalCount === 'number' ? { totalCount: vid.totalCount } : {}),
      ...(typeof vid.resetAtMs === 'number' ? { resetAtMs: vid.resetAtMs } : {}),
      unlimited: Boolean(vid.unlimited),
    };
  };
  const out = {};
  const fiveHour = sanitizeWindow(quota.fiveHour);
  const weekly = sanitizeWindow(quota.weekly);
  const video = sanitizeVideo(quota.video);
  if (fiveHour) out.fiveHour = fiveHour;
  if (weekly) out.weekly = weekly;
  if (video) out.video = video;
  return Object.keys(out).length > 0 ? out : null;
}

function computeStreak(days) {
  const sorted = [...days].sort((a, b) => a.day_no - b.day_no);
  const todayIdx = sorted.findIndex((d) => d.is_today);
  if (todayIdx < 0) return 0;
  const todayStatus = sorted[todayIdx]?.status;
  // Day status enum: 1 = Upcoming, 2 = Claimable, 3 = Claimed, 4 = Disabled
  let cursor = todayStatus === 3 ? todayIdx : todayStatus === 2 ? todayIdx - 1 : -1;
  if (cursor < 0) return 0;
  let streak = 0;
  while (cursor >= 0 && sorted[cursor]?.status === 3) {
    streak += 1;
    cursor -= 1;
  }
  return streak;
}

function normalizeCheckin(panel, claimResult) {
  const rawDays = Array.isArray(panel?.days) ? panel.days : [];
  const sorted = [...rawDays].sort((a, b) => Number(a?.day_no ?? 0) - Number(b?.day_no ?? 0));
  const days = sorted.map((d) => {
    const bonusPoints =
      typeof d?.bonus_points === 'number' && Number.isFinite(d.bonus_points) && d.bonus_points > 0
        ? d.bonus_points
        : 0;
    return {
      dayNo: Number(d?.day_no ?? 0),
      points: typeof d?.points === 'number' && Number.isFinite(d.points) ? d.points : 0,
      ...(bonusPoints > 0 ? { bonusPoints } : {}),
      isToday: Boolean(d?.is_today),
      status: Number(d?.status ?? 0),
    };
  });

  const todayDay = sorted.find((d) => Boolean(d?.is_today)) ?? null;
  const claimedToday = Boolean(todayDay && Number(todayDay.status) === 3);
  const canClaim = sorted.some((d) => Number(d?.status) === 2);
  const streak = computeStreak(sorted);
  const hasClaimResult = claimResult && typeof claimResult === 'object' && typeof claimResult.status === 'string';

  return {
    status: hasClaimResult
      ? claimResult.status
      : claimedToday
        ? 'already-claimed'
        : canClaim
          ? 'claimable'
          : 'unavailable',
    claimedJustNow: hasClaimResult && claimResult.status === 'claimed',
    claimedToday: claimedToday || (hasClaimResult && (claimResult.status === 'claimed' || claimResult.status === 'already-claimed')),
    canClaim: hasClaimResult && (claimResult.status === 'claimed' || claimResult.status === 'already-claimed') ? false : canClaim,
    streak,
    scene: typeof panel?.scene === 'number' ? panel.scene : 0,
    dayNo: hasClaimResult && typeof claimResult.dayNo === 'number'
      ? claimResult.dayNo
      : todayDay
        ? Number(todayDay.day_no)
        : null,
    points: hasClaimResult && typeof claimResult.points === 'number'
      ? claimResult.points
      : null,
    expireAtMs: hasClaimResult && typeof claimResult.expireAtMs === 'number'
      ? claimResult.expireAtMs
      : null,
    days,
  };
}

async function main() {
  const { binaryOverride, profile, doCheckin } = parseArgs(process.argv.slice(2));
  const dataDir = resolveDataDir(profile);
  const sessionCount = countLocalSessions(dataDir);
  const { pkgDir, release } = resolvePackageDir(binaryOverride);

  if (!pkgDir) {
    emit({
      ok: false,
      release: null,
      dataDir,
      error: 'Could not locate @minimax-ai/code package directory (install mcode or configure binaryPath).',
      sessionCount,
    });
    process.exit(0);
  }

  let runtime = null;
  let shutdownTuiRuntime = null;
  try {
    await runBootstrap(pkgDir, dataDir);

    const chunksDir = path.join(pkgDir, 'chunks');
    const lifecycleFile = fs.readdirSync(chunksDir).find((f) => /^lifecycle-.*\.js$/.test(f));
    if (!lifecycleFile) {
      throw new Error(`Could not locate lifecycle-*.js in ${chunksDir}`);
    }

    const lifecycleMod = await import(pathToFileURL(path.join(chunksDir, lifecycleFile)).href);
    const createTuiRuntime = lifecycleMod.createTuiRuntime;
    shutdownTuiRuntime = lifecycleMod.shutdownTuiRuntime;
    if (typeof createTuiRuntime !== 'function') {
      throw new Error(`lifecycle module ${lifecycleFile} does not export createTuiRuntime`);
    }

    runtime = await createTuiRuntime({
      dataDir,
      workspaceDir: process.cwd(),
      version: release || 'unknown',
      surface: 'inspection',
    });

    let checkinInfo = null;
    let status = null;
    if (doCheckin) {
      if (typeof runtime.adapter?.runDailyCheckin !== 'function') {
        throw new Error('Daily check-in is not available in this @minimax-ai/code version.');
      }
      const claimRes = await runtime.adapter.runDailyCheckin();
      checkinInfo = normalizeCheckin(claimRes?.panel, claimRes);
      status = await runtime.adapter.getAccountStatus(undefined, {
        includeMembership: true,
        forceRefresh: true,
      });
    } else {
      status = await runtime.adapter.getAccountStatus(undefined, {
        includeMembership: true,
        forceRefresh: true,
      });
      if (status?.managedTokenPresent) {
        const panel = await runtime.adapter?.dailyCheckin?.gateway?.getSigninPanel?.().catch(() => null);
        if (panel) {
          checkinInfo = normalizeCheckin(panel, null);
        }
      }
    }

    emit({
      ok: true,
      release,
      dataDir,
      status: status?.status ?? 'unknown',
      authMode: status?.authMode ?? null,
      modelSource: status?.modelSource ?? null,
      managedTokenPresent: Boolean(status?.managedTokenPresent),
      defaultModel: status?.defaultModel ?? null,
      warnings: Array.isArray(status?.warnings) ? status.warnings.map(String) : [],
      tokenPlanQuotaState: status?.tokenPlanQuotaState ?? null,
      tokenPlanQuota: sanitizeQuota(status?.tokenPlanQuota),
      tokenPlanSummary: sanitizeSummary(status?.tokenPlanSummary),
      checkin: checkinInfo,
      sessionCount,
    });
  } catch (err) {
    emit({
      ok: false,
      release,
      dataDir,
      error: err instanceof Error ? err.message : String(err),
      sessionCount,
    });
  } finally {
    if (runtime && typeof shutdownTuiRuntime === 'function') {
      try {
        await shutdownTuiRuntime(runtime);
      } catch {
        // Ignore shutdown errors.
      }
    }
  }

  process.exit(0);
}

main().catch((err) => {
  emit({
    ok: false,
    release: null,
    error: err instanceof Error ? err.message : String(err),
    sessionCount: 0,
  });
  process.exit(0);
});
