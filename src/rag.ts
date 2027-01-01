import { RAG_EMBED_MODEL, RAG_MAX_EMBED_CHARS, RAG_META_TEXT_CAP, RAG_TIMEOUT_MS, RAG_REINDEX_BATCH } from "./constants";
import type { Ctx, Env } from "./types";

export function memVectorId(chatId: number | string, memId: number | string): string {
  return `m${chatId}:${memId}`;
}
export function memNamespace(chatId: number | string): string {
  return `mem:${chatId}`;
}

export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guarded: Promise<T | null> = Promise.resolve(p).catch(() => null);
  const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ms); });
  return Promise.race([guarded, timeout]).finally(() => clearTimeout(timer));
}

export async function embedTexts(env: Env, texts: string[]): Promise<number[][] | null> {
  if (!env.AI || !texts.length) return null;
  try {
    const input = texts.map(t => String(t ?? "").slice(0, RAG_MAX_EMBED_CHARS));
    const res = await withTimeout(
      env.AI.run(RAG_EMBED_MODEL, { text: input }) as Promise<{ data?: number[][] }>,
      RAG_TIMEOUT_MS,
    );
    const data = res?.data;
    if (!Array.isArray(data) || data.length !== input.length) return null;
    return data;
  } catch (e: any) {
    console.warn("rag.embedTexts failed", { err: e?.message || e });
    return null;
  }
}

export async function ragUpsertMemory(ctx: Ctx, mem: { id: number; text: string; source: string }): Promise<void> {
  if (!ctx.env.VECTORIZE || !ctx.env.AI || !mem.text) return;
  try {
    const vectors = await embedTexts(ctx.env, [mem.text]);
    if (!vectors) return;
    await withTimeout(ctx.env.VECTORIZE.upsert([{
      id: memVectorId(ctx.chatId, mem.id),
      values: vectors[0],
      namespace: memNamespace(ctx.chatId),
      metadata: {
        chat_id: String(ctx.chatId),
        mem_id: mem.id,
        text: String(mem.text).slice(0, RAG_META_TEXT_CAP),
        source: mem.source,
      },
    }]), RAG_TIMEOUT_MS);
  } catch (e: any) {
    console.warn("rag.ragUpsertMemory failed", { chatId: ctx.chatId, err: e?.message || e });
  }
}

export async function ragReindexMemories(ctx: Ctx, facts: { id: number; text: string; source: string }[]): Promise<{ total: number; done: number }> {
  const total = facts.length;
  if (!ctx.env.VECTORIZE || !ctx.env.AI || !total) return { total, done: 0 };
  let done = 0;
  for (let i = 0; i < total; i += RAG_REINDEX_BATCH) {
    const batch = facts.slice(i, i + RAG_REINDEX_BATCH);
    try {
      const vectors = await embedTexts(ctx.env, batch.map(f => f.text));
      if (!vectors) continue;
      const res = await withTimeout(ctx.env.VECTORIZE.upsert(batch.map((f, j) => ({
        id: memVectorId(ctx.chatId, f.id),
        values: vectors[j],
        namespace: memNamespace(ctx.chatId),
        metadata: { chat_id: String(ctx.chatId), mem_id: f.id, text: String(f.text).slice(0, RAG_META_TEXT_CAP), source: f.source },
      }))), RAG_TIMEOUT_MS);
      if (res) done += batch.length;
    } catch (e: any) {
      console.warn("rag.ragReindexMemories batch failed", { chatId: ctx.chatId, from: i, err: e?.message || e });
    }
  }
  return { total, done };
}

export async function ragDeleteIds(ctx: Ctx, vectorIds: string[]): Promise<void> {
  if (!ctx.env.VECTORIZE || !vectorIds.length) return;
  try {
    await withTimeout(ctx.env.VECTORIZE.deleteByIds(vectorIds), RAG_TIMEOUT_MS);
  } catch (e: any) {
    console.warn("rag.ragDeleteIds failed", { chatId: ctx.chatId, err: e?.message || e });
  }
}

export async function deleteChatMemoryVectors(ctx: Ctx, memIds: number[]): Promise<void> {
  if (!memIds.length) return;
  await ragDeleteIds(ctx, memIds.map(id => memVectorId(ctx.chatId, id)));
}

export async function ragDeleteIdsEnv(env: Env, vectorIds: string[]): Promise<void> {
  if (!env.VECTORIZE || !vectorIds.length) return;
  try {
    await withTimeout(env.VECTORIZE.deleteByIds(vectorIds), RAG_TIMEOUT_MS);
  } catch (e: any) {
    console.warn("rag.ragDeleteIdsEnv failed", { err: e?.message || e });
  }
}

interface MemMeta { mem_id?: number; text?: string; source?: string }

export interface MemMatch { memId: number; text: string; score: number }

export async function ragQueryMemories(ctx: Ctx, queryText: string, topK: number): Promise<MemMatch[]> {
  if (!ctx.cfg.rag || !ctx.env.VECTORIZE || !ctx.env.AI) return [];
  const q = String(queryText ?? "").trim();
  if (!q) return [];
  try {
    const vecs = await embedTexts(ctx.env, [q]);
    if (!vecs) return [];
    const k = Math.min(50, Math.max(1, Math.trunc(topK) || 1));
    const res = await withTimeout(
      ctx.env.VECTORIZE.query(vecs[0], { topK: k, namespace: memNamespace(ctx.chatId), returnMetadata: "all" }),
      RAG_TIMEOUT_MS,
    );
    const matches = res?.matches || [];
    const minScore = Number.isFinite(ctx.cfg.rag_min_score) ? ctx.cfg.rag_min_score : 0.45;
    const out: MemMatch[] = [];
    for (const m of matches) {
      if (typeof m.score !== "number" || m.score < minScore) continue;
      const md = m.metadata as unknown as MemMeta | undefined;
      if (!md || typeof md.text !== "string" || !md.text) continue;

      const fromId = Number(String(m.id).split(":")[1]);
      const memId = Number.isFinite(md.mem_id) ? Number(md.mem_id) : (Number.isFinite(fromId) && fromId > 0 ? fromId : -(out.length + 1));
      out.push({ memId, text: md.text, score: m.score });
    }
    return out;
  } catch (e: any) {
    console.warn("rag.ragQueryMemories failed", { chatId: ctx.chatId, err: e?.message || e });
    return [];
  }
}
