import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readSync, renameSync, statSync, unlinkSync, watch, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isPng, MAX_PNG } from "./png.ts";

const NAME = /^pi-shot-([A-Za-z0-9]{10})-([1-9]\d{0,7})\.png$/;

/** hc put lands in files/<terminal> next to the active Unix core socket. No SSH or polling. */
export function watchInbox(
  media: string,
  receive: (file: { path: string; kb: number }, elapsedMs: number) => void,
  fail: (error: Error) => void,
  env = process.env,
) {
  const id = env.HC_TERMINAL_ID, socket = env.HC_TERMINAL_SOCKET;
  if (!socket || !id || !/^t[0-9a-z]+$/.test(id)) return;
  const dir = join(dirname(socket), "files", id);
  const routes = join(env.HOME || homedir(), ".cache", "herdr-pi", "inbox", basename(dirname(socket)));
  const route = join(routes, id), tmp = route + "." + process.pid;
  const record = `${process.pid}\n${dir}\n`;
  // 同一进程切换会话时记录内容不变，需区分每次原子发布的路由文件。
  let inode: bigint;
  function ownsRoute() {
    return statSync(route, { bigint: true, throwIfNoEntry: false })?.ino === inode &&
      readFileSync(route, "utf8") === record;
  }

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  mkdirSync(media, { recursive: true, mode: 0o700 });
  const watcher = watch(dir, { persistent: false }, (_, name) => {
    const match = name && NAME.exec(name);
    if (!match || !name) return;
    const size = Number(match[2]);
    if (size < 33 || size > MAX_PNG) return;
    const src = join(dir, name), path = join(media, name);
    let fd;
    try {
      fd = openSync(src, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const st = fstatSync(fd);
      if (!st.isFile() || st.size !== size) return;
      // 保存已校验的字节，避免重新打开可能已被替换的路径。
      const data = Buffer.allocUnsafe(size);
      if (readSync(fd, data, 0, size, 0) !== size || !isPng(data) || !ownsRoute()) return;

      const started = performance.now();
      writeFileSync(path, data, { flag: "wx", mode: 0o600 });
      const elapsedMs = performance.now() - started;
      const current = lstatSync(src, { throwIfNoEntry: false });
      if (current?.ino === st.ino && current.dev === st.dev) unlinkSync(src);
      receive({ path, kb: Math.ceil(size / 1024) }, elapsedMs);
    } catch (error) {
      if (!["ENOENT", "EEXIST", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) fail(error as Error);
    } finally { if (fd !== undefined) closeSync(fd); }
  });
  watcher.on("error", fail);
  // Publish only after the watcher is armed. SSH reads this file, never shell-sources it.
  try {
    mkdirSync(routes, { recursive: true, mode: 0o700 });
    writeFileSync(tmp, record, { mode: 0o600 });
    inode = statSync(tmp, { bigint: true }).ino;
    renameSync(tmp, route);
  } catch (error) { watcher.close(); throw error; }
  return () => {
    watcher.close();
    try { if (ownsRoute()) unlinkSync(route); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  };
}
