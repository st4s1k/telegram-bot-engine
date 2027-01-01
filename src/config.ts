import { escapeRegExp, historyChars, brokenLevel, getUserName, chatAliases, tzStamp } from "./utils";
import { REASONING_EFFORTS, BREAK_MAX_LEVEL } from "./constants";
import { t, tList, DEFAULT_LANG, LOCALES } from "./i18n";
import { saveChatConfig } from "./storage";
import { getPersona, getPersonaConfig, getAllCommands, getPersonaTexts } from "./persona/registry";
import type { BotConfig, ChatConfig, CmdRegexEntry, ConfigMeta, Ctx, Env } from "./types";

type ConfigParseResult =
  | { ok: true; value: string | number | boolean }
  | { ok: false; error: string };

const ENGINE_CONFIG_SCHEMA: Record<string, ConfigMeta> = {

  "random":         { type: "bool",  desc: "cfg_desc_random" },
  "answer_prob":    { type: "float", desc: "cfg_desc_answer_prob", choices: [0, 0.005, 0.01, 0.02, 0.05, 0.1, 0.25] },
  "history_chars":  { type: "int",   desc: "cfg_desc_history_chars", min: 500, max: 100000, choices: [5000, 10000, 20000, 40000, 60000] },
  "model":          { type: "string", desc: "cfg_desc_model", max: 100 },
  "vision_model":    { type: "string", desc: "cfg_desc_vision_model", max: 100 },
  "summary_model":   { type: "string", desc: "cfg_desc_summary_model", max: 100 },
  "reasoning":      { type: "bool",  desc: "cfg_desc_reasoning" },
  "reasoning_effort": { type: "string", desc: "cfg_desc_reasoning_effort", values: REASONING_EFFORTS },

  "summary_reasoning": { type: "bool", desc: "cfg_desc_summary_reasoning" },
  "summary_reasoning_effort": { type: "string", desc: "cfg_desc_summary_reasoning_effort", values: REASONING_EFFORTS },
  "max_tokens":     { type: "int",   desc: "cfg_desc_max_tokens", min: 256, max: 65536, choices: [1000, 2000, 4000, 8000] },

  "rag":            { type: "bool",  desc: "cfg_desc_rag" },
  "rag_top_k":      { type: "int",   desc: "cfg_desc_rag_top_k", min: 1, max: 20, choices: [3, 5, 8, 12] },
  "rag_min_score":  { type: "float", desc: "cfg_desc_rag_min_score", choices: [0.35, 0.4, 0.45, 0.5, 0.6] },

  "daily_summary":  { type: "bool",  desc: "cfg_desc_daily_summary" },

  "vision":   { type: "bool",  desc: "cfg_desc_vision" },

  "lang":     { type: "string", desc: "cfg_desc_lang", max: 5 },

  "timezone": { type: "string", desc: "cfg_desc_timezone", max: 64, choices: ["UTC", "Europe/London", "Europe/Berlin", "Europe/Kyiv", "Europe/Moscow"] },

  "settings_admins_only": { type: "bool", desc: "cfg_desc_settings_admins_only" },
};

export const CONFIG_SCHEMA: Record<string, ConfigMeta> = { ...ENGINE_CONFIG_SCHEMA, ...(getPersonaConfig().schema || {}) };

const ENGINE_CONFIG_GROUPS: Record<string, string[]> = {
  "cfg_group_main": ["random", "answer_prob", "settings_admins_only"],
  "cfg_group_vision": ["vision"],
  "cfg_group_thinking": ["reasoning", "reasoning_effort", "summary_reasoning", "summary_reasoning_effort", "max_tokens"],
  "cfg_group_rag": ["rag", "rag_top_k", "rag_min_score"],
  "cfg_group_daily": ["daily_summary", "timezone"],
  "cfg_group_lang": ["lang"],
};
export const CONFIG_GROUPS: Record<string, string[]> = { ...ENGINE_CONFIG_GROUPS, ...(getPersonaConfig().groups || {}) };

export const CONFIG_PRESETS: Record<string, { desc: string; config: ChatConfig }> = { ...(getPersonaConfig().presets || {}) };

const _globalCfgCache = new WeakMap<Env, BotConfig>();

