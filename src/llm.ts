/* ================= LLM ================= */
// Requests to OpenRouter: always streaming SSE, two timers (overall cap + idle),
// cost deduction from the final usage chunk, graceful degradation to fallbacks.

import {
  GETFILE_TIMEOUT_MS, LLM_IDLE_TIMEOUT_MS, LLM_IDLE_TIMEOUT_LONG_MS, LLM_TIMEOUT_MS,
  LLM_TIMEOUT_SUMMARY_MS, LLM_TIMEOUT_REWRITE_MS, LLM_REASONING_RETRY_MIN_TOKENS,
  LLM_REASONING_TOKEN_RESERVE,
  EFFORT_SCALE, MODEL_META_TTL_MS, MODEL_META_FAIL_TTL_MS, MODEL_META_TIMEOUT_MS,
} from "./constants";
import { newReqId, formatWithMeta, getUserMeta } from "./utils";
import { modeSignature } from "./prompts";
import { traceLLM } from "./trace";
import { addSpend } from "./storage";
import { getPersonaTexts } from "./persona/registry";
import { t } from "./i18n";
import type { BotConfig, Ctx, HistoryItem, LLMMessage, TgMessage } from "./types";

// Requests the model's price and modalities from OpenRouter (GET /model/<author>/<slug>).
// Returns a string to show in /model, or "" on error. We strip a leading tilde from the id.
export async function fetchModelPrice(cfg: BotConfig, modelId: string): Promise<string> {
  const id = String(modelId || "").replace(/^~/, "");
  if (!id) return "";
  try {
    // Model ids look like author/slug — the slash is a path separator, so it must not be encoded.
    // We encode only the individual segments in case of unusual characters.
    const pathId = id.split("/").map(encodeURIComponent).join("/");
    const headers: Record<string, string> = {};
    if (cfg.openrouterApiKey) headers.Authorization = "Bearer " + cfg.openrouterApiKey;
    // IMPORTANT: a single model uses the /model/ endpoint (singular), not /models/.
    const res = await fetch(cfg.openrouterHost + "/model/" + pathId, {
      headers,
      signal: AbortSignal.timeout(GETFILE_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.warn("openrouter model price http", { status: res.status, id });
      return "";
    }
    const rawText = await res.text();
    let json: any = null;
    try { json = JSON.parse(rawText); } catch { /* not json */ }
    const d = json?.data;
    const p = d?.pricing;
    if (!p) {
      // Diagnostics: show what the endpoint actually returned (first 400 characters).
      console.warn("openrouter model price: no pricing", { id, body: rawText.slice(0, 400) });
      return "";
    }

    // Prices are in $/token (strings). We convert them to $/million tokens for readability.
    // IMPORTANT: empty/missing field (null/undefined/"") means "no data", NOT zero. Previously
    // Number(null)===0 and Number("")===0 → a missing price was shown as "free".
    const perM = (v: unknown): number | null => {
      if (v === null || v === undefined || v === "") return null;
      const n = Number(v);
      return Number.isFinite(n) ? n * 1_000_000 : null;
    };
    const inp = perM(p.prompt);
    const out = perM(p.completion);
    const img = Number(p.image);
    // null → "no data", a real 0 → "free", >0 → the amount.
    const fmtM = (n: number | null): string =>
      n === null ? t(cfg.lang, "price_nodata") : n === 0 ? t(cfg.lang, "price_free") : `$${n.toFixed(2)}${t(cfg.lang, "price_per_mil")}`;

    const lines: string[] = [];
    // Whether the model can see images (based on its input modalities).
    const modal = d?.architecture?.input_modalities;
    if (Array.isArray(modal)) {
      lines.push(t(cfg.lang, "price_sees_photo", modal.includes("image") ? t(cfg.lang, "adm_yes") : t(cfg.lang, "adm_no")));
    }
    let price = t(cfg.lang, "price_line", fmtM(inp), fmtM(out));
    if (Number.isFinite(img) && img > 0) price += t(cfg.lang, "price_image", img.toFixed(4));
    lines.push(price);
    return lines.join("\n");
  } catch (e: any) {
    console.warn("openrouter model price error", { err: e?.message || e });
    return "";
  }
}

// Requests the balance from OpenRouter to show in /model. On any error — a soft placeholder.
// If a management key is set (env OPENROUTER_PROVISIONING_KEY) — we get the full account
// balance via /credits (total topped up / spent / remaining). Otherwise we fall back
// to /key (only "spent" for the current API key).
export async function fetchOpenRouterUsage(cfg: BotConfig): Promise<string> {
  const fmt = (n: unknown): string => `$${Number(n).toFixed(2)}`;

  // 1) Full account balance via the management key.
  if (cfg.openrouterProvisioningKey) {
    try {
      const res = await fetch(cfg.openrouterHost + "/credits", {
        headers: { Authorization: "Bearer " + cfg.openrouterProvisioningKey },
        signal: AbortSignal.timeout(GETFILE_TIMEOUT_MS),
      });
      if (res.ok) {
        const json: any = await res.json().catch(() => null);
        const d = json?.data;
        if (d) {
          const total = Number(d.total_credits) || 0; // total topped up, $
          const used = Number(d.total_usage) || 0;    // total spent, $
          const left = Math.max(0, total - used);
          return t(cfg.lang, "bal_spent_of", fmt(used), fmt(total), fmt(left));
        }
      } else {
        console.warn("openrouter /credits failed", { status: res.status });
      }
      // if /credits did not work — fall back to /key below
    } catch (e: any) {
      console.warn("openrouter /credits error", { err: e?.message || e });
    }
  }

  // 2) Fallback: usage for the current API key.
  if (!cfg.openrouterApiKey) return t(cfg.lang, "bal_no_key");
  try {
    const res = await fetch(cfg.openrouterHost + "/key", {
      headers: { Authorization: "Bearer " + cfg.openrouterApiKey },
      signal: AbortSignal.timeout(GETFILE_TIMEOUT_MS),
    });
    if (!res.ok) return t(cfg.lang, "bal_http_err", res.status);
    const json: any = await res.json().catch(() => null);
    const d = json?.data;
    if (!d) return t(cfg.lang, "bal_nodata");

    const usage = Number(d.usage) || 0;
    const limit = d.limit;
    if (limit === null || limit === undefined) {
      return t(cfg.lang, "bal_spent_only", fmt(usage));
    }
    const left = Math.max(0, limit - usage);
    return t(cfg.lang, "bal_spent_of", fmt(usage), fmt(limit), fmt(left));
  } catch (e: any) {
    console.warn("openrouter usage error", { err: e?.message || e });
    return t(cfg.lang, "bal_fetch_err");
  }
}

// An HTTP header value must be ASCII. Non-ASCII characters (e.g. a Cyrillic X-Title)
// are percent-encoded so that fetch does not fail/complain.
export function asciiHeader(v: string): string {
  const s = String(v || "");
  // eslint-disable-next-line no-control-regex
  return /^[\x00-\x7F]*$/.test(s) ? s : encodeURIComponent(s);
}

/* ---------- reasoning: what a model can do ---------- */
// OpenRouter describes each model's thinking in GET /model/<id> → data.reasoning: whether it can be switched
// off (`mandatory`), which effort levels it takes (`supported_efforts`, a subset of EFFORT_SCALE) and its default.
// Levels differ per model (z-ai/glm-5.4: low/high/max; google/gemini-4-hydrogen: low/medium/high/xhigh), so the
// chat's chosen level is snapped to the nearest one the model has, and a model that can't stop thinking never
// gets `enabled:false` (that only bought a 400 + a retry on every call). Unknown model / failed lookup → null:
// the request goes out as configured and the 400 retry below still covers "mandatory".
export interface ReasoningMeta { mandatory: boolean; efforts: string[]; defaultEffort: string }
const reasoningMetaMemo = new Map<string, { until: number; meta: ReasoningMeta | null }>();
export function _resetReasoningMetaMemo(): void { reasoningMetaMemo.clear(); }

export async function getReasoningMeta(cfg: BotConfig, modelId: string): Promise<ReasoningMeta | null> {
  const id = String(modelId || "").replace(/^~/, "");
  if (!id) return null;
  const hit = reasoningMetaMemo.get(id);
  if (hit && hit.until > Date.now()) return hit.meta;
  let meta: ReasoningMeta | null = null;
  let ok = false;
  try {
    const pathId = id.split("/").map(encodeURIComponent).join("/");
    const headers: Record<string, string> = {};
    if (cfg.openrouterApiKey) headers.Authorization = "Bearer " + cfg.openrouterApiKey;
    const res = await fetch(cfg.openrouterHost + "/model/" + pathId, { headers, signal: AbortSignal.timeout(MODEL_META_TIMEOUT_MS) });
    if (res.ok) {
      ok = true;
      const r = ((await res.json().catch(() => null)) as any)?.data?.reasoning;
      if (r && typeof r === "object") {
        meta = {
          mandatory: !!r.mandatory,
          efforts: (Array.isArray(r.supported_efforts) ? r.supported_efforts : []).map(String)
            .filter((e: string) => EFFORT_SCALE.includes(e))
            .sort((a: string, b: string) => EFFORT_SCALE.indexOf(a) - EFFORT_SCALE.indexOf(b)),
          defaultEffort: String(r.default_effort || ""),
        };
      }
    }
  } catch { /* unknown → as configured */ }
  reasoningMetaMemo.set(id, { until: Date.now() + (ok ? MODEL_META_TTL_MS : MODEL_META_FAIL_TTL_MS), meta });
  return meta;
}

// The levels a model takes, without "none" (that is our `off`), weakest first.
export const effortLevels = (meta: ReasoningMeta | null): string[] => (meta?.efforts || []).filter(e => e !== "none");

// The model's level closest to `want` (a tie → the weaker one); `want` itself when the model has it or its list is unknown.
export function snapEffort(want: string, meta: ReasoningMeta | null): string {
  const levels = effortLevels(meta);
  if (!want || !levels.length || levels.includes(want)) return want;
  const wi = EFFORT_SCALE.indexOf(want);
  let best = levels[0];
  for (const e of levels) if (Math.abs(EFFORT_SCALE.indexOf(e) - wi) < Math.abs(EFFORT_SCALE.indexOf(best) - wi)) best = e;
  return best;
}

// What goes into the request's `reasoning` for this call: the chat's switch + level, fitted to the model.
//  - on: hidden thinking, at the chosen level snapped to the model's nearest ("" = the model's default);
//  - off: `enabled:false` — unless the model can't stop thinking (or this IS the retry after it said so):
//    then the weakest level it has (low when unknown), still hidden. `effort` is the level actually sent.
export interface ReasoningPlan { reasoning: Record<string, unknown>; thinking: boolean; effort: string; forced: boolean }
export function planReasoning(meta: ReasoningMeta | null, on: boolean, want: string, mandatoryRetry = false): ReasoningPlan {
  if (mandatoryRetry || (!on && meta?.mandatory)) {
    const effort = effortLevels(meta)[0] || "low";
    return { reasoning: { effort, exclude: true }, thinking: true, effort, forced: true };
  }
  if (!on) return { reasoning: { enabled: false }, thinking: false, effort: "", forced: false };
  const effort = snapEffort(want, meta);
  return { reasoning: { ...(effort ? { effort } : {}), exclude: true }, thinking: true, effort, forced: false };
}

export function llmHardTimeoutMs(kind?: string): number {
  if (kind === "summary" || kind === "curation") return LLM_TIMEOUT_SUMMARY_MS;
  if (kind === "rewrite") return LLM_TIMEOUT_REWRITE_MS;
  return LLM_TIMEOUT_MS;
}

export function llmIdleTimeoutMs(kind?: string): number {
  if (kind === "summary" || kind === "curation") return LLM_IDLE_TIMEOUT_LONG_MS;
  return LLM_IDLE_TIMEOUT_MS;
}

// Visible-answer cap plus a reasoning reserve when the model is thinking. Reasoning tokens count
// against max_tokens on most providers; without the reserve a long think hits finish=length with empty content.
export function outputMaxTokens(visible: number, thinking: boolean): number | undefined {
  const visOk = Number.isFinite(visible) && visible > 0;
  if (!thinking) return visOk ? visible : undefined;
  const vis = visOk ? visible : 4000;
  return vis + LLM_REASONING_TOKEN_RESERVE;
}

// Shared core of the OpenRouter request: headers, timeout, error handling, parsing.
// messages — an already-assembled array (text-only or with image_url). tag — for logs.
// Some "thinking" endpoints refuse to run without reasoning (e.g. z-ai/glm-*): HTTP 400
// "Reasoning is mandatory for this endpoint and cannot be disabled." in reply to `enabled:false`.
const REASONING_MANDATORY_RE = /reasoning is mandatory|cannot be disabled/i;

// Per-call metadata a caller may ask for (onMeta): the stream's finish_reason — "length" means the reply was
// cut by max_tokens, so its last line may be a fragment (a caller can drop it rather than apply a partial line).
export interface LLMMeta { finishReason?: string }
interface CallOpts {
  tag?: string; extraLog?: Record<string, unknown>; ctx?: Ctx | null; modelOverride?: string; maxTokens?: number; reasoning?: boolean; onMeta?: (m: LLMMeta) => void;
  effort?: string;
  mandatoryRetry?: boolean;
  kind?: string;
  /** internal: this is the timeout/empty/length recovery call — do not recurse */
  fallbackTried?: boolean;
}

interface CallResult { text: string; outcome: string; finish?: string }

export async function callOpenRouter(
  cfg: BotConfig,
  messages: LLMMessage[],
  opts: CallOpts = {},
): Promise<string> {
  const first = await callOpenRouterOnce(cfg, messages, opts);
  if (opts.fallbackTried || (opts.kind || "") === "rewrite") return first.text;
  const recover = first.outcome === "timeout_hard" || first.outcome === "timeout_idle"
    || first.outcome === "empty" || first.outcome === "stream_error"
    || (first.finish === "length" && (first.outcome === "empty" || opts.kind === "summary" || opts.kind === "curation"));
  if (!recover) return first.text;
  const fbModel = cfg.fallbackModel || "openrouter/free";
  const usedModel = opts.modelOverride || cfg.openrouterModel;
  const thinking = opts.reasoning ?? cfg.reasoning;
  // Already on the fast path (fallback model, reasoning off) → nothing cheaper to try.
  if (usedModel === fbModel && !thinking) return first.text;
  logLLM(cfg, (opts.tag || "req") + "_fallback", { model: usedModel, fallback: fbModel, outcome: first.outcome });
  const second = await callOpenRouterOnce(cfg, messages, {
    ...opts, modelOverride: fbModel, reasoning: false, fallbackTried: true,
  });
  return second.text;
}

async function callOpenRouterOnce(
  cfg: BotConfig,
  messages: LLMMessage[],
  { tag = "req", extraLog = {}, ctx = null, modelOverride = "", maxTokens, reasoning, effort, onMeta, kind: kindOpt, mandatoryRetry = false }: CallOpts = {},
): Promise<CallResult> {
  const rid = newReqId();
  const model = modelOverride || cfg.openrouterModel;
  const fb = getPersonaTexts(cfg.lang); // persona fallbacks in the needed locale (the pack is already registered)
  // Per-call overrides (auxiliary calls — summary/curation — pass a tight cap + reasoning off); else cfg.
  // On the mandatory-reasoning retry the hidden reasoning tokens count against max_tokens, so a tight aux cap
  // (summary 2000) can be spent entirely on thinking and the visible answer comes back EMPTY — give it room.
  // The same holds when an aux caller (explicit tight maxTokens) runs WITH reasoning (/model summary reasoning on).
  const useReasoning = reasoning ?? cfg.reasoning;
  const want = String(effort ?? cfg.reasoning_effort ?? "");
  const plan = planReasoning(await getReasoningMeta(cfg, model), useReasoning, want, mandatoryRetry);
  const capTok = maxTokens ?? cfg.maxTokens;
  // Mandatory-reasoning retry used to lift a tight aux cap to 8000 because hidden reasoning ate it.
  // The reserve below is larger than that lift; keep the lift as a floor on the VISIBLE cap so a
  // 2000-token summary still has room even if the reserve constant is lowered later.
  const lift = mandatoryRetry || (plan.thinking && maxTokens !== undefined);
  const visible = lift && Number.isFinite(capTok) && capTok > 0 ? Math.max(capTok, LLM_REASONING_RETRY_MIN_TOKENS) : capTok;
  const maxTok = outputMaxTokens(visible, plan.thinking);
  const maxTokN = Number.isFinite(maxTok) && (maxTok as number) > 0 ? (maxTok as number) : 0;
  // For the journal: what this call actually asked for (and what the chat wanted, when the model made us differ).
  const request: Record<string, unknown> = {
    reasoning: plan.reasoning, max_tokens: maxTokN > 0 ? maxTokN : null,
    ...(plan.forced ? { wanted: "off" } : useReasoning && want && want !== plan.effort ? { wanted: want } : {}),
  };
  const payload = {
    model,
    messages,
    // Streaming: the response arrives in chunks. This lets us cut off not by total time, but by
    // the pause between chunks (idle) — a reasoning model may think for a long time, but as long
    // as it keeps sending tokens, the stream is alive and we don't abort. We concatenate the text
    // and send it as a single message at the end.
    stream: true,
    // Controlling the "thinking" of reasoning models:
    // on → hidden thinking at the chat's level fitted to the model; off → enabled:false (faster), or the
    // weakest level when the model can't stop thinking. See planReasoning.
    reasoning: plan.reasoning,
    // Response length limit. We add the field only for a valid value > 0 — otherwise let
    // the model use its own default. Guards against overly long responses (but not against slow
    // reasoning itself).
    ...(maxTokN > 0 ? { max_tokens: maxTokN } : {}),
    // We ask OpenRouter to return usage with the actual cost (it arrives in the final chunk).
    usage: { include: true },
  };

  const startTs = Date.now();
  logLLM(cfg, tag, { rid, model, ...extraLog });
  // The trace journal (trace.ts): one `llm` event per call at every exit below — prompt, last user message,
  // response/error, finish, cost, timing. Best-effort, only when the caller passed a ctx (a chat to file it under).
  const kind = kindOpt || (tag === "req" ? "reply" : tag);
  const record = (outcome: string, x: { cost?: number; finish?: string; response?: string } = {}): Promise<void> =>
    ctx ? traceLLM(ctx, { rid, kind, model, outcome, elapsedMs: Date.now() - startTs, cost: x.cost, finish: x.finish, messages, response: x.response ?? "", request }) : Promise.resolve();

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (cfg.openrouterApiKey) headers.Authorization = "Bearer " + cfg.openrouterApiKey;
  if (cfg.openrouterTitle) headers["X-Title"] = asciiHeader(cfg.openrouterTitle);

  // Two timers: the overall cap (a safeguard) and idle (reset on every chunk). Caps depend on kind.
  const ac = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const idleMs = llmIdleTimeoutMs(kind);
  const hardMs = llmHardTimeoutMs(kind);
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => ac.abort("idle"), idleMs);
  };
  const hardTimer = setTimeout(() => ac.abort("hard"), hardMs);

  // Stream counters live outside the try so a timeout abort can still journal them.
  let chunks = 0, reasoningChars = 0, streamError = "";
  let finishReason: string | undefined;
  const maxTokSeen = maxTokN;

  try {
    armIdle();
    const res = await fetch(cfg.openrouterHost + "/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: ac.signal,
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const elapsed = Date.now() - startTs;
      logLLM(cfg, tag + "_err", { rid, status: res.status, elapsed, body: body.slice(0, 500) });
      llmStat({ rid, tag, model, elapsed, outcome: "http_" + res.status });
      await record("http_" + res.status, { response: body.slice(0, 2000) });
      // The auxiliary callers (summary / fact curation / recall rewrite) pass reasoning:false purely for
      // speed, never as a requirement — so when the endpoint says reasoning can't be disabled, retry
      // ONCE with reasoning kept but excluded from the output (the same shape a normal reply uses).
      // Bounded by construction: the retry runs with useReasoning=true and never sends enabled:false again.
      if (res.status === 400 && !plan.thinking && REASONING_MANDATORY_RE.test(body)) {
        logLLM(cfg, tag + "_retry_reasoning", { rid, elapsed });
        llmStat({ rid, tag, model, elapsed, outcome: "retry_reasoning" });
        return callOpenRouterOnce(cfg, messages, { tag, extraLog, ctx, modelOverride, maxTokens, reasoning: true, effort, onMeta, kind: kindOpt, mandatoryRetry: true });
      }
      if (res.status === 402) return { text: fb.fallbackNoCredits, outcome: "http_402" };
      return { text: fb.fallbackError, outcome: "http_" + res.status };
    }
    if (!res.body) { await record("no_body"); return { text: fb.fallbackError, outcome: "no_body" }; }

    // We read the SSE stream: lines of the form `data: {json}`. We concatenate delta.content; usage —
    // in one of the final chunks. On every received piece we re-arm the idle timer.
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    let cost = NaN;

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      armIdle(); // data arrived — the stream is alive
      buffer += decoder.decode(value, { stream: true });

      // We process complete lines; the incomplete tail is left in buffer.
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const s = line.trim();
        if (!s || !s.startsWith("data:")) continue;
        const data = s.slice(5).trim();
        if (data === "[DONE]") continue;
        let json: any;
        try { json = JSON.parse(data); } catch { continue; } // incomplete/service line — skip it
        chunks++;
        // OpenRouter reports a failure AFTER the 200 headers as an `error` object inside the stream.
        if (json?.error) streamError = String(json.error.message || JSON.stringify(json.error)).slice(0, 500);
        const rdelta = json?.choices?.[0]?.delta?.reasoning;
        if (typeof rdelta === "string") reasoningChars += rdelta.length;
        const fr = json?.choices?.[0]?.finish_reason;
        if (typeof fr === "string" && fr) finishReason = fr;
        const delta = json?.choices?.[0]?.delta?.content;
        if (typeof delta === "string") content += delta;
        // usage can arrive either in the chunks or in the final object.
        const c = json?.usage?.cost;
        if (Number.isFinite(Number(c))) cost = Number(c);
      }
    }

    const elapsed = Date.now() - startTs;
    if (!content || !content.trim()) {
      console.warn("LLM empty stream", { rid, tag, elapsed });
      llmStat({ rid, tag, model, elapsed, outcome: "empty" });
      // Say WHY it was empty (the journal used to show just `empty`, finish null): a stream error, the cap spent
      // on reasoning (finish "length"), or the model simply sending nothing.
      await record(streamError ? "stream_error" : "empty", { finish: finishReason, response: JSON.stringify({ chunks, reasoningChars, finish: finishReason ?? null, max_tokens: maxTokN || null, error: streamError || undefined }) });
      return { text: fb.fallbackError, outcome: streamError ? "stream_error" : "empty", finish: finishReason };
    }
    logLLM(cfg, tag + "_ok", { rid, elapsed, len: content.length, cost });
    llmStat({ rid, tag, model, elapsed, outcome: "ok", cost });
    await record("ok", { cost, finish: finishReason, response: content });
    if (ctx && Number.isFinite(cost) && cost > 0) addSpend(ctx, cost);
    try { onMeta?.({ finishReason }); } catch { /* caller's problem, never ours */ }
    return { text: content, outcome: "ok", finish: finishReason };
  } catch (e: any) {
    const elapsed = Date.now() - startTs;
    // Our timers abort the request via ac.abort(reason). On abort WITH an argument, fetch
    // rejects with the reason itself (the string "idle"/"hard"), and NOT a DOMException with name==="AbortError" —
    // so we detect the timeout by ac.signal.aborted (e.name is kept as a fallback).
    if (ac.signal.aborted || e?.name === "AbortError" || e?.name === "TimeoutError") {
      const reason = ac.signal.reason === "idle" ? "idle" : "hard";
      console.warn("LLM timeout", { rid, tag, elapsed, model, reason, chunks, reasoningChars });
      llmStat({ rid, tag, model, elapsed, outcome: "timeout_" + reason });
      await record("timeout_" + reason, { finish: finishReason, response: JSON.stringify({ chunks, reasoningChars, finish: finishReason ?? null, max_tokens: maxTokSeen || null, error: streamError || undefined, reason }) });
      return { text: fb.fallbackError, outcome: "timeout_" + reason, finish: finishReason };
    }
    console.error("LLM fetch error:", { rid, tag, elapsed, msg: e?.message || e });
    llmStat({ rid, tag, model, elapsed, outcome: "error" });
    await record("error", { response: String(e?.message || e) });
    return { text: fb.fallbackError, outcome: "error" };
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    clearTimeout(hardTimer);
  }
}

