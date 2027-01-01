import { PHOTO_DELIM, MEM_MAX_FACTS_PER_RUN } from "./constants";
import { getPersona, getPersonaTexts } from "./persona/registry";
import { t, tList } from "./i18n";
import { brokenLevel } from "./utils";
import type { Ctx } from "./types";

export function assemblePrompt(instructions: string[], ctx: Ctx, memories: string[] = []): string {
  const persona_pack = getPersona();
  const lang = ctx.cfg.lang;
  const tx = getPersonaTexts(lang);
  const persona = ctx.chatData.role || tx.defaultVoice;
  const lines = [...instructions];

  if (memories.length) {
    lines.push(t(lang, "prompt_rag_intro"), ...memories.map(m => `— ${m}`));
  }
  lines.push(t(lang, "prompt_tag_instruction", ctx.cfg.timezone), tx.languageLine);

  if (persona) lines.push(t(lang, "prompt_role", persona));

  lines.push(...modeLines(ctx));
  return lines.filter(Boolean).join("\n");
}

export function modeLines(ctx: Ctx): string[] {
  const p = getPersona();
  const lines = [...(p.buildPromptLines ? p.buildPromptLines(ctx) : [])];
  const broken = brokenLevel(ctx.chatData.config);
  if (broken) lines.push(tList(ctx.cfg.lang, "broken_prompt")[broken] || "");
  return lines.filter(Boolean);
}

export function modeSignature(ctx: Ctx): string {
  const s = modeLines(ctx).join("\n");
  if (!s) return "";
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return "m" + h.toString(36);
}

export function buildDefaultPrompt(ctx: Ctx, memories: string[] = []): string {
  return assemblePrompt([t(ctx.cfg.lang, "prompt_default")], ctx, memories);
}

export function buildReplyPrompt(orig: string, ctx: Ctx, memories: string[] = []): string {
  return assemblePrompt([t(ctx.cfg.lang, "prompt_reply", orig)], ctx, memories);
}
export function buildVisionPrompt(ctx: Ctx): string {
  return assemblePrompt([t(ctx.cfg.lang, "prompt_vision", PHOTO_DELIM)], ctx);
}

export function buildPhotoFromCachePrompt(desc: string, ctx: Ctx): string {
  return assemblePrompt([t(ctx.cfg.lang, "prompt_photo_cache", desc)], ctx);
}

const knownFactLines = (known: { id: number; text: string }[]): string[] => known.map(k => `[${k.id}] ${k.text}`);

export function buildMemoryExtractionPrompt(lang: string, known: { id: number; text: string }[] = []): string {
  const lines = [t(lang, "mem_extract", MEM_MAX_FACTS_PER_RUN)];
  if (known.length) {

    lines.push(t(lang, "mem_extract_known"), ...knownFactLines(known));
  }
  return lines.join("\n");
}

export function buildSummaryPrompt(ctx: Ctx, prevSummary?: string): string {
  const lang = ctx.cfg.lang;
  const lines = [t(lang, "prompt_summary")];
  if (prevSummary) {
    lines.push(t(lang, "prompt_summary_prev", prevSummary));
  }
  return assemblePrompt(lines, ctx);
}