export function getGlobalConfig(env: Env): BotConfig {
  const cached = _globalCfgCache.get(env);
  if (cached) return cached;
  const num = (v: unknown, d: number): number => Number.isFinite(Number(v)) ? Number(v) : d;
  const bool = (v: unknown): boolean => ["1", "true", "yes", "on"].includes(String(v || "").toLowerCase());
  const botUsername = (env.BOT_USERNAME || "bot").toLowerCase();
  const lang = String(env.BOT_LANG || "en").toLowerCase();

  const cfg: BotConfig = {

    telegramToken: env.TELEGRAM_BOT_TOKEN,
    openrouterApiKey: env.OPENROUTER_API_KEY,
    openrouterProvisioningKey: env.OPENROUTER_PROVISIONING_KEY || "",
    openrouterHost: env.OPENROUTER_HOST || "https://openrouter.ai/api/v1",
    openrouterModel: env.OPENROUTER_MODEL || "openrouter/free",
    openrouterTitle: env.OPENROUTER_TITLE || "",
    model: "",
    visionModel: env.OPENROUTER_VISION_MODEL || "",
    summaryModel: env.OPENROUTER_SUMMARY_MODEL || "",
    fallbackModel: env.OPENROUTER_FALLBACK_MODEL || "openrouter/free",
    history_chars: num(env.MAX_HISTORY_CHARS, 8000),

    maxTokens: num(env.MAX_TOKENS, 4000),

    rag: bool(env.ENABLE_RAG),
    rag_top_k: num(env.RAG_TOP_K, 5),

    rag_min_score: num(env.RAG_MIN_SCORE, 0.45),

    ragRewrite: env.ENABLE_RAG_REWRITE === undefined ? true : bool(env.ENABLE_RAG_REWRITE),

    daily_summary: false,
    botUsername,
    botName: env.BOT_NAME || "Bot",
    botId: Number((env.TELEGRAM_BOT_TOKEN || "").split(":")[0]) || null,

    adminUsernames: String(env.ADMIN_USERNAMES || "")
      .toLowerCase().split(",").map(s => s.trim()).filter(Boolean),

    adminUserIds: String(env.ADMIN_USER_IDS || "")
      .split(",").map(s => Number(s.trim())).filter(n => Number.isFinite(n) && n !== 0),
    llmLog: bool(env.LLM_LOG),
    lang,

    timezone: String(env.BOT_TZ || "UTC").trim() || "UTC",

    retentionDays: Math.max(0, Math.floor(num(env.RETENTION_DAYS, 0))),

    random: true,
    answer_prob: num(env.ANSWER_PROB, 0.1),

    vision: bool(env.ENABLE_VISION),

    reasoning: env.ENABLE_REASONING === undefined ? true : bool(env.ENABLE_REASONING),
    settings_admins_only: false,
    reasoning_effort: "",
    summary_reasoning: false,
    summary_reasoning_effort: "",

    visionDetail: ["low", "high"].includes(String(env.VISION_DETAIL || "").toLowerCase())
      ? String(env.VISION_DETAIL).toLowerCase()
      : "low",

    visionHdWords: (env.VISION_HD_WORDS ? String(env.VISION_HD_WORDS).split(",") : tList(lang, "vision_hd_default"))
      .map(s => s.trim().toLowerCase()).filter(Boolean),

    _cmdRegex: buildCommandRegex(env, botUsername),

    ...(getPersonaConfig().defaults?.(env) || {}),
  };

  cfg.max_tokens = cfg.maxTokens;
  _globalCfgCache.set(env, cfg);
  return cfg;
}

const _cmdRegexCache = new Map<string, CmdRegexEntry[]>();

export function buildCommandRegex(env: Env, botUsername: string): CmdRegexEntry[] {
  const cached = _cmdRegexCache.get(botUsername);
  if (cached) return cached;

  const mkCmd = (cmd: string): RegExp => new RegExp(
    `^${escapeRegExp(cmd.toLowerCase())}(?:@${escapeRegExp(botUsername)})?(?:\\s|$)`,
    "i"
  );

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

    if (result.model) result.openrouterModel = result.model;

    if (result.vision_model) result.visionModel = result.vision_model;

    if (result.summary_model) result.summaryModel = result.summary_model;

    if (result.max_tokens !== undefined) result.maxTokens = Number(result.max_tokens);
  }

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

