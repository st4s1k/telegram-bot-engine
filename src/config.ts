/* ================= CONFIG ================= */
// Config layering: getGlobalConfig (env + defaults) → mergeConfig (per-chat overrides by
// CONFIG_SCHEMA keys) → effectiveCfg. CONFIG_SCHEMA is the source of truth for configurable
// keys and their validation. The help/status/config-reference builders also live here.

import { escapeRegExp, historyChars, brokenLevel, getUserName, chatAliases, tzStamp } from "./utils";
import { REASONING_EFFORTS, BREAK_MAX_LEVEL } from "./constants";
import { t, tList, DEFAULT_LANG, LOCALES } from "./i18n";
import { saveChatConfig } from "./storage";
import { getPersona, getPersonaConfig, getAllCommands, getPersonaTexts } from "./persona/registry";
import type { BotConfig, ChatConfig, CmdRegexEntry, ConfigMeta, Ctx, Env } from "./types";

type ConfigParseResult =
  | { ok: true; value: string | number | boolean }
  | { ok: false; error: string };

// desc is a locale KEY (t(lang, meta.desc)); the texts live in src/i18n/*.json. A persona schema may
// supply desc as a literal — t() returns it as-is (fallback), so both forms work.
const ENGINE_CONFIG_SCHEMA: Record<string, ConfigMeta> = {
  // --- MAIN ---
  "random":         { type: "bool",  desc: "cfg_desc_random" },
  "answer_prob":    { type: "float", desc: "cfg_desc_answer_prob", choices: [0, 0.005, 0.01, 0.02, 0.05, 0.1, 0.25] },
  "history_chars":  { type: "int",   desc: "cfg_desc_history_chars", min: 500, max: 100000, choices: [5000, 10000, 20000, 40000, 60000] },
  "model":          { type: "string", desc: "cfg_desc_model", max: 100 },
  "vision_model":    { type: "string", desc: "cfg_desc_vision_model", max: 100 },
  "summary_model":   { type: "string", desc: "cfg_desc_summary_model", max: 100 },
  "reasoning":      { type: "bool",  desc: "cfg_desc_reasoning" },
  "reasoning_effort": { type: "string", desc: "cfg_desc_reasoning_effort", values: REASONING_EFFORTS },
  // the summary model's own reasoning (/summary, the daily digest, fact curation) — off by default: speed
  "summary_reasoning": { type: "bool", desc: "cfg_desc_summary_reasoning" },
  "summary_reasoning_effort": { type: "string", desc: "cfg_desc_summary_reasoning_effort", values: REASONING_EFFORTS },
  "max_tokens":     { type: "int",   desc: "cfg_desc_max_tokens", min: 256, max: 65536, choices: [1000, 2000, 4000, 8000] },

  // --- LONG-TERM MEMORY (RAG) ---
  "rag":            { type: "bool",  desc: "cfg_desc_rag" },
  "rag_top_k":      { type: "int",   desc: "cfg_desc_rag_top_k", min: 1, max: 20, choices: [3, 5, 8, 12] },
  "rag_min_score":  { type: "float", desc: "cfg_desc_rag_min_score", choices: [0.35, 0.4, 0.45, 0.5, 0.6] },

  // --- DAILY SUMMARY ---
  "daily_summary":  { type: "bool",  desc: "cfg_desc_daily_summary" },

  // --- VISION ---
  "vision":   { type: "bool",  desc: "cfg_desc_vision" },

  // --- LANGUAGE (UI) ---
  "lang":     { type: "string", desc: "cfg_desc_lang", max: 5 },

  // --- TIMEZONE --- per-chat IANA tz for history timestamps + /summary times; overrides the env BOT_TZ.
  "timezone": { type: "string", desc: "cfg_desc_timezone", max: 64, choices: ["UTC", "Europe/London", "Europe/Berlin", "Europe/Kyiv", "Europe/Moscow"] },

  // --- WHO MAY CHANGE SETTINGS --- in a group: only the chat's Telegram admins (+ the bot's own admins)
  "settings_admins_only": { type: "bool", desc: "cfg_desc_settings_admins_only" },
};

