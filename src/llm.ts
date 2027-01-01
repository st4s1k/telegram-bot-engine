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

export async function fetchModelPrice(cfg: BotConfig, modelId: string): Promise<string> {
  const id = String(modelId || "").replace(/^~/, "");
  if (!id) return "";
  try {

    const pathId = id.split("/").map(encodeURIComponent).join("/");
    const headers: Record<string, string> = {};
    if (cfg.openrouterApiKey) headers.Authorization = "Bearer " + cfg.openrouterApiKey;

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
    try { json = JSON.parse(rawText); } catch {  }
    const d = json?.data;
    const p = d?.pricing;
    if (!p) {

      console.warn("openrouter model price: no pricing", { id, body: rawText.slice(0, 400) });
      return "";
    }

    const perM = (v: unknown): number | null => {
      if (v === null || v === undefined || v === "") return null;
      const n = Number(v);
      return Number.isFinite(n) ? n * 1_000_000 : null;
    };
    const inp = perM(p.prompt);
    const out = perM(p.completion);
    const img = Number(p.image);

    const fmtM = (n: number | null): string =>
      n === null ? t(cfg.lang, "price_nodata") : n === 0 ? t(cfg.lang, "price_free") : `$${n.toFixed(2)}${t(cfg.lang, "price_per_mil")}`;

    const lines: string[] = [];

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

export async function fetchOpenRouterUsage(cfg: BotConfig): Promise<string> {
  const fmt = (n: unknown): string => `$${Number(n).toFixed(2)}`;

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
          const total = Number(d.total_credits) || 0;
          const used = Number(d.total_usage) || 0;
          const left = Math.max(0, total - used);
          return t(cfg.lang, "bal_spent_of", fmt(used), fmt(total), fmt(left));
        }
      } else {
        console.warn("openrouter /credits failed", { status: res.status });
      }

    } catch (e: any) {
      console.warn("openrouter /credits error", { err: e?.message || e });
    }
  }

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

export function asciiHeader(v: string): string {
  const s = String(v || "");

  return /^[\x00-\x7F]*$/.test(s) ? s : encodeURIComponent(s);
}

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
  } catch {  }
  reasoningMetaMemo.set(id, { until: Date.now() + (ok ? MODEL_META_TTL_MS : MODEL_META_FAIL_TTL_MS), meta });
  return meta;
}

export const effortLevels = (meta: ReasoningMeta | null): string[] => (meta?.efforts || []).filter(e => e !== "none");

export function snapEffort(want: string, meta: ReasoningMeta | null): string {
  const levels = effortLevels(meta);
  if (!want || !levels.length || levels.includes(want)) return want;
  const wi = EFFORT_SCALE.indexOf(want);
  let best = levels[0];
  for (const e of levels) if (Math.abs(EFFORT_SCALE.indexOf(e) - wi) < Math.abs(EFFORT_SCALE.indexOf(best) - wi)) best = e;
  return best;
}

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

export function outputMaxTokens(visible: number, thinking: boolean): number | undefined {
  const visOk = Number.isFinite(visible) && visible > 0;
  if (!thinking) return visOk ? visible : undefined;
  const vis = visOk ? visible : 4000;
  return vis + LLM_REASONING_TOKEN_RESERVE;
}

const REASONING_MANDATORY_RE = /reasoning is mandatory|cannot be disabled/i;

export interface LLMMeta { finishReason?: string }
interface CallOpts {
  tag?: string; extraLog?: Record<string, unknown>; ctx?: Ctx | null; modelOverride?: string; maxTokens?: number; reasoning?: boolean; onMeta?: (m: LLMMeta) => void;

  effort?: string;

  mandatoryRetry?: boolean;

  kind?: string;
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
  const fb = getPersonaTexts(cfg.lang);

  const useReasoning = reasoning ?? cfg.reasoning;
  const want = String(effort ?? cfg.reasoning_effort ?? "");
  const plan = planReasoning(await getReasoningMeta(cfg, model), useReasoning, want, mandatoryRetry);
  const capTok = maxTokens ?? cfg.maxTokens;
  const lift = mandatoryRetry || (plan.thinking && maxTokens !== undefined);
  const visible = lift && Number.isFinite(capTok) && capTok > 0 ? Math.max(capTok, LLM_REASONING_RETRY_MIN_TOKENS) : capTok;
  const maxTok = outputMaxTokens(visible, plan.thinking);
  const maxTokN = Number.isFinite(maxTok) && (maxTok as number) > 0 ? (maxTok as number) : 0;

