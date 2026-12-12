// src/age-bin.ts — resolve the age / age-keygen binaries.
//
// Neither process.env.PATH nor os.homedir() is trustworthy on WSL sessions
// spawned from Windows PowerShell: the child inherits the *Windows* PATH and
// a Windows-shaped HOME. So we probe the absolute install locations directly.
// An explicit AGE_BIN / AGE_KEYGEN env var always wins (escape hatch for
// unusual installs).

import { accessSync } from 'node:fs';
import { execSync } from 'node:child_process';

function exists(p: string): boolean {
  try {
    accessSync(p);
    return true;
  } catch {
    return false;
  }
}

function probe(name: string, envVar: string): string {
  if (process.env[envVar]) return process.env[envVar]!;
  const candidates = [`/usr/local/bin/${name}`, `/usr/bin/${name}`];
  try {
    const homes = execSync('ls -d /home/* 2>/dev/null', { encoding: 'utf8' }).trim().split('\n');
    for (const h of homes) candidates.push(`${h}/.local/bin/${name}`);
  } catch {
    /* no /home listing (non-Linux) — fine */
  }
  for (const c of candidates) {
    if (exists(c)) return c;
  }
  return name; // last resort: let spawn resolve it via PATH
}

/** Absolute path to the `age` CLI, or a bare 'age' to let spawn try PATH. */
export function ageBin(): string {
  return probe('age', 'AGE_BIN');
}

/** Absolute path to `age-keygen`, or a bare 'age-keygen'. */
export function ageKeygenBin(): string {
  return probe('age-keygen', 'AGE_KEYGEN');
}