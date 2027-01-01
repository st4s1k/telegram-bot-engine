import {
  makeCtx, shouldAnswer, parseCommandAndArg, chatTitleFromMsg, buildUserItem, visualLabel,
  lastToken, pickOne, getReplyText, tzParts, chatAliases, messageMentionsBot, unknownCommandName,
  stripBotAddressing,
} from "./utils";
import { getChatData, flushChatData, updateHistoryMessage, appendHistory, parseJson, purgeExpiredData } from "./storage";
import { getGlobalConfig, mergeConfig } from "./config";
import { sendAndStore, withTyping, reportError, editTelegramMessage, answerCallbackQuery, deleteTelegramMessage } from "./telegram";
import { enqueueJob, queueBound } from "./queue";
import { runLLMWithHistory } from "./llm";
import { buildReplyPrompt, buildDefaultPrompt } from "./prompts";
import { isCommand, tryCommand, TECH_COMMANDS } from "./commands";
import { handleCardCallback } from "./cards";
import { t, tList } from "./i18n";
import { runIncrementalSummary } from "./summary";
import { runMemoryCuration } from "./curation";
import { getPersonaQuickReplies, getPersonaThrows } from "./persona/registry";
import { handlePhotoMessage } from "./vision";
import { recallMemories } from "./recall";
import { startTrace, traceEvent, purgeTraces } from "./trace";
import type { Trace } from "./trace";
import { TRACE_DAYS } from "./constants";
import type { BotConfig, Ctx, Env, TgCallbackQuery, TgMessage } from "./types";

export async function handleTelegramMessage(msg: TgMessage, env: Env, isEdit: boolean = false, trace?: Trace): Promise<void> {
  const globalCfg = getGlobalConfig(env);
  const chatData = await getChatData(msg.chat.id, env);

  if (chatData._loadFailed) await reportError(env, "getChatData", new Error("D1 read failed — replying on defaults, not persisting state"), { critical: true });
  const effectiveCfg = mergeConfig(globalCfg, chatData.config);

  const ctx = makeCtx(msg, env, effectiveCfg, chatData);
  ctx._trace = trace || startTrace();

  const title = chatTitleFromMsg(msg);
  if (title && title !== ctx.chatData._name) {
    ctx.chatData._name = title;
    ctx.chatData._dirty = true;
  }

  try {

    if (isEdit) {
      await traceEvent(ctx, "route", { kind: "edit" });
      await updateHistoryMessage(ctx, msg);
      return;
    }

    const mode = parseCommandAndArg(ctx.textRaw, ctx.cfg);

    if (ctx.hasVisual && !isCommand(mode.type)) {
      await traceEvent(ctx, "route", { kind: "photo", detail: { visual: ctx.visualKind } });
      await handlePhotoMessage(ctx);
      return;
    }

    if (mode.type === "retry") {
      await traceEvent(ctx, "route", { kind: "retry" });
      await handleRetry(ctx);
      return;
    }

    const unknownCmd = !isCommand(mode.type) ? unknownCommandName(ctx.textRaw, ctx.cfg) : null;
    const unknownCmdAddressed = !!unknownCmd
      && (ctx.msg.chat?.type === "private" || messageMentionsBot(ctx.textRaw, ctx.msg, ctx.cfg));

    const ownVisual = ctx.hasVisual && !ctx.photoFromReply;
    const logged = ownVisual ? `[${visualLabel(ctx)}] ${ctx.textRaw}`.trim() : ctx.textRaw;
    if (!TECH_COMMANDS.has(mode.type) && !unknownCmdAddressed) {
      await appendHistory(ctx, [buildUserItem(msg, logged, chatAliases(ctx))]);
    }

    if (ctx.chatData.paused && !isCommand(mode.type)) { await traceEvent(ctx, "route", { kind: "paused", outcome: "silent" }); return; }

    if (!ctx.chatData.paused && ctx.cfg.random && await tryQuickReply(ctx)) { await traceEvent(ctx, "route", { kind: "quick_reply" }); return; }
    if (isCommand(mode.type)) await traceEvent(ctx, "route", { kind: "command:" + mode.type });
    if (await tryCommand(mode, ctx)) return;

    if (unknownCmdAddressed) {
      await traceEvent(ctx, "route", { kind: "unknown_command", detail: { cmd: unknownCmd } });
      await sendAndStore(ctx, t(ctx.cfg.lang, "cmd_unknown", "/" + unknownCmd), { skipHistory: true });
      return;
    }
    await handleChatMessage(ctx);
  } finally {

    if (ctx.chatData._dirty && !ctx.chatData._loadFailed) {
      try {
        await flushChatData(ctx.chatId, ctx.env, ctx.chatData);
      } catch (e: any) {

        await reportError(ctx.env, "flushChatData", e, { critical: true });
      }
    }
  }
}

