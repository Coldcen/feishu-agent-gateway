/** Internal update scheduler state, kept separate from user-editable gateway configuration. */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { instanceToken, writeAtomically } from '../shared/atomic-write.js';

export interface UpdateState {
  lastDailyUpdateCheckDate: string;
}

const emptyState = (): UpdateState => ({ lastDailyUpdateCheckDate: '' });

function normalizeState(value: unknown): UpdateState {
  if (!value || typeof value !== 'object') return emptyState();
  const date = (value as Record<string, unknown>).lastDailyUpdateCheckDate;
  return {
    lastDailyUpdateCheckDate: typeof date === 'string' ? date.trim() : '',
  };
}

/**
 * Open one serialized state writer. A per-instance atomic-write token prevents two gateway instances
 * in the same process from sharing a temporary path during a reload.
 */
export function createUpdateStateStore(stateDir: string) {
  const file = join(stateDir, 'update-state.json');
  const leaseDir = join(stateDir, '.update-check.lock');
  const leaseOwnerFile = join(leaseDir, 'owner.json');
  const token = instanceToken();
  let chain: Promise<void> = Promise.resolve();

  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = chain.then(operation);
    chain = result.then(() => undefined, () => undefined);
    return result;
  };

  const persist = async (state: UpdateState): Promise<void> => {
    await writeAtomically(
      file,
      `${JSON.stringify({ version: 1, ...state }, null, 2)}\n`,
      token,
    );
  };

  return {
    file,

    /**
     * Read the scheduler state. On the first read only, an old gateway-config value is imported when
     * the new file does not already contain one.
     */
    load(legacyLastDailyUpdateCheckDate: unknown = ''): Promise<UpdateState> {
      return enqueue(async () => {
        let state = emptyState();
        try {
          state = normalizeState(JSON.parse(await readFile(file, 'utf8')));
        } catch {
          // Missing and malformed state both start clean; a later successful write repairs the file.
        }
        const legacyDate =
          typeof legacyLastDailyUpdateCheckDate === 'string'
            ? legacyLastDailyUpdateCheckDate.trim()
            : '';
        if (!state.lastDailyUpdateCheckDate && legacyDate) {
          state.lastDailyUpdateCheckDate = legacyDate;
          await persist(state);
        }
        return { ...state };
      });
    },

    save(next: UpdateState): Promise<UpdateState> {
      const state = normalizeState(next);
      return enqueue(async () => {
        await persist(state);
        return { ...state };
      });
    },

    /** Acquire a fail-closed cross-process lease so two instances cannot send the same daily notice. */
    async acquireLease(): Promise<(() => Promise<void>) | undefined> {
      await mkdir(stateDir, { recursive: true });
      const owner = JSON.stringify({ token: `${process.pid}:${token}`, pid: process.pid, acquiredAt: new Date().toISOString() });
      const releaseDir = `${leaseDir}.releasing.${process.pid}.${instanceToken()}`;
      try {
        await mkdir(leaseDir);
      } catch (error: any) {
        if (error?.code === 'EEXIST') return undefined;
        throw error;
      }
      try {
        await writeFile(leaseOwnerFile, `${owner}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      } catch (error) {
        // No stale takeover exists: this process is the only possible owner of the directory it just
        // created, so cleanup cannot remove a successor's lease.
        await rm(leaseDir, { recursive: true, force: true }).catch(() => {});
        throw error;
      }

      let released = false;
      return async () => {
        if (released) return;
        released = true;
        try {
          // Rename atomically claims this exact directory. A successor may create the public lock
          // path afterwards, but cleanup below only touches the private releasing path.
          await rename(leaseDir, releaseDir);
        } catch {
          return;
        }
        const movedOwner = await readFile(join(releaseDir, 'owner.json'), 'utf8').catch(() => '');
        if (movedOwner.trim() === owner) {
          await rm(releaseDir, { recursive: true, force: true }).catch(() => {});
          return;
        }
        await rename(releaseDir, leaseDir).catch(() => {});
      };
    },
  };
}

/** Read only the legacy scheduler field from the raw on-disk config, without applying defaults or env overrides. */
export async function readLegacyDailyUpdateCheckDate(configPath: string): Promise<string> {
  try {
    const raw = JSON.parse(await readFile(configPath, 'utf8'));
    return typeof raw?.lastDailyUpdateCheckDate === 'string'
      ? raw.lastDailyUpdateCheckDate.trim()
      : '';
  } catch {
    return '';
  }
}
