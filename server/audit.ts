import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import type { Actor } from "./access.js";
import type { Store } from "./store.js";

export function createAudit(store: Store, retentionDays = 30) {
  const tasks = new Set<Promise<unknown>>();
  let nextCleanup = 0;
  const cutoff = () => new Date(Date.now() - retentionDays * 86400000).toISOString();
  const records = () => store.db("workspace_audit");
  function track(task: Promise<unknown>) {
    const settled = task.catch(() => console.error("Workspace audit storage operation failed"));
    tasks.add(settled);
    void settled.finally(() => tasks.delete(settled));
  }

  async function begin(req: Request, actor?: Actor, serverId?: string, bucket?: string) {
    if (!actor) return;
    const response: Response | undefined = req.res;
    if (!response) return;
    const createdAt = new Date().toISOString();
    const id = randomUUID();
    await records().insert({
      id,
      created_at: createdAt,
      issuer: actor.issuer,
      subject: actor.subject,
      operation: `${req.method} ${req.route.path}`,
      server_id: serverId ?? null,
      bucket: bucket ?? null,
      outcome: "unconfirmed",
    });
    response.setHeader("X-Stiva-Operation-Id", id);
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      const status = response.statusCode;
      const outcome =
        !response.writableFinished || status >= 500
          ? "unconfirmed"
          : status >= 400
            ? "failed"
            : (response.locals.auditOutcome ?? "succeeded");
      const serverId = response.locals.auditServerId;
      track(
        records()
          .where({ id })
          .update({ outcome, ...(serverId ? { server_id: serverId } : {}) }),
      );
    };
    response.once("finish", finish);
    response.once("close", finish);

    if (Date.now() >= nextCleanup) {
      nextCleanup = Date.now() + 3600000;
      track(records().where("created_at", "<", cutoff()).delete());
    }
  }

  return {
    begin,
    list: () =>
      records()
        .where("created_at", ">=", cutoff())
        .orderBy("created_at", "desc")
        .orderBy("id", "desc")
        .limit(100),
    async drain() {
      while (tasks.size) await Promise.allSettled([...tasks]);
    },
  };
}