async function handleRetry(ctx: Ctx): Promise<void> {
  const lang = ctx.cfg.lang;
  const lastUser = [...(ctx.chatData.history || [])].reverse().find((m) => m.role === "user");
  const rmode = lastUser ? parseCommandAndArg(lastUser.content, ctx.cfg) : null;
  if (!lastUser || !rmode || rmode.type === "retry") {
    await sendAndStore(ctx, t(lang, "retry_nothing"), { skipHistory: true });
    return;
  }
  const rmsg: TgMessage = { ...ctx.msg, text: lastUser.content, message_id: lastUser.meta?.message_id ?? ctx.msg.message_id };
  const rctx = makeCtx(rmsg, ctx.env, ctx.cfg, ctx.chatData);

  if (!TECH_COMMANDS.has(rmode.type)) await appendHistory(rctx, [buildUserItem(rmsg, lastUser.content, chatAliases(rctx))]);
  if (rctx.chatData.paused && !isCommand(rmode.type)) return;
  if (!rctx.chatData.paused && rctx.cfg.random && await tryQuickReply(rctx)) return;
  if (await tryCommand(rmode, rctx)) return;

  await handleChatMessage(rctx, { force: true });
}

export async function tryQuickReply(ctx: Ctx): Promise<boolean> {
  for (const r of getPersonaQuickReplies()) {
    if (!ctx.cfg[r.cfgFlag]) continue;
    if (r.test) {
      if (r.test(ctx.textLower) && (!r.probKey || Math.random() < Number(ctx.cfg[r.probKey]))) {
        await sendAndStore(ctx, pickOne(r.responses ? tList(ctx.cfg.lang, r.responses) : []));
        return true;
      }
    } else if (r.tokenTable) {
      const key = r.tokenTable[lastToken(ctx.textRaw)];
      if (key) {
        await sendAndStore(ctx, pickOne(tList(ctx.cfg.lang, key)));
        return true;
      }
    }
  }
  return false;
}

const ENGINE_RANDOM_HANDLERS: Record<string, (ctx: Ctx, memories?: string[]) => Promise<string>> = {
  default: (ctx, memories = []) => {
    const reply = getReplyText(ctx.msg);
    const prompt = reply
      ? buildReplyPrompt(reply, ctx, memories)
      : buildDefaultPrompt(ctx, memories);
    return runLLMWithHistory(ctx.cfg, prompt, ctx.chatData.history, ctx.textRaw, ctx.msg, { ctx });
  },
};

export const RANDOM_HANDLERS: Record<string, (ctx: Ctx, memories?: string[]) => Promise<string>> = {
  ...ENGINE_RANDOM_HANDLERS,
  ...Object.fromEntries(getPersonaThrows().map((t) => [t.name, t.handler])),
};

export async function handleChatMessage(ctx: Ctx, opts: { force?: boolean } = {}): Promise<void> {

  const decision = opts.force ? { answer: true, reason: "addressed" } : shouldAnswer(ctx.textRaw, ctx.msg, ctx.cfg);
  if (!decision.answer) { await traceEvent(ctx, "route", { kind: "chat", outcome: "silent", detail: { reason: decision.reason } }); return; }

  const isReply = !!getReplyText(ctx.msg);
  const kind = (decision.reason === "random" && !isReply)
    ? pickRandomRandomKind(ctx.cfg)
    : "default";
  const handler = RANDOM_HANDLERS[kind] || RANDOM_HANDLERS.default;
  await traceEvent(ctx, "route", { kind: "chat:" + kind, outcome: "answer", detail: { reason: decision.reason, force: !!opts.force } });

  const ragQuery = (kind === "default" && ctx.cfg.rag) ? stripBotAddressing(ctx.textRaw || "", ctx.cfg) : "";
  const memories = ragQuery.length >= 4 ? await recallMemories(ctx, ragQuery) : [];

  await withTyping(ctx, async () => {
    const out = await handler(ctx, memories);
    await sendAndStore(ctx, out);
  });

}

export async function runDailySummaries(env: Env, scheduledTimeMs: number): Promise<void> {
  const globalCfg = getGlobalConfig(env);
  if (tzParts(scheduledTimeMs, globalCfg.timezone).hour !== 8) return;

  try {
    const gone = await purgeTraces(env, scheduledTimeMs - TRACE_DAYS * 86400_000);
    if (gone) console.log(JSON.stringify({ trace: "purged", days: TRACE_DAYS, rows: gone }));
  } catch (e: any) {
    await reportError(env, "purgeTraces", e);
  }

  if (globalCfg.retentionDays > 0) {
    try {
      const cutoff = scheduledTimeMs - globalCfg.retentionDays * 86400_000;
      const purged = await purgeExpiredData(env, cutoff);
      if (purged.messages || purged.memories) {
        console.log(JSON.stringify({ retention: "purged", days: globalCfg.retentionDays, ...purged }));
      }
    } catch (e: any) {
      await reportError(env, "purgeExpiredData", e);
    }
  }

  const rows = ((await env.DB.prepare("SELECT chat_id, config FROM chats").all())?.results as any[]) || [];
  const day = tzParts(scheduledTimeMs, globalCfg.timezone).day;
  for (const row of rows) {
    const conf = parseJson<Record<string, unknown>>(row.config, {});
    if (conf?.daily_summary !== true && conf?.rag !== true) continue;

    const chatId = String(row.chat_id);
    if (queueBound(env)) {
      const phase = conf?.rag === true ? "curation" : "summary";
      const ok = await enqueueJob(env, {
        t: "cron", id: `cron-${day}-${chatId}-${phase}`, phase, chatId, scheduledTimeMs, day,
      });
      if (ok) continue;
    }
    try {
      await runDailyChatPhase(env, chatId, scheduledTimeMs, "both");
    } catch (e: any) {

      await reportError(env, "runDailySummaries[chat]", e);
    }
  }
}