// CONFIG_SCHEMA = engine ∪ persona (switches/probabilities come from the pack). Key order does not
// matter: this is a lookup map (mergeConfig/setConfigParam by key); the help order is set by CONFIG_GROUPS.
export const CONFIG_SCHEMA: Record<string, ConfigMeta> = { ...ENGINE_CONFIG_SCHEMA, ...(getPersonaConfig().schema || {}) };

// Help-output groups: engine keys + (appended) persona groups. Without a persona (personaless)
// only the engine ones remain — buildConfigHelp guards against references to missing keys.
// The group key is a locale KEY (t(lang, gName) in buildConfigHelp). Persona groups may be
// a literal label — t() returns them as-is (fallback).
const ENGINE_CONFIG_GROUPS: Record<string, string[]> = {
  "cfg_group_main": ["random", "answer_prob", "settings_admins_only"],
  "cfg_group_vision": ["vision"],
  "cfg_group_thinking": ["reasoning", "reasoning_effort", "summary_reasoning", "summary_reasoning_effort", "max_tokens"],
  "cfg_group_rag": ["rag", "rag_top_k", "rag_min_score"],
  "cfg_group_daily": ["daily_summary", "timezone"],
  "cfg_group_lang": ["lang"],
};
export const CONFIG_GROUPS: Record<string, string[]> = { ...ENGINE_CONFIG_GROUPS, ...(getPersonaConfig().groups || {}) };

// Config presets (modes) are persona content (switch bundles); they live in the persona pack, the engine
// just exposes them (engine-base empty ∪ pack). `/config preset <name>` applies one in a single step.
export const CONFIG_PRESETS: Record<string, { desc: string; config: ChatConfig }> = { ...(getPersonaConfig().presets || {}) };

// The env-derived config is immutable for the lifetime of the isolate (env does not change between requests),
// so we memoize by env identity (WeakMap → we don't keep env alive). This avoids the CSV splits
// (adminUsernames/visionHdWords/adminChatIds) and the literal allocation on every update.
// IMPORTANT: mergeConfig must keep cloning (`{ ...globalCfg }`) so per-chat overlays
// don't mutate the cached object.
const _globalCfgCache = new WeakMap<Env, BotConfig>();

