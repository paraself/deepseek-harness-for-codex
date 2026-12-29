import { readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";

// 独立于旧归档配置，避免升级后把已授权的归档改为永久删除。
export async function localDeleteEnabled(directory: string): Promise<boolean> {
  try {
    return (await readFile(join(directory, "local-delete.enabled"), "utf8")).trim() === "1";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

// 仅通过本机私有目录中的 Unix socket 通知宿主，不把删除接口暴露到 Web。
export async function localSession(directory: string, request: {sessionId: string; requestId: string; workspaceId?: string | null}) {
  const socket = createConnection(join(directory, "delete.sock"));
  try {
    socket.setTimeout(10000, () => socket.destroy(new Error("Local DSH cleanup timed out")));
    socket.write(JSON.stringify(request) + "\n");
    let response = "";
    for await (const chunk of socket) {
      response += String(chunk);
      if (response.length > 8192) throw new Error("Invalid cleanup response");
    }
    return JSON.parse(response) as { created?: boolean; deleted?: boolean; error?: string; children?: string[] };
  } finally {
    socket.destroy();
  }
}
