import { rm } from "node:fs/promises";

export async function removeFixture(root: string): Promise<void> {
  // On Windows, the OMP daemon and native DLLs may release file mappings just after process exit.
  const deadline = performance.now() + 5_000;
  for (;;) {
    try {
      await rm(root, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || !["EBUSY", "EPERM", "ENOTEMPTY"].includes(code ?? "") ||
          performance.now() >= deadline) throw error;
      await Bun.sleep(100);
    }
  }
}
