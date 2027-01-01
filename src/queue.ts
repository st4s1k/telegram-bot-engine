/* ================= QUEUE (producer + job contract) ================= */
import { JOB_DONE_TTL_SEC } from "./constants";
import type { Env, TgMessage } from "./types";

export type LlmJob =
  | { t: "tg"; id: string; isEdit: boolean; traceId: string; msg: TgMessage }
  | { t: "summary"; id: string; traceId: string; msg: TgMessage }
  | { t: "cron"; id: string; phase: "curation" | "summary"; chatId: string; scheduledTimeMs: number; day: string };

export function queueBound(env: Env): boolean {
  return !!env.LLM_QUEUE && typeof env.LLM_QUEUE.send === "function";
}

export async function enqueueJob(env: Env, job: LlmJob): Promise<boolean> {
  if (!queueBound(env)) return false;
  try {
    await env.LLM_QUEUE!.send(job);
    return true;
  } catch (e: any) {
    console.warn("LLM_QUEUE.send failed", { id: job.id, err: e?.message || e });
    return false;
  }
}

export async function jobAlreadyDone(env: Env, id: string): Promise<boolean> {
  if (!env.KV || !id) return false;
  try { return !!(await env.KV.get("qdone:" + id)); } catch { return false; }
}

export async function markJobDone(env: Env, id: string): Promise<void> {
  if (!env.KV || !id) return;
  try { await env.KV.put("qdone:" + id, "1", { expirationTtl: JOB_DONE_TTL_SEC }); } catch (e: any) {
    console.warn("qdone put failed", { id, err: e?.message || e });
  }
}
