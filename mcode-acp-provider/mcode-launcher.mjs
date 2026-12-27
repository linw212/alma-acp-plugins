import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const RELEASE_RE = /^[0-9A-Za-z][0-9A-Za-z._-]*$/;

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

function isJsEntry(filePath) {
  return /\.(m?js|cjs)$/i.test(filePath);
}

function resolveTarget(overridePath) {
  const cleaned = String(overridePath || '').trim();
  if (cleaned) {
    const expanded = expandHome(cleaned);
    return { target: expanded, isJs: isJsEntry(expanded) };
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
      // Fall back to default layout.
    }
  }

  if (isExistingFile(currentFile)) {
    try {
      const release = fs.readFileSync(currentFile, 'utf8').trim();
      if (RELEASE_RE.test(release)) {
        const cliJs = path.join(
          prefix,
          releasesDirName,
          release,
          'node_modules',
          '@minimax-ai',
          'code',
          'cli.js',
        );
        if (isExistingFile(cliJs)) {
          return { target: cliJs, isJs: true };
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
    const candidate = path.join(nm, '@minimax-ai', 'code', 'cli.js');
    if (isExistingFile(candidate)) {
      return { target: candidate, isJs: true };
    }
  }

  return { target: 'mcode', isJs: false };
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

async function main() {
  const { binaryOverride, forwardedArgs } = parseArgs(process.argv.slice(2));
  const { target, isJs } = resolveTarget(binaryOverride);

  if (isJs) {
    process.argv = [process.execPath, target, ...forwardedArgs];
    await import(pathToFileURL(target).href);
    return;
  }

  const child = spawn(target, forwardedArgs, {
    stdio: 'inherit',
    windowsHide: true,
    shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(target),
  });

  const forwardSignal = (signal) => {
    try {
      child.kill(signal);
    } catch {
      // Child may have already exited.
    }
  };

  process.on('SIGINT', () => forwardSignal('SIGINT'));
  process.on('SIGTERM', () => forwardSignal('SIGTERM'));

  child.on('error', (err) => {
    process.stderr.write(`[mcode-launcher] Failed to start "${target}": ${err.message}\n`);
    process.exit(1);
  });

  child.on('exit', (code, signal) => {
    process.exit(code ?? (signal ? 1 : 0));
  });
}

main().catch((err) => {
  process.stderr.write(`[mcode-launcher] ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exit(1);
});