export async function runDailyChatPhase(
  env: Env, chatId: string | number, scheduledTimeMs: number, phase: "curation" | "summary" | "both",
): Promise<void> {
  const globalCfg = getGlobalConfig(env);
  const chatData = await getChatData(chatId, env);
  const eff = mergeConfig(globalCfg, chatData.config);

  const syntheticMsg: TgMessage = {
    message_id: 0,
    chat: { id: Number(chatId), type: "group" },
    from: { id: eff.botId ?? 0, first_name: eff.botName, username: eff.botUsername },
  };
  const ctx = makeCtx(syntheticMsg, env, eff, chatData);
  const day = tzParts(scheduledTimeMs, eff.timezone).day;
  ctx._trace = startTrace("cron-" + day + "-" + chatId);

  const doCuration = phase === "curation" || phase === "both";
  const doSummary = phase === "summary" || phase === "both";

  if (doCuration) {

    await runMemoryCuration(ctx);
    await traceEvent(ctx, "cron", { kind: "curation", outcome: ctx.cfg.rag ? "ran" : "off" });
    if (ctx.chatData._dirty && !ctx.chatData._loadFailed) {
      await flushChatData(chatId, env, ctx.chatData);
      ctx.chatData._dirty = false;
    }
    if (phase === "curation" && ctx.cfg.daily_summary && queueBound(env)) {
      const ok = await enqueueJob(env, {
        t: "cron", id: `cron-${day}-${chatId}-summary`, phase: "summary",
        chatId: String(chatId), scheduledTimeMs, day,
      });
      if (!ok) throw new Error("cron summary enqueue failed for " + chatId);
    }
  }

  if (doSummary && ctx.cfg.daily_summary) {

    const { text, maxId, hadNew } = await runIncrementalSummary(ctx, ctx.chatData._dailyUptoId || 0);
    await traceEvent(ctx, "cron", { kind: "summary", outcome: hadNew ? "sent" : "none", detail: { len: text ? String(text).length : 0 } });
    if (hadNew) {
      ctx.chatData._dailyUptoId = maxId;
      ctx.chatData._dirty = true;
      const res = await sendAndStore(ctx, text, { skipHistory: true });

      if (res?.result?.message_id) ctx.chatData._summaryMsgId = res.result.message_id;
    }
  }
  if (ctx.chatData._dirty && !ctx.chatData._loadFailed) await flushChatData(chatId, env, ctx.chatData);
}

export function pickRandomRandomKind(cfg: BotConfig): string {
  const r = Math.random();
  let acc = 0;
  for (const t of getPersonaThrows()) {
    acc += (cfg[t.cfgFlag] ? Number(cfg[t.probKey]) : 0);
    if (r < acc) return t.name;
  }
  return "default";
}

export async function handleCallbackQuery(cq: TgCallbackQuery, env: Env, trace?: Trace): Promise<void> {
  const token = env.TELEGRAM_BOT_TOKEN;
  const m = cq.message;
  if (!m?.chat) { await answerCallbackQuery(token, cq.id); return; }
  const chatData = await getChatData(m.chat.id, env);
  const msg: TgMessage = { chat: m.chat, from: cq.from, message_id: m.message_id, text: "" };
  const ctx = makeCtx(msg, env, mergeConfig(getGlobalConfig(env), chatData.config), chatData);
  ctx._trace = trace || startTrace();
  try {
    const data = String(cq.data || "");
    const res = await handleCardCallback(ctx, data);
    if (res.close) await deleteTelegramMessage(token, m.chat.id, m.message_id);
    else if (res.card) await editTelegramMessage(token, m.chat.id, m.message_id, res.card.text, res.card.markup);
    await answerCallbackQuery(token, cq.id, res.toast);
    await traceEvent(ctx, "route", { kind: "button", outcome: res.close ? "close" : res.card ? "edit" : "toast", detail: { data } });
  } finally {
    if (ctx.chatData._dirty && !ctx.chatData._loadFailed) {
      try {
        await flushChatData(ctx.chatId, ctx.env, ctx.chatData);
      } catch (e: any) {
        await reportError(ctx.env, "flushChatData", e, { critical: true });
      }
    }
  }
}