export function getGlobalConfig(env: Env): BotConfig {
  const cached = _globalCfgCache.get(env);
  if (cached) return cached;
  const num = (v: unknown, d: number): number => Number.isFinite(Number(v)) ? Number(v) : d;
  const bool = (v: unknown): boolean => ["1", "true", "yes", "on"].includes(String(v || "").toLowerCase());
  const botUsername = (env.BOT_USERNAME || "bot").toLowerCase();
  const lang = String(env.BOT_LANG || "en").toLowerCase(); // UI language; default en, per-chat via /config lang

  const cfg: BotConfig = {
    // System
    telegramToken: env.TELEGRAM_BOT_TOKEN,
    openrouterApiKey: env.OPENROUTER_API_KEY,
    openrouterProvisioningKey: env.OPENROUTER_PROVISIONING_KEY || "",
    openrouterHost: env.OPENROUTER_HOST || "https://openrouter.ai/api/v1",
    openrouterModel: env.OPENROUTER_MODEL || "openrouter/free",
    openrouterTitle: env.OPENROUTER_TITLE || "",
    model: "", // per-chat model override (empty = openrouterModel from env is used)
    visionModel: env.OPENROUTER_VISION_MODEL || "", // model for photos (empty = same as the main one)
    summaryModel: env.OPENROUTER_SUMMARY_MODEL || "", // model for /summary (empty = same as the main one)
    fallbackModel: env.OPENROUTER_FALLBACK_MODEL || "openrouter/free", // timeout/empty/length → retry here, reasoning off
    history_chars: num(env.MAX_HISTORY_CHARS, 8000),
    // Cap on the model's response length (tokens). Default 4000 (~10–15k Cyrillic chars).
    // 0/invalid → max_tokens is not sent in the request (the model uses its own default).
    maxTokens: num(env.MAX_TOKENS, 4000),
    // Long-term memory (RAG, Vectorize). OFF by default — enabled via /config rag on
    // (or globally with env ENABLE_RAG=true). top_k — how many facts to recall,
    // min_score — the cosine-similarity threshold (0–1).
    rag: bool(env.ENABLE_RAG),
    rag_top_k: num(env.RAG_TOP_K, 5),
    // 0.45, not 0.5: measured on the live bge-m3 index, correct facts often score 0.45–0.5 while junk can
    // sit just above 0.5 — a hair lower keeps the right facts in (topK still caps the noise).
    rag_min_score: num(env.RAG_MIN_SCORE, 0.45),
    // Recall query rewrite (recall.ts): the message is rewritten into a standalone search query from the recent
    // history before the memory lookup (+1 cheap LLM call on the reply path). ON by default; env ENABLE_RAG_REWRITE=false turns it off.
    ragRewrite: env.ENABLE_RAG_REWRITE === undefined ? true : bool(env.ENABLE_RAG_REWRITE),
    // Daily summary via cron (08:00 in the configured timezone) — opt-in per chat via /config daily_summary on.
    // OFF by default: the bot sends nothing on its own until the chat has subscribed.
    daily_summary: false,
    botUsername,
    botName: env.BOT_NAME || "Bot",
    botId: Number((env.TELEGRAM_BOT_TOKEN || "").split(":")[0]) || null,
    // List of admin usernames (without @, lowercase) from the CSV env ADMIN_USERNAMES. Empty → NO admins
    // (the engine hardcodes no personal username; the deployment sets ADMIN_USERNAMES in vars).
    adminUsernames: String(env.ADMIN_USERNAMES || "")
      .toLowerCase().split(",").map(s => s.trim()).filter(Boolean),
    // Admin Telegram user ids (immutable account ids) — preferred over the mutable @username.
    adminUserIds: String(env.ADMIN_USER_IDS || "")
      .split(",").map(s => Number(s.trim())).filter(n => Number.isFinite(n) && n !== 0),
    llmLog: bool(env.LLM_LOG),
    lang, // language of the engine's UI strings (ru/en), per-chat via /config lang
    // IANA timezone for history timestamps and the daily-summary cron gate. Default UTC. Deployment-wide
    // (env only, not per-chat): the cron schedule in wrangler.jsonc is chosen to align with this TZ + the 08:00 gate.
    timezone: String(env.BOT_TZ || "UTC").trim() || "UTC",
    // Deployment-wide data retention (privacy / right-to-be-forgotten by time). >0 → the daily cron purges
    // history + facts older than N days across all chats. 0/invalid → keep forever (default). Floored to int.
    retentionDays: Math.max(0, Math.floor(num(env.RETENTION_DAYS, 0))),

    // Defaults for Configurable keys
    random: true,
    answer_prob: num(env.ANSWER_PROB, 0.1),

    // Switches for quick replies/throws and their probabilities — defaults come from the persona pack (spread below).

    // Vision. OFF by default — enabled with the /config vision on command
    // (or globally via env ENABLE_VISION=true).
    vision: bool(env.ENABLE_VISION),
    // The model's "reasoning". ON by default. reasoning models
    // generate an internal chain of thought (smarter, but slower and more expensive).
    // Disabled with /config reasoning off (or env ENABLE_REASONING=false) — then the model
    // responds faster. Non-reasoning models ignore this parameter.
    reasoning: env.ENABLE_REASONING === undefined ? true : bool(env.ENABLE_REASONING),
    settings_admins_only: false,    // groups: anyone may change settings (as before) unless the chat turns this on
    reasoning_effort: "",           // "" = auto (the model's default); /model reasoning <level>
    summary_reasoning: false,       // summary/curation think only when asked (/model summary reasoning on)
    summary_reasoning_effort: "",
    // Default vision detail: low (cheap) or high (expensive, sees details).
    visionDetail: ["low", "high"].includes(String(env.VISION_DETAIL || "").toLowerCase())
      ? String(env.VISION_DETAIL).toLowerCase()
      : "low",
    // Caption words that bump the vision detail to high. Default from the active locale
    // (vision_hd_default) — the engine carries no hardcoded language; a deployment overrides via env.
    visionHdWords: (env.VISION_HD_WORDS ? String(env.VISION_HD_WORDS).split(",") : tList(lang, "vision_hd_default"))
      .map(s => s.trim().toLowerCase()).filter(Boolean),

    _cmdRegex: buildCommandRegex(env, botUsername),
    // Persona defaults: switches + probabilities (*_prob) from the pack. Read dynamically via cfg[key].
    ...(getPersonaConfig().defaults?.(env) || {}),
  };

  // max_tokens is a schema key (snake), while the cfg field is camelCase maxTokens. We keep the snake alias
  // equal to maxTokens so buildConfigHelp shows the value even for an unmerged cfg.
  cfg.max_tokens = cfg.maxTokens;
  _globalCfgCache.set(env, cfg);
  return cfg;
}

