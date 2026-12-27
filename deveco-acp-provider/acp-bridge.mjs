import { spawn } from 'node:child_process';

const rawArgs = process.argv.slice(2);
const sepIndex = rawArgs.indexOf('--');
const targetArgsAll = sepIndex >= 0 ? rawArgs.slice(sepIndex + 1) : rawArgs;
const [targetCommand, ...targetArgs] = targetArgsAll;

if (!targetCommand) {
  process.stderr.write('Usage: node acp-bridge.mjs -- <command> [args...]\n');
  process.exit(1);
}

const child = spawn(targetCommand, targetArgs, {
  stdio: ['pipe', 'pipe', 'inherit'],
  windowsHide: true,
  shell: process.platform === 'win32' && !/\.exe$/i.test(targetCommand),
});

child.stdout.pipe(process.stdout);

const ignoreEpipe = (err) => {
  if (err && err.code === 'EPIPE') return;
  process.stderr.write(`[deveco-acp-bridge] Stream error: ${err?.message || err}\n`);
};

child.stdin.on('error', ignoreEpipe);
process.stdout.on('error', ignoreEpipe);

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function patchInitializeLine(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return line;
  }

  if (!isPlainObject(msg) || msg.method !== 'initialize') {
    return line;
  }

  const params = isPlainObject(msg.params) ? msg.params : null;
  const clientCapabilities = params && isPlainObject(params.clientCapabilities)
    ? params.clientCapabilities
    : null;

  if (!clientCapabilities || !Object.prototype.hasOwnProperty.call(clientCapabilities, 'elicitation')) {
    return line;
  }

  const elicitation = clientCapabilities.elicitation;
  let mutated = false;
  const nextCapabilities = { ...clientCapabilities };

  if (elicitation === true) {
    nextCapabilities.elicitation = {};
    mutated = true;
  } else if (elicitation === false) {
    delete nextCapabilities.elicitation;
    mutated = true;
  } else if (isPlainObject(elicitation)) {
    const nextElicitation = { ...elicitation };
    for (const key of ['form', 'url']) {
      if (nextElicitation[key] === true) {
        nextElicitation[key] = {};
        mutated = true;
      } else if (nextElicitation[key] === false) {
        delete nextElicitation[key];
        mutated = true;
      }
    }
    if (mutated) {
      nextCapabilities.elicitation = nextElicitation;
    }
  }

  if (!mutated) {
    return line;
  }

  return JSON.stringify({
    ...msg,
    params: {
      ...params,
      clientCapabilities: nextCapabilities,
    },
  });
}

function forwardLine(rawLine) {
  const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  if (!line.trim()) return;
  const output = patchInitializeLine(line);
  if (!child.stdin.destroyed && child.stdin.writable) {
    child.stdin.write(`${output}\n`);
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  const lines = buffer.split('\n');
  buffer = lines.pop() ?? '';
  for (const line of lines) {
    forwardLine(line);
  }
});

process.stdin.on('end', () => {
  if (buffer) {
    forwardLine(buffer);
    buffer = '';
  }
  if (!child.stdin.destroyed) {
    child.stdin.end();
  }
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    try {
      child.kill(signal);
    } catch {
      // Child may have already exited.
    }
  });
}

child.on('error', (err) => {
  process.stderr.write(`[deveco-acp-bridge] Failed to start "${targetCommand}": ${err.message}\n`);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  process.exit(code ?? (signal ? 1 : 0));
});
