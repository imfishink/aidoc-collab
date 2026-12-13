import { randomUUID } from "node:crypto";
import { watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import { lstat, mkdir, readFile, readdir, rename } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { getAidocChannelDir, getAidocInboxDir, validateInboxRequest } from "@aidoc-collab/shared";
import type { ReviewDocumentFile } from "@aidoc-collab/shared";
import { consumeInboxRequest, errno, RequestError } from "./store.js";

interface InboxWatcherOptions {
  queue(task: () => Promise<void>): Promise<void>;
  onScan(filePath: string, conflicts: number, review?: ReviewDocumentFile): void;
  onError(error: unknown): void;
  pollMs?: number;
}

async function archive(inbox: string, name: string) {
  const folder = join(inbox, "processed");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  let destination = join(folder, name);
  const exists = await lstat(destination).then(() => true, (error: unknown) => {
    if (errno(error, "ENOENT")) return false;
    throw error;
  });
  if (exists) destination = join(folder, name.slice(0, -5) + "-" + randomUUID() + ".json");
  await rename(join(inbox, name), destination);
}

export function watchInbox(filePath: string, options: InboxWatcherOptions) {
  const channel = getAidocChannelDir(filePath);
  const inbox = getAidocInboxDir(filePath);
  let channelWatcher: FSWatcher | undefined;
  let parentWatcher: FSWatcher | undefined;
  let stopped = false;
  let queued = false;

  function attachChannelWatcher() {
    if (channelWatcher) return;
    try {
      // 递归监听父目录，inbox 里的原子重命名和后创建的 inbox 都能触发扫描。
      channelWatcher = watch(channel, { recursive: true }, (_event, name) => {
        if (!name || name === "inbox" || (dirname(name) === "inbox" && name.endsWith(".json"))) schedule();
      });
      channelWatcher.on("error", () => {
        channelWatcher?.close();
        channelWatcher = undefined;
      });
    } catch (error) {
      if (!errno(error, "ENOENT")) options.onError(error);
    }
  }

  async function scan() {
    if (stopped) return;
    attachChannelWatcher();
    const entries = await readdir(inbox, { withFileTypes: true }).catch((error: unknown) => {
      if (errno(error, "ENOENT")) return [];
      throw error;
    });
    const conflicts = new Set<string>();
    let latest: ReviewDocumentFile | undefined;
    for (const entry of entries) {
      if (stopped) break;
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      try {
        const raw = await readFile(join(inbox, entry.name), "utf8");
        let value: unknown;
        try { value = JSON.parse(raw); }
        catch { continue; } // 生产者可能还在写入，下一次扫描再读。
        const validated = validateInboxRequest(value);
        if (!validated.ok || validated.request.documentPath !== filePath) continue;
        const result = await consumeInboxRequest(filePath, validated.request);
        if (result.ok || result.code === "duplicate-request") {
          if (result.ok) latest = result.review;
          await archive(inbox, entry.name);
        } else if (result.code === "version-conflict" || result.code === "session-mismatch" || result.code === "round-mismatch") {
          conflicts.add(validated.request.requestId);
        }
      } catch (error) {
        if (!errno(error, "ENOENT") && !(error instanceof RequestError && error.status === 400)) options.onError(error);
      }
    }
    if (!stopped) options.onScan(filePath, conflicts.size, latest);
  }

  function schedule() {
    if (stopped || queued) return;
    queued = true;
    void options.queue(async () => {
      queued = false;
      await scan();
    }).catch(options.onError);
  }

  try {
    parentWatcher = watch(dirname(channel), (event, name) => {
      if (!name || (event === "rename" && name === basename(channel))) {
        channelWatcher?.close();
        channelWatcher = undefined;
        schedule();
      }
    });
    parentWatcher.on("error", () => parentWatcher?.close());
  } catch (error) {
    options.onError(error);
  }

  const poll = setInterval(schedule, options.pollMs ?? 2500);
  schedule();
  return () => {
    stopped = true;
    clearInterval(poll);
    channelWatcher?.close();
    parentWatcher?.close();
  };
}
