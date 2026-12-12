// restore.ts — decrypt an archived blob and re-import it into Thunderbird.
//
// Used by POST /api/restore (and the restore_email MCP tool). Verifies the
// decrypted plaintext hashes to the blob name BEFORE handing it to the
// extension, so a corrupted/wrong blob can never masquerade as a restore.

import { createHash } from 'node:crypto';
import { ageBin } from './age-bin.ts';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import type { AppConfig } from './config.ts';
import { communicateWithThunderbird } from './bridge/http.ts';
import { blobPathFor } from './archive.ts';

export interface RestoreOutcome {
  success: boolean;
  error?: string;
  imported?: boolean;
  folderId?: string;
  messageId?: number;
}

function ageDecrypt(file: string, keyFile: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(ageBin(), ['--decrypt', '-i', keyFile, file]);
    } catch (err) {
      reject(err);
      return;
    }
    const chunks: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.on('error', reject); // ENOENT (age not installed) etc.
    child.on('exit', (code) =>
      code === 0 ? resolve(Buffer.concat(chunks).toString('utf8')) : reject(new Error(`age --decrypt exit ${code}`))
    );
  });
}

export async function restoreRaw(
  config: AppConfig,
  sha: string,
  folderId: string
): Promise<RestoreOutcome> {
  if (!config.keyFile) return { success: false, error: 'key_file required to restore' };
  if (!/^[0-9a-f]{64}$/.test(sha)) return { success: false, error: 'sha must be a 64-char hex digest' };
  let raw: string;
  try {
    raw = await ageDecrypt(blobPathFor(config.archiveDir, sha), config.keyFile);
  } catch (err) {
    return { success: false, error: `blob not decryptable: ${String(err)}` };
  }
  const actual = createHash('sha256').update(raw).digest('hex');
  if (actual !== sha) {
    return { success: false, error: `integrity check failed: blob decrypts to ${actual.slice(0, 12)}…, expected ${sha.slice(0, 12)}…` };
  }
  try {
    const result = await communicateWithThunderbird({ action: 'importRaw', raw, folderId });
    if (result?.success === false) return { success: false, error: result.error ?? 'extension import failed' };
    return { success: true, imported: true, folderId, messageId: result?.messageId };
  } catch (err) {
    return { success: false, error: String(err) };
  }
}
