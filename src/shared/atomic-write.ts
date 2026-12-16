/**
 * Write a file so a reader never sees a half-written one — and leave nothing behind when it fails.
 *
 * The contents go to a temp path and are renamed into place, which is the only way to make a write that
 * a *concurrent reader* (the next boot of this plugin, or the Web UI's diagnostics page) cannot catch
 * mid-flight.
 *
 * Two properties this exists to keep in one place, because three modules had each grown their own copy:
 *
 *  - **The temp path is per instance, not per process.** A reload re-applies this plugin inside the same
 *    process, so `${pid}.tmp` named one path for two live writers: one truncating the other's partial
 *    file between `writeFile` and `rename` installs a truncated record that the next boot reads as a
 *    first run. `store.js` fixed that for its own file and left the other two behind.
 *  - **A failure removes its temp file.** Anything that throws between the two steps — a full volume, a
 *    permission revoked a second ago — used to leave `state.json.tmp`, `live-cards.json.tmp` and
 *    `diagnostics.jsonl.tmp` lying next to the real file for good.
 *
 * The failure is re-thrown: each caller decides whether it is worth a log line (all three say yes) and
 * none of them may fail the message handling that triggered the write.
 *
 * @param {string} file The destination.
 * @param {string} contents
 * @param {string} token A per-open token, so two instances in one process never share a path.
 * @returns {Promise<void>}
 */
import { copyFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** A token no other instance in this process will pick. */
export const instanceToken = () => Math.random().toString(36).slice(2, 10);

export async function writeAtomically(file, contents, token, { mode }: { mode?: number } = {}) {
  const tmp = `${file}.${process.pid}.${token}.tmp`;
  await mkdir(dirname(file), { recursive: true });
  try {
    await writeFile(tmp, contents, { encoding: 'utf8', mode });
    try {
      await rename(tmp, file);
    } catch (renameErr) {
      // On Windows, concurrent readers or antivirus scanners can transiently lock the destination
      // file (`EPERM` / `EACCES`). Fall back to copyFile + rm so state updates never fail.
      if (process.platform === 'win32' && (renameErr?.code === 'EPERM' || renameErr?.code === 'EACCES')) {
        await copyFile(tmp, file);
        await rm(tmp, { force: true }).catch(() => {});
      } else {
        throw renameErr;
      }
    }
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}