  const request: Record<string, unknown> = {
    reasoning: plan.reasoning, max_tokens: maxTokN > 0 ? maxTokN : null,
    ...(plan.forced ? { wanted: "off" } : useReasoning && want && want !== plan.effort ? { wanted: want } : {}),
  };
  const payload = {
    model,
    messages,

    stream: true,

    reasoning: plan.reasoning,

    ...(maxTokN > 0 ? { max_tokens: maxTokN } : {}),

    usage: { include: true },
  };

  const startTs = Date.now();
  logLLM(cfg, tag, { rid, model, ...extraLog });

  const kind = kindOpt || (tag === "req" ? "reply" : tag);
  const record = (outcome: string, x: { cost?: number; finish?: string; response?: string } = {}): Promise<void> =>
    ctx ? traceLLM(ctx, { rid, kind, model, outcome, elapsedMs: Date.now() - startTs, cost: x.cost, finish: x.finish, messages, response: x.response ?? "", request }) : Promise.resolve();

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (cfg.openrouterApiKey) headers.Authorization = "Bearer " + cfg.openrouterApiKey;
  if (cfg.openrouterTitle) headers["X-Title"] = asciiHeader(cfg.openrouterTitle);

  const ac = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const idleMs = llmIdleTimeoutMs(kind);
  const hardMs = llmHardTimeoutMs(kind);
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => ac.abort("idle"), idleMs);
  };
  const hardTimer = setTimeout(() => ac.abort("hard"), hardMs);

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

      if (res.status === 400 && !plan.thinking && REASONING_MANDATORY_RE.test(body)) {
        logLLM(cfg, tag + "_retry_reasoning", { rid, elapsed });
        llmStat({ rid, tag, model, elapsed, outcome: "retry_reasoning" });
        return callOpenRouterOnce(cfg, messages, { tag, extraLog, ctx, modelOverride, maxTokens, reasoning: true, effort, onMeta, kind: kindOpt, mandatoryRetry: true });
      }
      if (res.status === 402) return { text: fb.fallbackNoCredits, outcome: "http_402" };
      return { text: fb.fallbackError, outcome: "http_" + res.status };
    }
    if (!res.body) { await record("no_body"); return { text: fb.fallbackError, outcome: "no_body" }; }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    let cost = NaN;

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      armIdle();
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const s = line.trim();
        if (!s || !s.startsWith("data:")) continue;
        const data = s.slice(5).trim();
        if (data === "[DONE]") continue;
        let json: any;
        try { json = JSON.parse(data); } catch { continue; }
        chunks++;

        if (json?.error) streamError = String(json.error.message || JSON.stringify(json.error)).slice(0, 500);
        const rdelta = json?.choices?.[0]?.delta?.reasoning;
        if (typeof rdelta === "string") reasoningChars += rdelta.length;
        const fr = json?.choices?.[0]?.finish_reason;
        if (typeof fr === "string" && fr) finishReason = fr;
        const delta = json?.choices?.[0]?.delta?.content;
        if (typeof delta === "string") content += delta;

        const c = json?.usage?.cost;
        if (Number.isFinite(Number(c))) cost = Number(c);
      }
    }

    const elapsed = Date.now() - startTs;
    if (!content || !content.trim()) {
      console.warn("LLM empty stream", { rid, tag, elapsed });
      llmStat({ rid, tag, model, elapsed, outcome: "empty" });

      await record(streamError ? "stream_error" : "empty", { finish: finishReason, response: JSON.stringify({ chunks, reasoningChars, finish: finishReason ?? null, max_tokens: maxTokN || null, error: streamError || undefined }) });
      return { text: fb.fallbackError, outcome: streamError ? "stream_error" : "empty", finish: finishReason };
    }
    logLLM(cfg, tag + "_ok", { rid, elapsed, len: content.length, cost });
    llmStat({ rid, tag, model, elapsed, outcome: "ok", cost });
    await record("ok", { cost, finish: finishReason, response: content });
    if (ctx && Number.isFinite(cost) && cost > 0) addSpend(ctx, cost);
    try { onMeta?.({ finishReason }); } catch {  }
    return { text: content, outcome: "ok", finish: finishReason };
  } catch (e: any) {
    const elapsed = Date.now() - startTs;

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

function llmStat(o: { rid: string; tag: string; model: string; elapsed: number; outcome: string; cost?: number }): void {
  console.log(JSON.stringify({ llm: o.outcome, rid: o.rid, tag: o.tag, model: o.model, ms: o.elapsed, ...(typeof o.cost === "number" ? { cost: o.cost } : {}) }));
}
