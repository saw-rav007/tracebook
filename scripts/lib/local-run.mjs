import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../../', import.meta.url));

export function resetDataDir(name) {
  if (name !== 'proof-pglite' && name !== 'e2e-pglite') throw new Error('Unexpected local data directory');
  const parent = resolve(root, '.data');
  mkdirSync(parent, { recursive: true });
  if (realpathSync(parent) !== join(realpathSync(root), '.data')) {
    throw new Error('The local data directory resolves outside the expected workspace path');
  }
  const directory = `.data/${name}`;
  const target = resolve(root, directory);
  if (existsSync(target) && realpathSync(target) !== join(realpathSync(parent), name)) {
    throw new Error(`The ${name} directory resolves outside its expected workspace path`);
  }
  rmSync(target, { recursive: true, force: true, maxRetries: 3 });
  return directory;
}

function executable(command, args) {
  if (command !== 'npm' && command !== 'npx') return [command, args];
  // Invoke the npm CLI directly when npm supplied its path, including on Windows.
  const npmDir = process.env.npm_execpath ? dirname(process.env.npm_execpath)
    : process.platform === 'win32' ? join(dirname(process.execPath), 'node_modules', 'npm', 'bin') : null;
  return npmDir ? [process.execPath, [join(npmDir, `${command}-cli.js`), ...args]] : [command, args];
}

export function launch(command, args, { cwd = root, env = process.env, capture = false, detached = false } = {}) {
  const [file, argv] = executable(command, args);
  const child = spawn(file, argv, {
    cwd, env, detached, windowsHide: true, stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'],
  });
  const chunks = [];
  child.stdout?.on('data', (chunk) => chunks.push(chunk));
  const result = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stdout: Buffer.concat(chunks).toString('utf8') }));
  });
  return { child, result };
}

export async function run(command, args, { allowFailure = false, ...options } = {}) {
  const result = await launch(command, args, options).result;
  if (!allowFailure && result.code !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited with ${result.code ?? result.signal}`);
  }
  return result;
}
