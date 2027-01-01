/* ================= QUEUE CONSUMER ================= */
// Dispatches LLM jobs. Telegram updates, /summary follow-ups, and per-chat cron phases
// each get their own consumer invocation (max_batch_size 1) so a long curation cannot
// starve the digest, and a 15-minute wall clock covers several minutes of reasoning.

import { handleTelegramMessage, runDailyChatPhase } from "./flow";
import { COMMANDS, TECH_COMMANDS } from "./commands";
import { getChatData, flushChatData } from "./storage";
import { getGlobalConfig, mergeConfig } from "./config";
import { makeCtx } from "./utils";
import { sendAndStore, withTyping, reportError } from "./telegram";
import { startTrace, traceRaw } from "./trace";
import { jobAlreadyDone, markJobDone, type LlmJob } from "./queue";
import type { Env } from "./types";

export async function processLlmJob(job: LlmJob, env: Env): Promise<void> {
  if (!job || !job.t) return;
  if (await jobAlreadyDone(env, job.id)) return;

  if (job.t === "tg") {
    const trace = startTrace(job.traceId);
    await handleTelegramMessage(job.msg, env, job.isEdit, trace);
    await markJobDone(env, job.id);
    return;
  }

  if (job.t === "summary") {
    await deliverQueuedSummary(job, env);
    await markJobDone(env, job.id);
    return;
  }

  if (job.t === "cron") {
    await runDailyChatPhase(env, job.chatId, job.scheduledTimeMs, job.phase);
    await markJobDone(env, job.id);
  }
}

async function deliverQueuedSummary(job: Extract<LlmJob, { t: "summary" }>, env: Env): Promise<void> {
  const msg = job.msg;
  const chatData = await getChatData(msg.chat.id, env);
  if (chatData._loadFailed) {
    await reportError(env, "getChatData", new Error("D1 read failed — queued /summary skipped"), { critical: true });
    return;
  }
  const ctx = makeCtx(msg, env, mergeConfig(getGlobalConfig(env), chatData.config), chatData);
  ctx._trace = startTrace(job.traceId);
  ctx._summaryFollowup = true;
  try {
    await withTyping(ctx, async () => {
      const out = await COMMANDS.summary(ctx, { type: "summary", argText: "" });
      if (out != null && String(out).trim()) {
        const res = await sendAndStore(ctx, out, { skipHistory: TECH_COMMANDS.has("summary") });
        if (ctx._trackSummaryMsg && res?.result?.message_id) {
          ctx.chatData._summaryMsgId = res.result.message_id;
          ctx.chatData._dirty = true;
        }
      }
    });
    await traceRaw(env, msg.chat.id, ctx._trace, "command", { kind: "summary", outcome: "queued" });
  } finally {
    if (ctx.chatData._dirty && !ctx.chatData._loadFailed) {
      try { await flushChatData(ctx.chatId, env, ctx.chatData); }
      catch (e: any) { await reportError(env, "flushChatData", e, { critical: true }); }
    }
  }
}

export async function handleQueueBatch(batch: MessageBatch<LlmJob>, env: Env): Promise<void> {
  for (const message of batch.messages) {
    try {
      await processLlmJob(message.body, env);
      message.ack();
    } catch (e: any) {
      await reportError(env, "queueConsumer", e, { critical: true });
      message.retry();
    }
  }
}