export function setConfigParam(ctx: Ctx, key: string, rawVal: string): string {
  const lang = ctx.cfg.lang;
  const meta = CONFIG_SCHEMA[key];
  if (!meta) return t(lang, "cfg_set_notfound", key);

  const parsed = parseConfigValue(meta, rawVal, lang);
  if (!parsed.ok) return t(lang, "cfg_set_error", parsed.error, key);

  if (key === "lang" && parsed.value && !LOCALES.includes(String(parsed.value))) {
    return t(lang, "lang_unknown", parsed.value, LOCALES.join(", "));
  }

  if (["model", "vision_model", "summary_model"].includes(key) && parsed.value && !/^~?[\w.@:\/-]+$/.test(String(parsed.value))) {
    return t(lang, "cfg_set_error", t(lang, "cfg_err_model"), key);
  }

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

export function buildHelp(lang: string = DEFAULT_LANG): string {
  const base = t(lang, "help_engine");
  const persona = getPersonaTexts(lang).helpText;
  return persona ? `${base}\n\n${persona}` : base;
}

export function cfgLabel(lang: string, key: string): string {
  const k = "cfg_label_" + key;
  const s = t(lang, k);
  return s !== k ? s : t(lang, CONFIG_SCHEMA[key]?.desc || key);
}

const pct = (v: number): string => `${+(v * 100).toFixed(1)}%`;

export function formatCfgValue(lang: string, key: string, val: unknown): string {
  const meta = CONFIG_SCHEMA[key];
  if (meta?.type === "bool") return t(lang, val ? "cfg_on" : "cfg_off");
  if (meta?.type === "float" && /prob$/.test(key)) return pct(Number(val));
  if (meta?.type === "int" && Number(val) >= 1000 && Number(val) % 1000 === 0) return `${Number(val) / 1000}k`;
  if (meta?.type === "string" && meta.values && !val) return "auto";
  return val === "" || val == null ? "—" : String(val);
}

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

export function noteChange(ctx: Ctx, what: string): void {
  const by = ctx.msg?.from ? getUserName(ctx.msg, ctx.cfg.lang, chatAliases(ctx)) : "";
  saveChatConfig(ctx, { ...ctx.chatData.config, last_change: { by, at: String(Date.now()), what: what.slice(0, 80) } });
}
export function lastChangeLine(ctx: Ctx): string {
  const lc = ctx.chatData.config?.last_change as Record<string, string> | undefined;
  if (!lc?.what) return "";
  return t(ctx.cfg.lang, "card_last_change", lc.by || "?", lc.what, tzStamp(Number(lc.at) || 0, ctx.cfg.timezone).slice(5));
}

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

  const presetNames = Object.keys(CONFIG_PRESETS);
  if (presetNames.length) msg += t(lang, "cfg_help_presets", presetNames.join(", ")) + "\n";
  msg += "\n" + t(lang, "cfg_help_current") + "\n\n";

  for (const [gName, keys] of Object.entries(CONFIG_GROUPS)) {
    msg += renderConfigSection(lang, cfg, chatConf, gName, keys) + "\n";
  }
  return msg;
}

function renderConfigSection(lang: string, cfg: BotConfig, chatConf: ChatConfig, gName: string, keys: string[]): string {
  let msg = `*${t(lang, gName)}*\n`;
  for (const key of keys) {
    const meta = CONFIG_SCHEMA[key];
    if (!meta) continue;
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

      displayVal = val || (key === "model" ? cfg.openrouterModel : "—");
      icon = "🧠";
    }

    msg += `\`${key}\`: ${icon} **${displayVal}** ${isCustom ? "✏️" : ""} — _${t(lang, meta.desc)}_\n`;
  }
  return msg;
}

export function findConfigGroup(lang: string, arg: string): string | null {
  const a = arg.trim().toLowerCase();
  if (!a) return null;
  for (const gName of Object.keys(CONFIG_GROUPS)) {
    const suffix = gName.replace(/^cfg_group_/, "").toLowerCase();
    if (a === suffix || a === t(lang, gName).toLowerCase()) return gName;
  }
  return null;
}

export function buildConfigGroupHelp(cfg: BotConfig, chatConf: ChatConfig, gName: string): string {
  const lang = cfg.lang;
  return renderConfigSection(lang, cfg, chatConf, gName, CONFIG_GROUPS[gName] || [])
    + "\n" + t(lang, "cfg_group_hint");
}