export async function runLLMWithHistory(
  cfg: BotConfig,
  systemPrompt: string,
  history: HistoryItem[],
  userContent: string,
  msg: TgMessage,
  { forceAppendUser = false, ctx = null, modelOverride = "", maxTokens, reasoning, effort, onMeta, kind }: { forceAppendUser?: boolean; ctx?: Ctx | null; modelOverride?: string; maxTokens?: number; reasoning?: boolean; effort?: string; onMeta?: (m: LLMMeta) => void; kind?: string } = {},
): Promise<string> {
  const messages = toLLMMessages(systemPrompt, history, userContent, msg, { forceAppendUser, tz: cfg.timezone, mode: ctx ? modeSignature(ctx) : undefined });
  // modelOverride empty → callOpenRouter takes cfg.openrouterModel (normal behavior).
  return callOpenRouter(cfg, messages, { tag: "req", extraLog: { count: messages.length }, ctx, modelOverride, maxTokens, reasoning, effort, onMeta, kind });
}

export function toLLMMessages(
  systemPrompt: string,
  history: HistoryItem[],
  userContent: string,
  msg: TgMessage | null,
  { forceAppendUser, tz = "UTC", mode }: { forceAppendUser: boolean; tz?: string; mode?: string },
): LLMMessage[] {
  const msgs: LLMMessage[] = [{ role: "system", content: systemPrompt }];
  // A reply said in ANOTHER mode (prompts.modeSignature: a pack state like a mood level, or the "broken" joke) is
  // left out of the model's sight — otherwise it keeps imitating it (a quick reply's "😎" grew into a "taco bell"
  // tic; resetting a high state level to 0 kept mimicking prior elevated-state replies). Normal replies and the current mode's are kept. `mode` undefined (no
  // ctx) → everything; a legacy `broken` flag (before `mode`) is always another mode — new ones carry `mode`.
  const fromOtherMode = (h: HistoryItem): boolean => mode !== undefined && (h.meta?.mode ? h.meta.mode !== mode : !!h.meta?.broken);
  for (const h of history) if (!fromOtherMode(h)) msgs.push({ role: h.role, content: formatWithMeta(h, tz) });

  let needAppend = true;
  if (!forceAppendUser && msg && history.length) {
    const last = history[history.length - 1];
    if (last.role === "user" && last.meta?.message_id === msg.message_id) needAppend = false;
  }
  if (forceAppendUser || (needAppend && msg)) {
    msgs.push({
      role: "user",
      content: formatWithMeta({ role: "user", content: userContent, meta: getUserMeta(msg as TgMessage) }, tz),
    });
  }
  return msgs;
}

export function logLLM(cfg: BotConfig, phase: string, payload: Record<string, unknown>): void {
  if (cfg.llmLog) console.log(JSON.stringify({ ts: Date.now(), phase, ...payload }));
}

// Always-on one-line telemetry for the TERMINAL phase of an LLM call — independent of LLM_LOG (which is
// off by default and floods every phase). Lets `wrangler tail`/logpush answer "how slow / how expensive /
// how often failing" without enabling verbose logging. `console.log` so it doesn't trip warn/error checks.
function llmStat(o: { rid: string; tag: string; model: string; elapsed: number; outcome: string; cost?: number }): void {
  console.log(JSON.stringify({ llm: o.outcome, rid: o.rid, tag: o.tag, model: o.model, ms: o.elapsed, ...(typeof o.cost === "number" ? { cost: o.cost } : {}) }));
}
