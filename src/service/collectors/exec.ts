import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';

export const EXEC_TIMEOUT_MS = 3_000;

export type ExecResult =
  | { ok: true; stdout: string }
  | { ok: false; missing: boolean };

/**
 * Runs one of `commands` (absolute paths first, bare name last) without a shell.
 * The service gets a minimal PATH from the host, so system tools are tried at
 * their usual absolute locations before PATH lookup.
 */
export const run = async (
  commands: string[],
  args: string[],
  timeout = EXEC_TIMEOUT_MS,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ExecResult> => {
  for (const command of commands) {
    const result = await new Promise<ExecResult>((resolve) => {
      execFile(command, args, { timeout, env, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
        if (!error) {
          resolve({ ok: true, stdout });
          return;
        }
        resolve({ ok: false, missing: 'code' in error && error.code === 'ENOENT' });
      });
    });
    // Only a missing binary moves on to the next candidate; a failing one is the answer.
    if (result.ok || !result.missing) return result;
  }
  return { ok: false, missing: true };
};

export const readText = async (path: string): Promise<string | null> => {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
};

/** A program that keeps printing. `stop` ends it; it also ends when this service does, because its output then has no reader. */
export const stream = (commands: string[], args: string[], onLine: (line: string) => void, env?: NodeJS.ProcessEnv): { stop: () => void; ended: () => boolean } => {
  let child: ChildProcess | null = null;
  let ended = false;
  const start = ([command, ...rest]: string[]) => {
    if (!command) {
      ended = true;
      return;
    }
    const proc = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    child = proc;
    proc.once('error', () => { if (!ended) start(rest); });
    proc.once('exit', () => { ended = true; });
    if (proc.stdout) createInterface({ input: proc.stdout }).on('line', onLine);
  };
  start(commands);
  return {
    stop: () => {
      ended = true;
      child?.kill();
    },
    ended: () => ended,
  };
};
