import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(__dirname, '../..');

const isInside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

const realOrResolved = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/**
 * Resolves a runtime storage directory (disk caches, migration backups).
 *
 * Production/development: unchanged default (backend/<defaultName>), optionally overridden by <envName>.
 * Test mode (NODE_ENV=test): the override is mandatory and must be a directory inside the OS temp
 * folder and outside the backend project, so a test run can never read or write the real
 * data/ or backups/ folders.
 */
function resolveRuntimeDir(envName, defaultName) {
  const override = process.env[envName];

  if (process.env.NODE_ENV === 'test') {
    if (!override) {
      throw new Error(`[TEST ISOLATION] ${envName} must be set to a temporary directory when NODE_ENV=test.`);
    }
    const resolved = realOrResolved(override);
    if (!isInside(resolved, realOrResolved(os.tmpdir())) || isInside(resolved, realOrResolved(BACKEND_ROOT))) {
      throw new Error(`[TEST ISOLATION] ${envName} must point inside the OS temp directory and outside the project.`);
    }
    return resolved;
  }

  return override ? path.resolve(override) : path.join(BACKEND_ROOT, defaultName);
}

export const getDataDir = () => resolveRuntimeDir('POS_DATA_DIR', 'data');
export const getBackupDir = () => resolveRuntimeDir('POS_BACKUP_DIR', 'backups');
