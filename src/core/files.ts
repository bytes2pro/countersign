import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";

/** Make a rename or a new file in this folder survive a power cut, where the system allows it. */
export function syncFolder(folder: string) {
  let handle: number | undefined;
  try {
    handle = openSync(folder, "r");
    fsyncSync(handle);
  } catch {
    // Some systems cannot sync a folder. The file itself is already synced.
  } finally {
    if (handle !== undefined) closeSync(handle);
  }
}

/** Create a file only this user can read. Throws if it is already there. */
export function createPrivate(file: string, data: string | Uint8Array) {
  const bytes = Buffer.from(data as string);
  const handle = openSync(file, "wx", 0o600);
  try {
    for (let done = 0; done < bytes.length; ) done += writeSync(handle, bytes, done);
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}

/** Replace a file in one step: a reader finds the old content or the new, never half of it. */
export function writeAtomic(file: string, data: string | Uint8Array) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    createPrivate(temporary, data);
    renameSync(temporary, file);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // It was never created, or it has already been renamed.
    }
    throw error;
  }
  syncFolder(dirname(file));
}
