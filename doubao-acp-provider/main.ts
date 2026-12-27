import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PERMISSION_MODES = ['auto', 'default', 'plan', 'bypass_permissions'] as const;
type PermissionMode = (typeof PERMISSION_MODES)[number];

const PERMISSION_MODE_ITEMS: Array<{ label: string; description: string; value: PermissionMode }> = [
  {
    label: 'auto',
    description: 'Ask when risky (recommended)',
    value: 'auto',
  },
  {
    label: 'default',
    description: 'Always ask before side-effecting tool calls',
    value: 'default',
  },
  {
    label: 'plan',
    description: 'Output a plan and wait for confirmation before executing',
    value: 'plan',
  },
  {
    label: 'bypass_permissions',
    description: 'Allow all operations without prompting',
    value: 'bypass_permissions',
  },
];

interface ResolvedBinary {
  command: string;
  source: 'setting' | 'native-auto' | 'path-fallback';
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
  modelFetchError?: string;
}

interface AuthResult {
  authenticated: boolean;
  command: string;
  output: string;
}

interface Disposable {
  dispose(): void;
}

function expandHome(input: string): string {
  const trimmed = input.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function resolveDoubaoBinary(overridePath?: string): ResolvedBinary {
  const cleaned = (overridePath || '').trim();
  if (cleaned) {
    return {
      command: expandHome(cleaned),
      source: 'setting',
    };
  }

  // Match @bytedance/doubao-cli/scripts/runtime.cjs to launch the native binary directly.
  // This bypasses run.cjs's interactive update prompt, which does not skip `acp` and hangs stdio.
  let nativeCandidate = '';
  if (process.platform === 'win32') {
    if (process.env.LOCALAPPDATA) {
      nativeCandidate = path.join(
        process.env.LOCALAPPDATA,
        'doubao_cli',
        'app',
        'current',
        'doubao.exe',
      );
    }
  } else if (process.platform === 'darwin') {
    nativeCandidate = path.join(
      os.homedir(),
      'Library',
      'Application Support',
      'doubao_cli',
      'app',
      'current',
      'doubao',
    );
  } else {
    const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
    nativeCandidate = path.join(dataHome, 'doubao_cli', 'app', 'current', 'doubao');
  }

  if (nativeCandidate && fs.existsSync(nativeCandidate)) {
    return {
      command: nativeCandidate,
      source: 'native-auto',
    };
  }

  return {
    command: 'doubao',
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

function normalizePermissionMode(raw: string): PermissionMode {
  const candidate = raw.trim() as PermissionMode;
  return PERMISSION_MODES.includes(candidate) ? candidate : 'auto';
}

function buildAcpArgs(permissionMode: string, skillDirsRaw: string): string[] {
  const mode = normalizePermissionMode(permissionMode);
  const args = ['acp', 'serve', '--permission-mode', mode];

  const dirs = skillDirsRaw
    .split(/[\r\n,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map(expandHome);

  for (const dir of dirs) {
    args.push('--skill-dir', dir);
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

async function checkDoubaoAuth(command: string): Promise<AuthResult> {
  try {
    const { stdout, stderr } = await execFileAsync(command, ['auth', 'status'], {
      timeout: 10000,
      windowsHide: true,
    });
    const output = String(stdout || stderr || '').trim();
    return {
      authenticated: true,
      command,
      output,
    };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const output = String(e?.stderr || e?.stdout || e?.message || err).trim();
    return {
      authenticated: false,
      command,
      output,
    };
  }
}

export async function activate(context: any): Promise<Disposable> {
  let disposed = false;
  let startupTimer: ReturnType<typeof setTimeout> | null = null;
  let syncInFlight: Promise<unknown> | null = null;
  let suppressSettingsSync = false;

  const disposables: Disposable[] = [];

  const getConfig = () => {
    const providerIdRaw = String(context.settings.get('providerId', 'doubao-acp') ?? 'doubao-acp');
    const providerId = providerIdRaw.trim() || 'doubao-acp';
    const providerNameRaw = String(
      context.settings.get('providerName', 'Doubao CLI (ACP)') ?? 'Doubao CLI (ACP)',
    );
    const providerName = providerNameRaw.trim() || 'Doubao CLI (ACP)';
    const binaryPath = String(context.settings.get('binaryPath', '') ?? '');
    const permissionMode = String(context.settings.get('permissionMode', 'auto') ?? 'auto');
    const skillDirs = String(context.settings.get('skillDirs', '') ?? '');
    const autoSyncOnStartup = Boolean(context.settings.get('autoSyncOnStartup', true));
    const autoEnableNewModels = Boolean(context.settings.get('autoEnableNewModels', true));

    return {
      providerId,
      providerName,
      binaryPath,
      permissionMode,
      skillDirs,
      autoSyncOnStartup,
      autoEnableNewModels,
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
          throw new Error(`Alma API ${init?.method || 'GET'} ${pathname} failed (${resp.status}): ${detail}`);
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
    const binary = resolveDoubaoBinary(cfg.binaryPath);
    const runtimeCommand = resolveNodeRuntime();
    const bridgeScript = path.join(context.extensionPath, 'acp-bridge.mjs');
    const doubaoArgs = buildAcpArgs(cfg.permissionMode, cfg.skillDirs);
    const bridgeArgs = [bridgeScript, '--', binary.command, ...doubaoArgs];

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

    const existingEnabledCount = Array.isArray(existing?.models) ? existing.models.length : 0;
    let discoveredCount = Array.isArray(existing?.availableModels)
      ? existing.availableModels.length
      : 0;
    let enabledCount = existingEnabledCount;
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

        if (discoveredIds.length > 0 && cfg.autoEnableNewModels && existingEnabledCount === 0) {
          await almaApiRequest(`/api/providers/${encodeURIComponent(cfg.providerId)}/models`, {
            method: 'PUT',
            body: JSON.stringify({ models: discoveredIds }),
          });
          enabledCount = discoveredIds.length;
          context.logger.info(
            `Enabled ${enabledCount} discovered models for '${cfg.providerId}'`,
          );
        }
      } catch (err) {
        modelFetchError = errorMessage(err);
        context.logger.warn(
          `Model discovery failed for '${cfg.providerId}': ${modelFetchError}`,
        );
        context.ui.showNotification(
          `Doubao ACP provider ${action}, but model discovery failed (${modelFetchError}). Please run "doubao login" in a terminal and sync again.`,
          { type: 'warning', duration: 6000 },
        );
      }
    }

    if (notify && !modelFetchError) {
      const mode = normalizePermissionMode(cfg.permissionMode);
      const summary = refreshModels
        ? `Doubao ACP ${action}: ${discoveredCount} models discovered (${enabledCount} enabled, mode: ${mode}).`
        : `Doubao ACP ${action} (mode: ${mode}).`;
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
      args: doubaoArgs,
      discoveredCount,
      enabledCount,
      ...(modelFetchError ? { modelFetchError } : {}),
    };
  }

  function syncProvider(options: SyncOptions = {}): Promise<SyncResult> {
    const previous = syncInFlight || Promise.resolve();
    const run = previous
      .catch(() => undefined)
      .then(() => {
        if (disposed) {
          throw new Error('Plugin disposed');
        }
        return doSyncProvider(options);
      });
    syncInFlight = run.finally(() => {
      if (syncInFlight === run) {
        syncInFlight = null;
      }
    });
    return run;
  }

  disposables.push(
    context.commands.register('sync', {
      title: 'Sync Doubao ACP Provider & Models',
      description: 'Create/update Doubao ACP provider and discover models + reasoning effort levels',
      handler: async () => {
        return await syncProvider({ notify: true, refreshModels: true });
      },
    }),
  );

  disposables.push(
    context.commands.register('authStatus', {
      title: 'Check Doubao Login Status',
      description: 'Run doubao auth status and show account verification state',
      handler: async () => {
        const cfg = getConfig();
        const binary = resolveDoubaoBinary(cfg.binaryPath);
        const result = await checkDoubaoAuth(binary.command);
        if (result.authenticated) {
          context.ui.showNotification(
            result.output || 'Doubao CLI is logged in and verified.',
            { type: 'success' },
          );
        } else {
          context.ui.showNotification(
            `Doubao CLI is not authenticated. Run "doubao login" in a terminal. Details: ${result.output}`,
            { type: 'warning', duration: 6000 },
          );
        }
        return result;
      },
    }),
  );

  disposables.push(
    context.commands.register('test', {
      title: 'Test Doubao ACP Connection',
      description: 'Verify Alma can initialize a Doubao ACP session',
      handler: async () => {
        const cfg = getConfig();
        const providers = (await almaApiRequest('/api/providers', { method: 'GET' })) || [];
        const existing = Array.isArray(providers)
          ? providers.find((p: any) => p && p.id === cfg.providerId)
          : undefined;

        if (!existing) {
          await syncProvider({ notify: false, refreshModels: false });
        }

        const result = await almaApiRequest(
          `/api/providers/${encodeURIComponent(cfg.providerId)}/test`,
          { method: 'POST' },
        );

        if (result?.success) {
          context.ui.showNotification(
            `Doubao ACP connection OK${result.latency ? ` (${result.latency}ms)` : ''}.`,
            { type: 'success' },
          );
        } else {
          context.ui.showNotification(
            `Doubao ACP connection failed: ${result?.error || JSON.stringify(result)}`,
            { type: 'error', duration: 6000 },
          );
        }
        return result;
      },
    }),
  );

  disposables.push(
    context.commands.register('configure', {
      title: 'Configure Doubao ACP Permission Mode',
      description: 'Choose ACP tool permission mode and update provider',
      handler: async () => {
        const currentMode = normalizePermissionMode(getConfig().permissionMode);
        const picked = await context.ui.showQuickPick(
          PERMISSION_MODE_ITEMS.map((item) => ({
            ...item,
            detail: item.value === currentMode ? 'Currently active' : undefined,
          })),
          {
            title: 'Doubao ACP Permission Mode',
            placeholder: `Select permission mode (current: ${currentMode})`,
          },
        );
        if (!picked) {
          return { cancelled: true };
        }

        suppressSettingsSync = true;
        try {
          await context.settings.update('permissionMode', picked);
        } finally {
          suppressSettingsSync = false;
        }

        const syncRes = await syncProvider({ notify: true, refreshModels: false });
        return { permissionMode: picked, sync: syncRes };
      },
    }),
  );

  disposables.push(
    context.commands.register('remove', {
      title: 'Remove Doubao ACP Provider',
      description: 'Delete the managed Doubao ACP provider from Alma',
      handler: async (opts?: { force?: boolean }) => {
        const cfg = getConfig();
        if (opts?.force !== true) {
          const confirmed = await context.ui.showConfirmDialog(
            `Remove provider "${cfg.providerName}" (${cfg.providerId}) from Alma?`,
            {
              title: 'Remove Doubao ACP Provider',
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
        context.ui.showNotification(
          `Removed Doubao ACP provider "${cfg.providerId}".`,
          { type: 'info' },
        );
        return { ok: true, removed: true, providerId: cfg.providerId };
      },
    }),
  );

  const settingsSub = context.settings.onDidChange((change: { key: string }) => {
    if (disposed || suppressSettingsSync) return;
    if (
      change.key === 'providerId' ||
      change.key === 'providerName' ||
      change.key === 'binaryPath' ||
      change.key === 'permissionMode' ||
      change.key === 'skillDirs'
    ) {
      void syncProvider({ notify: false, refreshModels: false }).catch((err) => {
        context.logger.warn(`Auto-sync after setting "${change.key}" changed failed: ${errorMessage(err)}`);
      });
    }
  });
  disposables.push(settingsSub);

  if (getConfig().autoSyncOnStartup) {
    startupTimer = setTimeout(() => {
      startupTimer = null;
      if (disposed) return;
      void syncProvider({ notify: false, refreshModels: true, retries: 10 }).catch((err) => {
        context.logger.warn(`Startup sync failed: ${errorMessage(err)}`);
      });
    }, 150);
  }

  return {
    dispose() {
      disposed = true;
      if (startupTimer) {
        clearTimeout(startupTimer);
        startupTimer = null;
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
