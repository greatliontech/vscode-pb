import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

function isExistingFile(candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function isPathLike(candidate, platform, cwd) {
  if (candidate.includes('/') || candidate.includes('\\')) {
    return true;
  }
  if (platform === 'win32') {
    return /^[A-Za-z]:/.test(candidate) || isExistingFile(path.resolve(cwd, candidate));
  }
  return false;
}

function verifyPbExecutable(candidate, env) {
  execFileSync(candidate, ['version'], { stdio: 'ignore', env });
  return candidate;
}

/**
 * Resolves a working `pb` executable for integration and E2E tests.
 *
 * Resolution rules:
 * 1. When `PB_BIN` is set, it is authoritative: path-like values are resolved
 *    against `cwd` (so child processes running in another workspace directory
 *    still find the binary) and any failure throws immediately rather than
 *    silently falling back or skipping.
 * 2. Otherwise, checks `pb` on `PATH` before `~/.local/bin/pb` (or `pb.exe` on
 *    Windows) so `PATH` overrides and CI `$GITHUB_PATH` win.
 */
export function resolvePbBinary({
  allowMissing = false,
  env = process.env,
  platform = process.platform,
  homedir = os.homedir(),
  cwd = process.cwd(),
} = {}) {
  const envBin = env.PB_BIN?.trim();
  if (envBin) {
    const resolved = isPathLike(envBin, platform, cwd) ? path.resolve(cwd, envBin) : envBin;
    try {
      return verifyPbExecutable(resolved, env);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Configured PB_BIN=${JSON.stringify(envBin)} (resolved: ${resolved}) failed: ${detail}`);
    }
  }

  const localBin = path.join(homedir, '.local', 'bin', platform === 'win32' ? 'pb.exe' : 'pb');
  for (const candidate of ['pb', localBin]) {
    if (candidate !== 'pb' && !isExistingFile(candidate)) {
      continue;
    }
    try {
      return verifyPbExecutable(candidate, env);
    } catch {
      // Try next candidate.
    }
  }

  if (allowMissing) {
    return undefined;
  }
  throw new Error(
    'Unable to locate a working `pb` executable. Install `pb` on PATH or set PB_BIN=/path/to/pb.',
  );
}
