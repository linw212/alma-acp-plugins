import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';

const ENV_OVERRIDES = ['TRAE_CLI_BIN', 'TRAECLI_BIN'];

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

function binaryNames() {
  if (process.platform === 'win32') {
    return ['traex.exe', 'traecli.exe', 'traecli.cmd', 'traecli.bat', 'traecli'];
  }
  return ['traex', 'traecli'];
}

function wellKnownDirs() {
  const home = os.homedir();
  const dirs = [];
  if (process.platform === 'win32') {
    if (process.env.LOCALAPPDATA) {
      dirs.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'TraeCLI', 'bin'));
    }
    dirs.push(path.join(home, '.trae', 'bin'));
    dirs.push(path.join(home, '.local', 'bin'));
  } else {
    dirs.push(path.join(home, '.local', 'bin'));
    dirs.push(path.join(home, '.trae', 'bin'));
    dirs.push('/usr/local/bin');
    dirs.push('/opt/homebrew/bin');
  }
  return dirs;
}

function candidateBinaries(override) {
  const candidates = [];
  const push = (p) => {
    const v = String(p || '').trim();
    if (v && !candidates.includes(v)) candidates.push(v);
  };

  if (override) push(expandHome(override));
  for (const key of ENV_OVERRIDES) {
    if (process.env[key]) push(expandHome(process.env[key]));
  }

  const names = binaryNames();
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const trimmed = dir.trim().replace(/^"|"$/g, '');
    if (!trimmed) continue;
    for (const name of names) push(path.join(trimmed, name));
  }
  for (const dir of wellKnownDirs()) {
    for (const name of names) push(path.join(dir, name));
  }
  return candidates;
}

function resolveBinary(override) {
  for (const candidate of candidateBinaries(override)) {
    if (isExistingFile(candidate)) return candidate;
  }
  return undefined;
}

function parseArgs(argv) {
  const sepIndex = argv.indexOf('--');
  const head = sepIndex >= 0 ? argv.slice(0, sepIndex) : [];
  const forwardedArgs = sepIndex >= 0 ? argv.slice(sepIndex + 1) : argv;

  let binaryOverride = '';
  for (let i = 0; i < head.length; i++) {
    if (head[i] === '--binary' && i + 1 < head.length) {
      binaryOverride = head[++i];
    } else if (head[i].startsWith('--binary=')) {
      binaryOverride = head[i].slice('--binary='.length);
    }
  }
  return { binaryOverride, forwardedArgs };
}

function main() {
  const { binaryOverride, forwardedArgs } = parseArgs(process.argv.slice(2));
  const target = resolveBinary(binaryOverride);

  if (!target) {
    const tried = candidateBinaries(binaryOverride);
    process.stderr.write(
      `[trae-launcher] TRAE CLI binary not found. Tried:\n  ${tried.join('\n  ')}\n` +
        'Install TRAE CLI or set the plugin setting "binaryPath" (or env TRAE_CLI_BIN) to traex/traecli.\n',
    );
    process.exit(1);
  }

  const needsShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(target);
  const child = spawn(needsShell ? `"${target}"` : target, forwardedArgs, {
    stdio: 'inherit',
    windowsHide: true,
    shell: needsShell,
  });

  const forward = (signal) => {
    try {
      child.kill(signal);
    } catch {
      // Child may have already exited.
    }
  };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));

  child.on('error', (err) => {
    process.stderr.write(`[trae-launcher] Failed to start "${target}": ${err.message}\n`);
    process.exit(1);
  });

  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });
}

try {
  main();
} catch (err) {
  process.stderr.write(
    `[trae-launcher] ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
  );
  process.exit(1);
}