// Cache of compiled command regexes (they depend only on botUsername + the env command names,
// which are in practice constant for the entire lifetime of the worker).
const _cmdRegexCache = new Map<string, CmdRegexEntry[]>();

export function buildCommandRegex(env: Env, botUsername: string): CmdRegexEntry[] {
  const cached = _cmdRegexCache.get(botUsername);
  if (cached) return cached;

  const mkCmd = (cmd: string): RegExp => new RegExp(
    `^${escapeRegExp(cmd.toLowerCase())}(?:@${escapeRegExp(botUsername)})?(?:\\s|$)`,
    "i"
  );
  // A single list of plugins: the engine core + the persona (one RegisteredCommand contract).
  // Command name = c.defaultCmd (fixed). Order: engine first, then the pack.
  const list: CmdRegexEntry[] = [];
  for (const c of getAllCommands()) {
    list.push({ type: c.type, re: mkCmd(c.defaultCmd) });
  }
  _cmdRegexCache.set(botUsername, list);
  return list;
}

export function mergeConfig(globalCfg: BotConfig, chatOverrides: ChatConfig | null | undefined): BotConfig {
  const result: BotConfig = { ...globalCfg };
  if (chatOverrides) {
    for (const key of Object.keys(CONFIG_SCHEMA)) {
      if (chatOverrides[key] !== undefined) {
        result[key] = chatOverrides[key];
      }
    }
    // The model from the chat config (if set non-empty) overrides the env default.
    if (result.model) result.openrouterModel = result.model;
    // Vision model: config key vision_model → camelCase visionModel.
    if (result.vision_model) result.visionModel = result.vision_model;
    // Summary model: config key summary_model → camelCase summaryModel.
    if (result.summary_model) result.summaryModel = result.summary_model;
    // max_tokens (the /config key, snake) → maxTokens (camelCase, read in callOpenRouter).
    if (result.max_tokens !== undefined) result.maxTokens = Number(result.max_tokens);
  }
  // Keep the snake key max_tokens equal to the effective maxTokens — so /config shows it
  // (the global cfg only has camelCase maxTokens).
  result.max_tokens = result.maxTokens;
  return result;
}

export function parseConfigValue(meta: ConfigMeta, rawVal: string, lang: string = DEFAULT_LANG): ConfigParseResult {
  if (meta.type === "bool") {
    const v = (rawVal || "").toLowerCase();
    if (["on", "true", "1", "yes"].includes(v) || tList(lang, "cfg_true_words").includes(v)) return { ok: true, value: true };
    if (["off", "false", "0", "no"].includes(v) || tList(lang, "cfg_false_words").includes(v)) return { ok: true, value: false };
    return { ok: false, error: t(lang, "cfg_err_bool") };
  }
  if (meta.type === "float") {
    // 0.01, 0,01 or a percentage: 1% / 0,5% → 0.01 / 0.005.
    const v = String(rawVal || "").trim().replace(",", ".");
    const num = v.endsWith("%") ? parseFloat(v) / 100 : parseFloat(v);
    if (isNaN(num) || num < 0 || num > 1) {
      return { ok: false, error: t(lang, "cfg_err_float") };
    }
    return { ok: true, value: num };
  }
  if (meta.type === "int") {
    const num = parseInt(rawVal, 10);
    const min = meta.min ?? 0;
    const max = meta.max ?? Number.MAX_SAFE_INTEGER;
    if (isNaN(num) || num < min || num > max) {
      return { ok: false, error: t(lang, "cfg_err_int", min, max) };
    }
    return { ok: true, value: num };
  }
  if (meta.type === "string") {
    const v = (rawVal || "").trim();
    // reset/off/«-» → reset to default (empty string = taken from env).
    if (["reset", "off", "default", "-"].includes(v.toLowerCase()) || tList(lang, "cfg_reset_words").includes(v.toLowerCase())) {
      return { ok: true, value: "" };
    }
    if (!v) return { ok: false, error: t(lang, "cfg_err_empty") };
    if (meta.values) {
      const lv = v.toLowerCase();
      if (lv === "auto") return { ok: true, value: "" };
      if (!meta.values.includes(lv)) return { ok: false, error: t(lang, "cfg_err_enum", ["auto", ...meta.values].join(" · ")) };
      return { ok: true, value: lv };
    }
    if (/\s/.test(v)) return { ok: false, error: t(lang, "cfg_err_spaces") };
    if (v.length > (meta.max ?? 100)) return { ok: false, error: t(lang, "cfg_err_toolong", meta.max ?? 100) };
    return { ok: true, value: v };
  }
  return { ok: false, error: t(lang, "cfg_err_unknown") };
}

