import {
  MEM_CURATION_MIN_NEW, MEM_MAX_FACTS_PER_RUN, MEM_MAX_FACT_CHARS, MEM_MAX_TOKENS,
  MEM_KNOWN_SHOWN, MEM_APPLY_PARALLEL, MEM_UPDATE_MIN_RATIO,
} from "./constants";
import { messagesSince, addMemory, listMemories, updateMemory } from "./storage";
import { runLLMWithHistory } from "./llm";
import { buildMemoryExtractionPrompt } from "./prompts";
import { isFallbackMessage } from "./utils";
import { t, tList, DEFAULT_LANG } from "./i18n";
import type { Ctx } from "./types";

export interface MemoryOps {
  adds: string[];
  updates: { id: number; text: string }[];
}

export interface ApplyResult { added: number; updated: number }

export interface KnownFact { id: number; text: string; source: string }

const RE_ADD    = /^add\s*:\s*(.*)$/i;

const RE_UPDATE = /^update\s+#?\[?\s*(\d+)\s*\]?\s*:\s*(.*)$/i;

const RE_OP_WORD = /^(?:delete|update|remove)\b/i;

function cleanFactLine(rawLine: string, refusalStarts: string[], refusalContains: string[]): string {

  const line = rawLine.replace(/^\s*(?:[-*•·]+|\d{1,3}[.)\]])\s*/, "").trim();
  if (!line) return "";
  if (line.endsWith(":")) return "";
  const norm = line.toLowerCase().replace(/[.!?]+$/, "").trim();

  if (refusalStarts.some(w => norm === w || norm.startsWith(w + " "))
      || refusalContains.some(w => norm.includes(w))
      || norm.includes("no facts") || ["none", "empty", "n/a"].includes(norm)) return "";
  return line.slice(0, MEM_MAX_FACT_CHARS);
}

const normKey = (s: string): string => s.trim().toLowerCase();

export function parseMemoryOps(
  out: string,
  known: KnownFact[] = [],
  lang: string = DEFAULT_LANG,
  maxAdds: number = MEM_MAX_FACTS_PER_RUN,
): MemoryOps {
  const refusalStarts = tList(lang, "mem_refusal_starts");
  const refusalContains = tList(lang, "mem_refusal_contains");
  const byId = new Map<number, KnownFact>(known.map(k => [k.id, k]));
  const seen = new Set(known.map(k => normKey(k.text)));
  const ops: MemoryOps = { adds: [], updates: [] };
  const touched = new Set<number>();

  for (const rawLine of String(out ?? "").split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;

    const m = line.match(RE_UPDATE);
    if (m) {
      const id = Number(m[1]);
      const k = byId.get(id);
      if (!k || k.source === "manual" || touched.has(id)) continue;
      const text = cleanFactLine(m[2], refusalStarts, refusalContains);
      if (!text) continue;
      const key = normKey(text);
      touched.add(id);
      if (key === normKey(k.text)) continue;
      if (seen.has(key)) continue;

      if (text.length < k.text.length * MEM_UPDATE_MIN_RATIO) continue;
      seen.add(key);
      ops.updates.push({ id, text });
      continue;
    }
    if (RE_OP_WORD.test(line)) continue;
    const addM = line.match(RE_ADD);
    const text = cleanFactLine(addM ? addM[1] : line, refusalStarts, refusalContains);
    if (!text) continue;
    const key = normKey(text);
    if (seen.has(key)) continue;
    seen.add(key);
    if (ops.adds.length >= maxAdds) continue;
    ops.adds.push(text);
  }
  return ops;
}

export function parseExtractedFacts(out: string, existing: string[] = [], lang: string = DEFAULT_LANG): string[] {
  const known = existing.map((text, i) => ({ id: -(i + 1), text, source: "auto" }));
  return parseMemoryOps(out, known, lang).adds;
}

async function eachConcurrently<T>(items: T[], fn: (x: T) => Promise<boolean>): Promise<number> {
  let n = 0;
  for (let i = 0; i < items.length; i += MEM_APPLY_PARALLEL) {
    const res = await Promise.all(items.slice(i, i + MEM_APPLY_PARALLEL).map(x => fn(x).catch(() => false)));
    n += res.filter(Boolean).length;
  }
  return n;
}
export async function applyMemoryOps(ctx: Ctx, ops: MemoryOps): Promise<ApplyResult> {
  const res: ApplyResult = { added: 0, updated: 0 };
  res.updated = await eachConcurrently(ops.updates, (u) => updateMemory(ctx, u.id, u.text));
  res.added = await eachConcurrently(ops.adds, async (text) => !!(await addMemory(ctx, text, "auto")));
  return res;
}

export async function runMemoryCuration(ctx: Ctx): Promise<void> {
  if (ctx._preview) return;
  if (!ctx.cfg.rag) return;
  try {
    const since = ctx.chatData._memUptoId || 0;
    const { items, maxId } = await messagesSince(ctx.env, ctx.chatId, since);
    if (items.length < MEM_CURATION_MIN_NEW) return;

    const userItems = items.filter(it => it.role === "user");
    if (!userItems.length) { ctx.chatData._memUptoId = maxId; ctx.chatData._dirty = true; return; }
    const all: KnownFact[] = (await listMemories(ctx.env, ctx.chatId)).map(r => ({ id: r.id, text: r.text, source: r.source }));

    const shown = all.slice(-MEM_KNOWN_SHOWN);
    const out = await runLLMWithHistory(
      ctx.cfg,
      buildMemoryExtractionPrompt(ctx.cfg.lang, shown),
      userItems,
      t(ctx.cfg.lang, "mem_extract_user_turn"),
      ctx.msg,

      { forceAppendUser: true, ctx, modelOverride: ctx.cfg.summaryModel, maxTokens: MEM_MAX_TOKENS, reasoning: !!ctx.cfg.summary_reasoning, effort: ctx.cfg.summary_reasoning_effort, kind: "curation" }
    );
    if (isFallbackMessage(out)) return;

    const ops = parseMemoryOps(out, shown, ctx.cfg.lang);
    ops.adds = dedupAgainst(ops.adds, all);
    await applyMemoryOps(ctx, ops);
    ctx.chatData._memUptoId = maxId;
    ctx.chatData._dirty = true;
  } catch (e: any) {
    console.warn("memory curation failed", { chatId: ctx.chatId, err: e?.message || e });
  }
}

function dedupAgainst(adds: string[], all: KnownFact[]): string[] {
  const seen = new Set(all.map(k => normKey(k.text)));
  return adds.filter(a => !seen.has(normKey(a)));
}
