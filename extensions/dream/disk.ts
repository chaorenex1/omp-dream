import { Database, SQLiteError } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

export async function withLock<T>(lock: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  signal?.throwIfAborted();
  await mkdir(dirname(lock), { recursive: true });
  signal?.throwIfAborted();
  // Never unlink or replace this file. An empty SQLite transaction provides an OS-backed
  // writer lock, released on process exit without leases, PID checks, or stale-file races.
  const db = new Database(lock);
  try {
    try {
      db.run("BEGIN IMMEDIATE");
    } catch (error) {
      if (error instanceof SQLiteError && error.code === "SQLITE_BUSY") return undefined;
      throw error;
    }
    return await fn();
  } finally {
    db.close(true);
  }
}

export async function syncDirectory(path: string): Promise<void> {
  // Node cannot open directory handles for syncing on Windows.
  if (process.platform === "win32") return;
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function atomicWrite(path: string, data: string, check?: () => void): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const temporary = join(directory, `.write-${randomUUID()}`);
  const handle = await open(temporary, "wx", 0o600);
  let replaced = false;
  try {
    try {
      await handle.writeFile(data, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    check?.();
    await rename(temporary, path);
    replaced = true;
    await syncDirectory(directory);
  } finally {
    if (!replaced) await rm(temporary, { force: true });
  }
}

export async function readJson<T>(path: string): Promise<T | null> {
  let data: string;
  try {
    data = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return JSON.parse(data) as T;
}