// Applies a single config value (shared logic for /config and /model). Returns the reply text.
export function setConfigParam(ctx: Ctx, key: string, rawVal: string): string {
  const lang = ctx.cfg.lang;
  const meta = CONFIG_SCHEMA[key];
  if (!meta) return t(lang, "cfg_set_notfound", key);

  const parsed = parseConfigValue(meta, rawVal, lang);
  if (!parsed.ok) return t(lang, "cfg_set_error", parsed.error, key);

  // `lang` must be a discovered locale — reject an unknown one (don't silently switch). English stays the
  // default in the repo, but changing to a non-existent language is an error, not a silent fallback.
  if (key === "lang" && parsed.value && !LOCALES.includes(String(parsed.value))) {
    return t(lang, "lang_unknown", parsed.value, LOCALES.join(", "));
  }
  // model / vision_model / summary_model flow into the OpenRouter URL path + request body — require an
  // "author/slug"-ish shape so junk is rejected with a clean error instead of an odd outbound request.
  // A leading `~` is allowed: OpenRouter prefixes its rolling "latest" aliases with it (e.g. ~deepseek/deepseek-flash-latest).
  if (["model", "vision_model", "summary_model"].includes(key) && parsed.value && !/^~?[\w.@:\/-]+$/.test(String(parsed.value))) {
    return t(lang, "cfg_set_error", t(lang, "cfg_err_model"), key);
  }
  // `timezone` must be a valid IANA id — otherwise the Intl formatter silently falls back to UTC.
  if (key === "timezone" && parsed.value) {
    try { new Intl.DateTimeFormat("en-US", { timeZone: String(parsed.value) }); }
    catch { return t(lang, "cfg_set_error", t(lang, "cfg_err_tz"), key); }
  }

  const newConf: ChatConfig = { ...ctx.chatData.config, [key]: parsed.value };
  saveChatConfig(ctx, newConf);
  noteChange(ctx, `${cfgLabel(lang, key)}: ${formatCfgValue(lang, key, parsed.value)}`);

  if (meta.type === "string") {
    if (!parsed.value) {
      const fallback = key === "model" ? ctx.cfg.openrouterModel : t(lang, "cfg_default");
      return t(lang, "cfg_set_reset", key, fallback);
    }
    return t(lang, "cfg_set_ok", key, parsed.value);
  }
  return t(lang, "cfg_set_ok_desc", key, parsed.value, t(lang, meta.desc));
}

// /help — the engine renders its OWN base command list, then APPENDS the persona's additions (its own
// commands + notes). The persona's helpText is just its section (it no longer re-lists engine commands);
// without a persona it's empty and only the base shows.
export function buildHelp(lang: string = DEFAULT_LANG): string {
  const base = t(lang, "help_engine");
  const persona = getPersonaTexts(lang).helpText;
  return persona ? `${base}\n\n${persona}` : base;
}

/* ---------- settings for people: labels, values, choices, who changed what (the /config text + the cards) ---------- */

// A short name for a key (a button, the "last change" line): `cfg_label_<key>` when the locale has one,
// else its description (a pack's descriptions are already short).
export function cfgLabel(lang: string, key: string): string {
  const k = "cfg_label_" + key;
  const s = t(lang, k);
  return s !== k ? s : t(lang, CONFIG_SCHEMA[key]?.desc || key);
}

