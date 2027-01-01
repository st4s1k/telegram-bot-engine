import "./persona/active";
import { handleTelegramMessage, handleCallbackQuery, runDailySummaries } from "./flow";
import { reportError, maybeSyncBotCommands, maybeSyncWebhookUpdates } from "./telegram";
import { startTrace, traceRaw } from "./trace";
import { enqueueJob, queueBound, type LlmJob } from "./queue";
import { handleQueueBatch } from "./jobs";
import { DEDUP_TTL_SEC } from "./constants";
import type { Env, TgUpdate } from "./types";

let menuSyncTried = false;

export function _resetMenuSyncMemo(): void { menuSyncTried = false; }

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    if (request.method === "POST") {

      if (env.TELEGRAM_WEBHOOK_SECRET && request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("ok");
      }

      if (!menuSyncTried) {
        menuSyncTried = true;
        _ctx.waitUntil(maybeSyncBotCommands(env).catch((e: any) => reportError(env, "maybeSyncBotCommands", e)));

        _ctx.waitUntil(maybeSyncWebhookUpdates(env).catch((e: any) => reportError(env, "maybeSyncWebhookUpdates", e)));
      }

      const update = (await request.json().catch(() => null)) as TgUpdate | null;

      const cq = update?.callback_query;
      if (cq) {
        const trace = startTrace(update?.update_id !== undefined ? "u" + update.update_id : undefined);
        if (cq.message?.chat) await traceRaw(env, cq.message.chat.id, trace, "webhook", { kind: "button", detail: { update_id: update?.update_id, from: cq.from?.username || cq.from?.id, data: cq.data } });
        try {
          await handleCallbackQuery(cq, env, trace);
        } catch (e: any) {
          await reportError(env, "handleCallbackQuery", e);
        }
        return new Response("ok");
      }
      const isEdit = !!(update && update.edited_message);
      const msg = update && (update.message || update.edited_message);

      if (!msg || (!msg.text && !msg.photo && !msg.sticker)) return new Response("ok");

      const trace = startTrace(update?.update_id !== undefined ? "u" + update.update_id : undefined);
      await traceRaw(env, msg.chat.id, trace, "webhook", {
        kind: msg.photo ? "photo" : msg.sticker ? "sticker" : "text",
        detail: { update_id: update?.update_id, message_id: msg.message_id, from: msg.from?.username || msg.from?.id, chat_type: msg.chat.type, edit: isEdit, len: (msg.text || msg.caption || "").length },
      });

      const updateId = update?.update_id;
      if (updateId !== undefined && env.KV) {
        const dKey = "dedup:" + updateId;
        try {
          if (await env.KV.get(dKey)) { await traceRaw(env, msg.chat.id, trace, "dedup", { outcome: "skipped" }); return new Response("ok"); }
          await env.KV.put(dKey, "1", { expirationTtl: DEDUP_TTL_SEC });
        } catch (e: any) {
          console.warn("dedup check failed", { err: e?.message || e });
        }
      }

      try {
        if (queueBound(env)) {
          const queued = await enqueueJob(env, {
            t: "tg",
            id: updateId !== undefined ? "u" + updateId : trace.id,
            isEdit,
            traceId: trace.id,
            msg,
          });
          if (queued) {
            await traceRaw(env, msg.chat.id, trace, "queue", { kind: "enqueued", outcome: "ok" });
            return new Response("ok");
          }
        }
        await handleTelegramMessage(msg, env, isEdit, trace);
      } catch (e: any) {
        await reportError(env, "handleTelegramMessage", e, { critical: true });
      }
      return new Response("ok");
    }
    return new Response("Telegram ↔ OpenRouter worker (TS) is running.");
  },

  async queue(batch: MessageBatch<LlmJob>, env: Env, _ctx: ExecutionContext): Promise<void> {
    await handleQueueBatch(batch, env);
  },

  async scheduled(event: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {

    try {
      await maybeSyncBotCommands(env);
    } catch (e: any) {
      await reportError(env, "maybeSyncBotCommands", e);
    }
    try {
      await runDailySummaries(env, event.scheduledTime);
    } catch (e: any) {
      await reportError(env, "runDailySummaries", e, { critical: true });
    }
  },
};

export * from "./constants";
export * from "./i18n";
export * from "./utils";
export * from "./prompts";
export * from "./rag";
export * from "./recall";
export * from "./trace";
export * from "./storage";
export * from "./telegram";
export * from "./llm";
export * from "./config";
export * from "./vision";
export * from "./summary";
export * from "./curation";
export * from "./cards";
export * from "./commands";
export * from "./flow";
export * from "./queue";
export * from "./jobs";
export * from "./persona/registry";
