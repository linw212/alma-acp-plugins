import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const PKG_NAME = '@tencent-ai/codebuddy-code';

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

function readPackageVersion(packageDir) {
  if (!packageDir) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
    return typeof pkg?.version === 'string' && pkg.version.trim() ? pkg.version.trim() : null;
  } catch {
    return null;
  }
}

function isCodebuddyPackageDir(dir) {
  if (!dir) return false;
  return (
    isExistingFile(path.join(dir, 'package.json')) &&
    isExistingFile(path.join(dir, 'bin', 'codebuddy'))
  );
}

function pkgFromCandidate(dir) {
  if (isCodebuddyPackageDir(dir)) return dir;
  return null;
}

function resolveTarget(overridePath) {
  const cleaned = String(overridePath || '').trim();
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
          return {
            target: path.join(candidate, 'bin', 'codebuddy'),
            isJs: true,
            packageDir: candidate,
            version: readPackageVersion(candidate),
          };
        }
      }
      const binCandidate = path.join(expanded, 'bin', 'codebuddy');
      if (isExistingFile(binCandidate)) {
        const pkgDir = isCodebuddyPackageDir(path.dirname(path.dirname(binCandidate)))
          ? path.dirname(path.dirname(binCandidate))
          : null;
        return {
          target: binCandidate,
          isJs: true,
          packageDir: pkgDir,
          version: readPackageVersion(pkgDir),
        };
      }
    }
    if (isExistingFile(expanded)) {
      const base = path.basename(expanded).toLowerCase();
      const isJs = !/\.(exe|cmd|bat)$/i.test(base);
      let pkgDir = null;
      if (isJs) {
        const parent = path.dirname(path.dirname(expanded));
        if (isCodebuddyPackageDir(parent)) pkgDir = parent;
      }
      return {
        target: expanded,
        isJs,
        packageDir: pkgDir,
        version: readPackageVersion(pkgDir),
      };
    }
    return { target: expanded, isJs: false, packageDir: null, version: null };
  }

  const envPath = process.env.CODEBUDDY_BIN_PATH?.trim();
  if (envPath && fs.existsSync(expandHome(envPath))) {
    return resolveTarget(envPath);
  }

  const nodeModulesRoots = new Set();
  const addRoot = (dir) => {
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
      pkgFromCandidate(path.join(root, PKG_NAME)),
      pkgFromCandidate(path.join(root, 'node_modules', PKG_NAME)),
      pkgFromCandidate(path.join(root, 'lib', 'node_modules', PKG_NAME)),
    ];
    for (const pkgDir of candidates) {
      if (pkgDir) {
        return {
          target: path.join(pkgDir, 'bin', 'codebuddy'),
          isJs: true,
          packageDir: pkgDir,
          version: readPackageVersion(pkgDir),
        };
      }
    }
  }

  return { target: 'codebuddy-code', isJs: false, packageDir: null, version: null };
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
    process.stderr.write(`[codebuddy-launcher] Failed to start "${target}": ${err.message}\n`);
    process.exit(1);
  });

  child.on('exit', (code, signal) => {
    process.exit(code ?? (signal ? 1 : 0));
  });
}

main().catch((err) => {
  process.stderr.write(
    `[codebuddy-launcher] ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
  );
  process.exit(1);
});