// A value the way people read it: on/off, 10% (a *_prob), 20k (round thousands), auto (an empty enum).
// 0.01 → "1%", 0.005 → "0.5%" (a fraction of a percent is a real setting for a busy group's answer_prob).
const pct = (v: number): string => `${+(v * 100).toFixed(1)}%`;

export function formatCfgValue(lang: string, key: string, val: unknown): string {
  const meta = CONFIG_SCHEMA[key];
  if (meta?.type === "bool") return t(lang, val ? "cfg_on" : "cfg_off");
  if (meta?.type === "float" && /prob$/.test(key)) return pct(Number(val));
  if (meta?.type === "int" && Number(val) >= 1000 && Number(val) % 1000 === 0) return `${Number(val) / 1000}k`;
  if (meta?.type === "string" && meta.values && !val) return "auto";
  return val === "" || val == null ? "—" : String(val);
}

// The one-tap values the settings card offers: the key's `choices`, the discovered locales for `lang`, an enum's
// values (+ auto), a 0–50% ladder for a probability. The current value is always among them, so it can be marked.
export function cfgChoices(key: string, current: unknown): (string | number)[] {
  const meta = CONFIG_SCHEMA[key];
  if (!meta || meta.type === "bool") return [];
  let list: (string | number)[] = key === "lang" ? [...LOCALES]
    : meta.choices ? [...meta.choices]
    : meta.values ? ["", ...meta.values]
    : meta.type === "float" && /prob$/.test(key) ? [0, 0.01, 0.05, 0.1, 0.25, 0.5] : [];
  const cur = current as string | number;
  if (list.length && cur !== undefined && cur !== null && cur !== "" && !list.includes(cur)) list = [cur, ...list];
  return list;
}

// Remember who changed what — shown on the cards ("✏️ last change: Stas · Memory: on · 12-08 17:06"), which in a
// group answers "who switched that on?". A reserved non-schema config key (like `aliases`): mergeConfig ignores it.
export function noteChange(ctx: Ctx, what: string): void {
  const by = ctx.msg?.from ? getUserName(ctx.msg, ctx.cfg.lang, chatAliases(ctx)) : "";
  saveChatConfig(ctx, { ...ctx.chatData.config, last_change: { by, at: String(Date.now()), what: what.slice(0, 80) } });
}
export function lastChangeLine(ctx: Ctx): string {
  const lc = ctx.chatData.config?.last_change as Record<string, string> | undefined;
  if (!lc?.what) return "";
  return t(ctx.cfg.lang, "card_last_change", lc.by || "?", lc.what, tzStamp(Number(lc.at) || 0, ctx.cfg.timezone).slice(5));
}

// "on · effort high" / "on (auto)" / "off" — the reasoning state shown next to a model in /model and /info.
export function reasoningLabel(lang: string, on: boolean, effort: string): string {
  if (!on) return t(lang, "reasoning_off");
  return effort ? t(lang, "reasoning_on_effort", effort) : t(lang, "reasoning_on_auto");
}

export function buildInfoStatus(ctx: Ctx): string {
  const { cfg, chatData } = ctx;
  const lang = cfg.lang;
  const role = chatData.role ? `"${chatData.role}"` : t(lang, "info_role_unset");
  const status = chatData.paused ? t(lang, "info_paused") : t(lang, "info_active");
  const histLen = (chatData.history || []).length;
  const histChars = historyChars(chatData.history);
  const overrides = Object.keys(chatData.config || {}).length;

  const persona = getPersona();
  let msg = `${getPersonaTexts(lang).infoTitle}\n\n`;
  // Extra persona state lines (e.g. a pack-defined mood indicator); without a persona/hook — nothing.
  if (persona.infoLines) for (const line of persona.infoLines(ctx)) msg += `${line}\n`;
  msg += t(lang, "info_role", role) + "\n";
  msg += `${status}\n`;
  const broken = brokenLevel(chatData.config);
  if (broken) msg += t(lang, "info_broken", cfg.botName, broken, BREAK_MAX_LEVEL) + "\n";
  msg += t(lang, "info_model", cfg.openrouterModel, reasoningLabel(lang, cfg.reasoning, cfg.reasoning_effort)) + "\n";
  msg += t(lang, "info_history", histLen, histChars, cfg.history_chars) + "\n";
  msg += t(lang, "info_features", t(lang, cfg.rag ? "cfg_on" : "cfg_off"), t(lang, cfg.vision ? "cfg_on" : "cfg_off"), t(lang, cfg.daily_summary ? "cfg_on" : "cfg_off")) + "\n";
  msg += t(lang, "info_lang", lang) + "\n";
  const spend = Number(chatData.spend) || 0;
  if (spend > 0) msg += t(lang, "model_spent", spend.toFixed(4), chatData.spendCount || 0) + "\n";
  msg += t(lang, "info_overrides", overrides) + "\n\n";
  msg += t(lang, "info_footer");
  return msg;
}

