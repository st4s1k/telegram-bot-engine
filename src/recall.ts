import {
  RAG_CANDIDATES, RAG_RRF_K, RAG_LEX_MIN_MATCH, RAG_REWRITE_TIMEOUT_MS, RAG_REWRITE_MAX_TOKENS, RAG_REWRITE_HISTORY, RAG_REWRITE_MAX_CHARS,
} from "./constants";
import { listMemories } from "./storage";
import { ragQueryMemories, withTimeout } from "./rag";
import { runLLMWithHistory } from "./llm";
import { isFallbackMessage, tzStamp } from "./utils";
import { t } from "./i18n";
import { traceEvent } from "./trace";
import type { Ctx, Memory } from "./types";

const LEX_STOP = new Set([
  "что", "как", "где", "кто", "когда", "почему", "зачем", "какой", "какая", "какие", "каком", "есть", "был", "была", "было", "были",
  "для", "она", "они", "оно", "его", "ему", "нею", "все", "всё", "так", "уже", "нет", "или", "под", "над", "при", "про", "без", "ещё", "еще",
  "это", "эта", "эти", "этот", "тот", "том", "той", "чем", "там", "тут", "вот", "раз", "мне", "нам", "вам", "тебя", "меня", "себя", "него", "неё",
  "the", "and", "has", "had", "not", "was", "are", "for", "but", "who", "his", "her", "she", "him", "its", "did", "can", "may", "all", "any", "out",
  "now", "what", "where", "when", "why", "how", "does", "this", "that", "with", "from", "have", "you", "your",
]);

export function lexStems(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of String(text ?? "").match(/[\p{L}\p{N}]+/gu) || []) {
    if (w.length < 3) continue;
    const lw = w.toLowerCase();
    if (LEX_STOP.has(lw)) continue;
    out.add(lw.slice(0, 4));
  }
  return out;
}

export function lexicalRank(query: string, facts: Pick<Memory, "id" | "text" | "created_at">[]): number[] {
  const q = lexStems(query);
  if (!q.size || !facts.length) return [];
  const stems = facts.map(f => lexStems(f.text));
  const df = new Map<string, number>();
  for (const s of stems) for (const st of s) if (q.has(st)) df.set(st, (df.get(st) || 0) + 1);
  const need = Math.min(RAG_LEX_MIN_MATCH, q.size);
  const scored: { id: number; score: number; created_at: number }[] = [];
  facts.forEach((f, i) => {
    let matched = 0, score = 0;
    for (const st of q) if (stems[i].has(st)) { matched++; score += Math.log(1 + facts.length / (df.get(st) || 1)); }
    if (matched >= need) scored.push({ id: f.id, score, created_at: f.created_at });
  });
  scored.sort((a, b) => b.score - a.score || b.created_at - a.created_at);
  return scored.map(s => s.id);
}

export interface RecallDebug { vector?: { id: number; score: number }[]; lexical?: number[]; fused?: number[] }
export async function ragRetrieveMemories(ctx: Ctx, queryText: string, dbg?: RecallDebug): Promise<string[]> {
  if (!ctx.cfg.rag) return [];
  const q = String(queryText ?? "").trim();
  if (!q) return [];
  try {
    const topK = Math.max(1, Number.isFinite(ctx.cfg.rag_top_k) ? Math.trunc(ctx.cfg.rag_top_k) : 5);
    let facts: Memory[] = [];
    try { facts = await listMemories(ctx.env, ctx.chatId); } catch (e: any) { console.warn("recall.listMemories failed", { chatId: ctx.chatId, err: e?.message || e }); }
    const byId = new Map<number, Memory>(facts.map(f => [f.id, f]));
    const [vec, lex] = await Promise.all([
      ragQueryMemories(ctx, q, Math.max(topK, RAG_CANDIDATES)),
      Promise.resolve(lexicalRank(q, facts)),
    ]);

    const fused = new Map<number, { score: number; text: string }>();
    const add = (id: number, rank: number, text: string) => {
      const cur = fused.get(id) || { score: 0, text };
      cur.score += 1 / (RAG_RRF_K + rank + 1);
      if (!cur.text) cur.text = text;
      fused.set(id, cur);
    };
    vec.forEach((m, i) => add(m.memId, i, m.text));
    lex.forEach((id, i) => add(id, i, byId.get(id)?.text ?? ""));
    const ranked = [...fused.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, topK);
    if (dbg) { dbg.vector = vec.map(m => ({ id: m.memId, score: Math.round(m.score * 1000) / 1000 })); dbg.lexical = lex; dbg.fused = ranked.map(([id]) => id); }
    const out: string[] = [];
    for (const [id, r] of ranked) {
      const row = byId.get(id);
      const text = row?.text || r.text;
      if (!text) continue;
      const date = row && row.created_at > 0 ? "[" + tzStamp(row.created_at, ctx.cfg.timezone).slice(0, 10) + "] " : "";
      out.push(date + text);
    }
    return out;
  } catch (e: any) {
    console.warn("recall.ragRetrieveMemories failed", { chatId: ctx.chatId, err: e?.message || e });
    return [];
  }
}

export async function rewriteRecallQuery(ctx: Ctx, raw: string): Promise<string> {
  const q = String(raw ?? "").trim();
  if (!q || !ctx.cfg.ragRewrite) return q;
  const myId = ctx.msg?.message_id;
  const prior = (ctx.chatData?.history || []).filter(h => h.meta?.message_id === undefined || h.meta.message_id !== myId);
  if (!prior.length) return q;
  try {
    const out = await withTimeout(
      runLLMWithHistory(
        ctx.cfg,
        t(ctx.cfg.lang, "rag_rewrite"),
        prior.slice(-RAG_REWRITE_HISTORY),
        q,
        ctx.msg,
        { forceAppendUser: true, ctx, modelOverride: ctx.cfg.summaryModel, maxTokens: RAG_REWRITE_MAX_TOKENS, reasoning: false, effort: ctx.cfg.summary_reasoning_effort, kind: "rewrite" },
      ),
      RAG_REWRITE_TIMEOUT_MS,
    );
    if (!out || isFallbackMessage(out)) return q;
    const line = out.split("\n").map(s => s.trim()).filter(Boolean)[0] || "";
    const clean = line.replace(/^["'«»`“”]+|["'«»`“”]+$/g, "").trim().slice(0, RAG_REWRITE_MAX_CHARS);
    return clean || q;
  } catch (e: any) {
    console.warn("recall.rewriteRecallQuery failed", { chatId: ctx.chatId, err: e?.message || e });
    return q;
  }
}

export async function recallMemories(ctx: Ctx, raw: string): Promise<string[]> {
  if (!ctx.cfg.rag) return [];
  const t0 = Date.now();
  const query = await rewriteRecallQuery(ctx, raw);
  const rewriteMs = Date.now() - t0;
  const dbg: RecallDebug = {};
  const facts = await ragRetrieveMemories(ctx, query, dbg);

  ctx._recall = { raw, query, facts };
  await traceEvent(ctx, "recall", { outcome: facts.length ? "hit" : "miss", elapsedMs: Date.now() - t0, detail: { raw, query, rewriteMs, ...dbg, facts } });
  return facts;
}
