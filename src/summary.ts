import { SUMMARY_MAX_TOKENS } from "./constants";
import { messagesSince } from "./storage";
import { runLLMWithHistory } from "./llm";
import { buildSummaryPrompt } from "./prompts";
import { isFallbackMessage, linkifySummaryTimes, appendPrevSummaryLink, sortSummaryTopics } from "./utils";
import { t } from "./i18n";
import type { Ctx } from "./types";

export async function runIncrementalSummary(
  ctx: Ctx, sinceId: number
): Promise<{ text: string; maxId: number; hadNew: boolean }> {
  const { items, maxId } = await messagesSince(ctx.env, ctx.chatId, sinceId);
  if (!items.length) {

    const cached = ctx.chatData._summary;
    return { text: cached || t(ctx.cfg.lang, "sum_nothing_new"), maxId: sinceId, hadNew: false };
  }

  if (!ctx.chatData._summary && items.length < 3) {
    return { text: t(ctx.cfg.lang, "sum_too_few"), maxId: sinceId, hadNew: false };
  }

  const digest = await runLLMWithHistory(
    ctx.cfg,
    buildSummaryPrompt(ctx, ctx.chatData._summary || undefined),
    items,
    t(ctx.cfg.lang, "sum_user_turn"),
    ctx.msg,

    { forceAppendUser: true, ctx, modelOverride: ctx.cfg.summaryModel, maxTokens: SUMMARY_MAX_TOKENS, reasoning: !!ctx.cfg.summary_reasoning, effort: ctx.cfg.summary_reasoning_effort, kind: "summary" }
  );

  if (isFallbackMessage(digest)) return { text: digest, maxId: sinceId, hadNew: false };

  const summary = sortSummaryTopics(digest, items, ctx.cfg.timezone);
  ctx.chatData._summary = summary;
  ctx.chatData._dirty = true;

  let shown = linkifySummaryTimes(summary, items, ctx.chatId, ctx.cfg.timezone);
  shown = appendPrevSummaryLink(shown, ctx.chatId, ctx.chatData._summaryMsgId || 0, t(ctx.cfg.lang, "sum_prev_link"));
  return { text: shown, maxId, hadNew: true };
}