export function buildConfigHelp(cfg: BotConfig, chatConf: ChatConfig): string {
  const lang = cfg.lang;
  let msg = t(lang, "cfg_help_title") + "\n\n";
  msg += t(lang, "cfg_help_howto") + "\n";
  msg += "`/config " + t(lang, "cfg_help_param_value") + "`\n";
  msg += t(lang, "cfg_help_onoff") + "\n";
  msg += t(lang, "cfg_help_numbers") + "\n";
  msg += t(lang, "cfg_help_example") + "\n";
  msg += t(lang, "cfg_help_reset") + "\n";
  // The presets line — only if the pack provides them (without a persona CONFIG_PRESETS is empty).
  const presetNames = Object.keys(CONFIG_PRESETS);
  if (presetNames.length) msg += t(lang, "cfg_help_presets", presetNames.join(", ")) + "\n";
  msg += "\n" + t(lang, "cfg_help_current") + "\n\n";

  for (const [gName, keys] of Object.entries(CONFIG_GROUPS)) {
    msg += renderConfigSection(lang, cfg, chatConf, gName, keys) + "\n";
  }
  return msg;
}

// One config section: a *Group* header + a line per key (icon, current value, ✏️ if overridden, desc).
// Shared by buildConfigHelp (all groups) and buildConfigGroupHelp (/config <group> — a single section).
function renderConfigSection(lang: string, cfg: BotConfig, chatConf: ChatConfig, gName: string, keys: string[]): string {
  let msg = `*${t(lang, gName)}*\n`;
  for (const key of keys) {
    const meta = CONFIG_SCHEMA[key];
    if (!meta) continue; // personaless: a group may reference a key from a missing pack
    const val = cfg[key];
    const isCustom = chatConf[key] !== undefined;

    let displayVal = val;
    let icon = "🔹";

    if (meta.type === "bool") {
      displayVal = t(lang, val ? "cfg_on" : "cfg_off");
      icon = val ? "✅" : "❌";
    } else if (meta.type === "float") {
      displayVal = pct(Number(val));
      icon = "📈";
    } else if (meta.type === "int") {
      displayVal = String(val);
      icon = "🔢";
    } else if (meta.type === "string") {
      // For the model: if not set in the chat — show the active one (from env).
      displayVal = val || (key === "model" ? cfg.openrouterModel : "—");
      icon = "🧠";
    }

    msg += `\`${key}\`: ${icon} **${displayVal}** ${isCustom ? "✏️" : ""} — _${t(lang, meta.desc)}_\n`;
  }
  return msg;
}

// Resolve a user-typed group name to its CONFIG_GROUPS key. Matches the localized label (e.g. "vision")
// or the `cfg_group_<suffix>` suffix (e.g. "rag"). Persona groups keyed by a literal label match via both
// branches (t() returns the literal, and the suffix-strip is a no-op). Returns null if nothing matches.
export function findConfigGroup(lang: string, arg: string): string | null {
  const a = arg.trim().toLowerCase();
  if (!a) return null;
  for (const gName of Object.keys(CONFIG_GROUPS)) {
    const suffix = gName.replace(/^cfg_group_/, "").toLowerCase();
    if (a === suffix || a === t(lang, gName).toLowerCase()) return gName;
  }
  return null;
}

// /config <group> — render just one section + a hint on how to change a value / see all sections.
export function buildConfigGroupHelp(cfg: BotConfig, chatConf: ChatConfig, gName: string): string {
  const lang = cfg.lang;
  return renderConfigSection(lang, cfg, chatConf, gName, CONFIG_GROUPS[gName] || [])
    + "\n" + t(lang, "cfg_group_hint");
}
