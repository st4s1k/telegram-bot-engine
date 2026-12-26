/* ================= PROMPTS ================= */
// System-prompt assembly: instruction lines + persona voice (role) + persona extra lines (hook).
// Engine instruction strings are localized via t(cfg.lang, …); the persona supplies its own texts
// (languageLine, defaultVoice, prompt-line hook) per its own locales.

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
  // Long-term memory (RAG): semantically surfaced fragments of old conversation — reference
  // context, NOT new messages. They go between the instructions and the housekeeping note about tags.
  if (memories.length) {
    lines.push(t(lang, "prompt_rag_intro"), ...memories.map(m => `— ${m}`));
  }
  lines.push(t(lang, "prompt_tag_instruction", ctx.cfg.timezone), tx.languageLine);
  // YOUR ROLE — only if there is a voice (chat role or persona.defaultVoice); without a persona (NEUTRAL,
  // defaultVoice="") the line is not needed — otherwise the prompt would get the junk `YOUR ROLE: ""`.
  if (persona) lines.push(t(lang, "prompt_role", persona));
  // The chat's mode (the pack's state flavor + the "broken" joke) — deliberately LAST: the closing lines weigh
  // most, so a state isn't drowned by command instructions.
  lines.push(...modeLines(ctx));
  return lines.filter(Boolean).join("\n");
}

// The chat's current MODE as prompt lines: the pack's own state flavor (buildPromptLines — e.g. a mood level;
// the engine doesn't know the semantics) + the "broken" line of the /model joke button (per level, i18n).
export function modeLines(ctx: Ctx): string[] {
  const p = getPersona();
  const lines = [...(p.buildPromptLines ? p.buildPromptLines(ctx) : [])];
  const broken = brokenLevel(ctx.chatData.config);
  if (broken) lines.push(tList(ctx.cfg.lang, "broken_prompt")[broken] || "");
  return lines.filter(Boolean);
}

// A short stable tag of the mode ("" = the normal one). sendAndStore stamps it on every reply said in a mode
// (meta.mode) and toLLMMessages hides a reply from ANOTHER mode — otherwise the model keeps imitating it: after
// resetting a high persona state level to 0, the model kept mimicking its prior elevated-state history even with no state line in the prompt.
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
// Persona prompts live in the persona pack (src/persona/<pack>/prompts.ts).
export function buildReplyPrompt(orig: string, ctx: Ctx, memories: string[] = []): string {
  return assemblePrompt([t(ctx.cfg.lang, "prompt_reply", orig)], ctx, memories);
}
export function buildVisionPrompt(ctx: Ctx): string {
  return assemblePrompt([t(ctx.cfg.lang, "prompt_vision", PHOTO_DELIM)], ctx);
}
// Reply based on an ALREADY known image description (without re-sending the image).
export function buildPhotoFromCachePrompt(desc: string, ctx: Ctx): string {
  return assemblePrompt([t(ctx.cfg.lang, "prompt_photo_cache", desc)], ctx);
}

// Fact-extraction prompt for long-term memory. NEUTRAL (no persona) — passed to
// runLLMWithHistory as the system prompt directly (not via assemblePrompt). Language — from cfg.lang.
// Known facts are shown as `[id] text` so the model can reference them in UPDATE ops (there is no DELETE).
const knownFactLines = (known: { id: number; text: string }[]): string[] => known.map(k => `[${k.id}] ${k.text}`);

export function buildMemoryExtractionPrompt(lang: string, known: { id: number; text: string }[] = []): string {
  const lines = [t(lang, "mem_extract", MEM_MAX_FACTS_PER_RUN)];
  if (known.length) {
    // The caller passes only the RECENT facts (bounds prompt tokens); ADD dedup still runs against
    // the FULL existing set in curation.
    lines.push(t(lang, "mem_extract_known"), ...knownFactLines(known));
  }
  return lines.join("\n");
}


// Short summary of NEW chat messages (incremental). prevSummary — the previous summary,
// supplied as "already known — do not repeat" (the novelty boundary is set by messages.id above).
export function buildSummaryPrompt(ctx: Ctx, prevSummary?: string): string {
  const lang = ctx.cfg.lang;
  const lines = [t(lang, "prompt_summary")];
  if (prevSummary) {
    lines.push(t(lang, "prompt_summary_prev", prevSummary));
  }
  return assemblePrompt(lines, ctx);
}
