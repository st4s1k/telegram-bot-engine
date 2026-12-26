/* ================= CARDS ================= */
// The chat's settings as cards with buttons: one message per topic that shows the state and changes it in one
// tap — /info (the hub), /config (sections), /model (models + reasoning), /memory, /rp. A tap arrives as a
// callback_query (flow.handleCallbackQuery → handleCardCallback) and the SAME message is edited in place, with a
// short toast — nothing new lands in a group. Every card but the hub ends with «🏠 Menu» (→ the hub) and
// «✖️ Close» (deletes the card). callback_data (≤ 64 bytes) = `<card>:<action>…`:
//   in:…  the hub          cf:…  settings       rz:…  models + reasoning (+ the «Break» joke)
//   mm:…  memory           rp:…  role           x     close
// Changes go through the same paths as the text commands (setConfigParam, setRole, …), are gated by mayChange
// (the per-chat `settings_admins_only`) and leave a "last change" line (noteChange) on the cards.
// Layer: above config/llm/storage/telegram, below commands (which answer /info, /config, … with these cards).

import { REASONING_EFFORTS, BREAK_MAX_LEVEL, BREAK_DURATION_MS, MEMORY_CARD_PAGE, CHAT_ADMIN_TTL_MS } from "./constants";
import { t, tList } from "./i18n";
import { pickOne, brokenLevel, isAdminUser, historyChars, tzStamp } from "./utils";
import { saveChatConfig, setPaused, setRole, clearChatHistory, clearMemories, listMemories, deleteMemory } from "./storage";
import {
  getGlobalConfig, mergeConfig, CONFIG_SCHEMA, CONFIG_GROUPS, CONFIG_PRESETS, setConfigParam, reasoningLabel,
  buildInfoStatus, cfgLabel, formatCfgValue, cfgChoices, noteChange, lastChangeLine,
} from "./config";
import { fetchModelPrice, fetchOpenRouterUsage, getReasoningMeta, planReasoning, effortLevels } from "./llm";
import type { ReasoningMeta } from "./llm";
import { getChatMemberStatus } from "./telegram";
import { getPersonaStateDefaults } from "./persona/registry";
import type { BotConfig, Ctx, TgReplyMarkup } from "./types";

export interface Card { text: string; markup: TgReplyMarkup }
// What a tap does: a toast, and either the card to edit the message into or `close` (delete the message).
export interface CardTap { toast: string; card?: Card; close?: boolean }

type Btn = { text: string; callback_data: string };
const btn = (text: string, data: string): Btn => ({ text, callback_data: data });
const chunk = <T>(a: T[], n: number): T[][] => { const out: T[][] = []; for (let i = 0; i < a.length; i += n) out.push(a.slice(i, i + n)); return out; };
// The chat's config as it is NOW (ctx.cfg was merged before a change made in this same request).
const freshCfg = (ctx: Ctx): BotConfig => mergeConfig(getGlobalConfig(ctx.env), ctx.chatData.config);
const navRow = (lang: string): Btn[] => [btn(t(lang, "card_menu"), "in:home"), btn(t(lang, "card_close"), "x")];
// Blocks of a card's text, empty ones dropped, the "last change" line at the bottom.
const cardText = (ctx: Ctx, blocks: string[]): string => [...blocks, lastChangeLine(ctx)].filter(Boolean).join("\n\n");
const plain = (s: string): string => s.replace(/[`*_]/g, "");

/* ---------- who may change things ---------- */

// With `settings_admins_only` on, in a group only the chat's Telegram admins (and the bot's own admins) may
// change settings — buttons and text commands alike; everyone may still look. Private chats are always free.
// A member's status is asked once per CHAT_ADMIN_TTL_MS.
const adminMemo = new Map<string, { until: number; ok: boolean }>();
export function _resetAdminMemo(): void { adminMemo.clear(); }

export async function mayChange(ctx: Ctx): Promise<boolean> {
  if (!freshCfg(ctx).settings_admins_only) return true;
  if (ctx.msg?.chat?.type === "private" || isAdminUser(ctx)) return true;
  const uid = ctx.msg?.from?.id;
  if (!uid) return false;
  const key = `${ctx.chatId}:${uid}`;
  const hit = adminMemo.get(key);
  if (hit && hit.until > Date.now()) return hit.ok;
  const status = await getChatMemberStatus(ctx.cfg.telegramToken, ctx.chatId, uid);
  const ok = status === "creator" || status === "administrator";
  adminMemo.set(key, { until: Date.now() + CHAT_ADMIN_TTL_MS, ok });
  return ok;
}
const locked = (ctx: Ctx): CardTap => ({ toast: plain(t(freshCfg(ctx).lang, "cfg_locked")) });

/* ---------- the hub (/info) ---------- */

export function buildHubCard(ctx: Ctx, note = ""): Card {
  const lang = freshCfg(ctx).lang;
  return {
    text: cardText(ctx, [note, buildInfoStatus(ctx)]),
    markup: { inline_keyboard: [
      [btn(t(lang, "hub_kb_settings"), "cf:home"), btn(t(lang, "hub_kb_models"), "rz:home")],
      [btn(t(lang, "hub_kb_memory"), "mm:home"), btn(t(lang, "hub_kb_role"), "rp:home")],
      [ctx.chatData.paused ? btn(t(lang, "hub_kb_resume"), "in:resume") : btn(t(lang, "hub_kb_pause"), "in:pause")],
      [btn(t(lang, "card_close"), "x")],
    ] },
  };
}

async function handleHubTap(ctx: Ctx, data: string): Promise<CardTap> {
  const lang = freshCfg(ctx).lang;
  if (data === "in:pause" || data === "in:resume") {
    if (!(await mayChange(ctx))) return locked(ctx);
    const pause = data === "in:pause";
    setPaused(ctx, pause);
    noteChange(ctx, t(lang, pause ? "note_paused" : "note_resumed"));
    return { toast: plain(t(lang, pause ? "cmd_stop" : "cmd_resume")), card: buildHubCard(ctx) };
  }
  return { toast: "", card: buildHubCard(ctx) };
}

/* ---------- settings (/config) ---------- */

// Keys the /model card owns (it knows what each model can do) — the settings card links there instead.
const MODEL_CARD_KEYS = new Set(["model", "vision_model", "summary_model", "reasoning", "reasoning_effort", "summary_reasoning", "summary_reasoning_effort"]);
const groupNames = (): string[] => Object.keys(CONFIG_GROUPS);
const groupKeys = (g: string): string[] => (CONFIG_GROUPS[g] || []).filter(k => CONFIG_SCHEMA[k] && !MODEL_CARD_KEYS.has(k));
export const configGroupIndex = (g: string): number => groupNames().indexOf(g);

export function buildConfigHome(ctx: Ctx, note = ""): Card {
  const lang = freshCfg(ctx).lang;
  const presets = Object.keys(CONFIG_PRESETS);
  const rows: Btn[][] = chunk(groupNames().map((g, i) => btn(t(lang, g), `cf:g:${i}`)), 2);
  rows.push([btn(t(lang, "card_models"), "rz:home")]);
  if (presets.length) rows.push(presets.map(p => btn(t(lang, "cfg_kb_preset", p), `cf:p:${p}`)));
  rows.push(navRow(lang));
  const presetLines = presets.map(p => `• *${p}* — ${t(lang, CONFIG_PRESETS[p].desc)}`);
  return {
    text: cardText(ctx, [note, t(lang, "cfg_card_title"), t(lang, "cfg_card_home_hint"), presets.length ? [t(lang, "cfg_card_presets"), ...presetLines].join("\n") : ""]),
    markup: { inline_keyboard: rows },
  };
}

// One section: a line per key (✏️ = set in this chat), switches as ✅/⬜ buttons, values as a label row + choices.
export function buildConfigGroup(ctx: Ctx, gi: number, note = ""): Card {
  const cfg = freshCfg(ctx);
  const lang = cfg.lang;
  const g = groupNames()[gi];
  if (!g) return buildConfigHome(ctx, note);
  const lines: string[] = [];
  const toggles: Btn[] = [];
  const valueRows: Btn[][] = [];
  for (const k of groupKeys(g)) {
    const meta = CONFIG_SCHEMA[k];
    const val = cfg[k];
    lines.push(`• ${cfgLabel(lang, k)} — *${formatCfgValue(lang, k, val)}*${ctx.chatData.config?.[k] !== undefined ? " ✏️" : ""}`);
    if (meta.type === "bool") { toggles.push(btn(`${val ? "✅" : "⬜"} ${cfgLabel(lang, k)}`, `cf:t:${k}`)); continue; }
    const choices = cfgChoices(k, val);
    if (!choices.length) continue; // a free value — typed only
    valueRows.push([btn(cfgLabel(lang, k) + ":", `cf:i:${k}`)]);
    const marked = choices.map((v, i) => btn((v === val || (v === "" && !val) ? "✅ " : "") + formatCfgValue(lang, k, v), `cf:v:${k}:${i}`));
    valueRows.push(...chunk(marked, meta.type === "string" ? 3 : 6));
  }
  const rows: Btn[][] = [...chunk(toggles, 2), ...valueRows];
  if ((CONFIG_GROUPS[g] || []).some(k => MODEL_CARD_KEYS.has(k))) rows.push([btn(t(lang, "card_models"), "rz:home")]);
  rows.push([btn(t(lang, "cfg_kb_back"), "cf:home"), ...navRow(lang)]);
  return {
    text: cardText(ctx, [note, `*${t(lang, g)}*`, lines.join("\n") || t(lang, "cfg_card_empty"), t(lang, "cfg_card_type_hint")]),
    markup: { inline_keyboard: rows },
  };
}

async function handleConfigTap(ctx: Ctx, data: string): Promise<CardTap> {
  const lang = freshCfg(ctx).lang;
  const [, act, a1, a2] = data.split(":");
  if (act === "g") return { toast: "", card: buildConfigGroup(ctx, Number(a1)) };
  if (act === "i") return { toast: plain(t(lang, CONFIG_SCHEMA[a1]?.desc || a1)) }; // a label row: what the key does
  const backTo = (key: string): Card => {
    const gi = groupNames().findIndex(g => (CONFIG_GROUPS[g] || []).includes(key));
    return gi >= 0 ? buildConfigGroup(ctx, gi) : buildConfigHome(ctx);
  };
  if (act === "t" || act === "v" || act === "p") {
    if (!(await mayChange(ctx))) return locked(ctx);
    if (act === "p") {
      const preset = CONFIG_PRESETS[a1];
      if (!preset) return { toast: "", card: buildConfigHome(ctx) };
      saveChatConfig(ctx, { ...ctx.chatData.config, ...preset.config });
      noteChange(ctx, t(lang, "note_preset", a1));
      return { toast: plain(t(lang, "cfg_preset_applied", a1, t(lang, preset.desc))), card: buildConfigHome(ctx) };
    }
    const key = a1;
    if (!CONFIG_SCHEMA[key]) return { toast: "", card: buildConfigHome(ctx) };
    const cur = freshCfg(ctx)[key];
    let raw: string;
    if (act === "t") raw = cur ? "off" : "on";
    else {
      const v = cfgChoices(key, cur)[Number(a2)];
      if (v === undefined) return { toast: "", card: backTo(key) }; // a stale card — just redraw it
      raw = v === "" ? "auto" : String(v);
    }
    const res = setConfigParam(ctx, key, raw);
    return { toast: plain(res), card: backTo(key) };
  }
  return { toast: "", card: buildConfigHome(ctx) };
}

/* ---------- models + reasoning (/model) ---------- */
// Two reasoning roles, each with its own switch + level: the chat model (replies, photos, pack commands) and the
// summary model (/summary, the daily digest, fact curation). `rz:<c|s>:<choice>`, `rz:x` = a row's label. The card
// reads what each model can do (getReasoningMeta), so after a tap or a model switch it is accurate.
type ReasoningRole = "chat" | "summary";
const ROLE_KEYS: Record<ReasoningRole, { on: string; eff: string; code: string }> = {
  chat: { on: "reasoning", eff: "reasoning_effort", code: "c" },
  summary: { on: "summary_reasoning", eff: "summary_reasoning_effort", code: "s" },
};
const roleModel = (cfg: BotConfig, role: ReasoningRole): string => role === "summary" ? (cfg.summaryModel || cfg.openrouterModel) : cfg.openrouterModel;

// "🤔 Reasoning: on · level medium" + what the model can do + what actually goes out when it differs.
function roleReasoningText(lang: string, cfg: BotConfig, role: ReasoningRole, meta: ReasoningMeta | null): string {
  const k = ROLE_KEYS[role];
  const on = !!cfg[k.on], want = String(cfg[k.eff] || "");
  const plan = planReasoning(meta, on, want);
  const lines = [t(lang, "model_reasoning_line", reasoningLabel(lang, on, want))];
  const levels = effortLevels(meta);
  if (meta && (levels.length || meta.mandatory)) {
    lines.push(t(lang, "model_reasoning_caps", levels.join(" · ") || "—", meta.defaultEffort || "—", meta.mandatory ? t(lang, "model_reasoning_mandatory") : ""));
  }
  if (plan.forced) lines.push(t(lang, "model_reasoning_forced", plan.effort));
  else if (on && want && plan.effort !== want) lines.push(t(lang, "model_reasoning_snap", want, plan.effort));
  return lines.join("\n");
}

// A label row + a row of choices: off (when the model allows it), the model's own levels (a generic set when
// unknown), auto. ✅ marks what actually goes out.
function roleKeyboard(lang: string, cfg: BotConfig, role: ReasoningRole, meta: ReasoningMeta | null): Btn[][] {
  const k = ROLE_KEYS[role];
  const on = !!cfg[k.on], want = String(cfg[k.eff] || "");
  const plan = planReasoning(meta, on, want);
  const mark = plan.forced ? plan.effort : !on ? "off" : !want ? "auto" : plan.effort;
  const levels = effortLevels(meta);
  const choices = [...(meta?.mandatory ? [] : ["off"]), ...(levels.length ? levels : ["low", "medium", "high"]), "auto"];
  const label = (c: string): string => c === "off" ? t(lang, "model_kb_off")
    : c === "auto" ? t(lang, "model_kb_auto", meta?.defaultEffort ? ` (${meta.defaultEffort})` : "") : c;
  return [
    [btn(t(lang, "model_kb_role_" + role), "rz:x")],
    choices.map(c => btn((c === mark ? "✅ " : "") + label(c), `rz:${k.code}:${c}`)),
  ];
}

export async function buildModelCard(ctx: Ctx, note = ""): Promise<Card> {
  const cfg = freshCfg(ctx);
  const lang = cfg.lang;
  const chatModel = cfg.openrouterModel;
  const sumModel = roleModel(cfg, "summary");
  const visModel = cfg.visionModel && cfg.visionModel !== chatModel ? cfg.visionModel : "";
  const [chatMeta, sumMeta, chatInfo, visInfo, sumInfo, usage] = await Promise.all([
    getReasoningMeta(cfg, chatModel),
    getReasoningMeta(cfg, sumModel),
    fetchModelPrice(cfg, chatModel),
    visModel ? fetchModelPrice(cfg, visModel) : Promise.resolve(""),
    sumModel !== chatModel ? fetchModelPrice(cfg, sumModel) : Promise.resolve(""),
    fetchOpenRouterUsage(cfg),
  ]);
  const block = (...lines: string[]): string => lines.filter(Boolean).join("\n");
  const broken = brokenLevel(ctx.chatData.config);
  return {
    text: cardText(ctx, [
      note,
      broken ? t(lang, "model_card_broken", ctx.cfg.botName, broken, BREAK_MAX_LEVEL, brokenMinutesLeft(ctx)) : "",
      t(lang, "model_card_title"),
      block(t(lang, "model_card_chat", chatModel, ctx.chatData.config?.model ? "" : t(lang, "model_card_default")), chatInfo, roleReasoningText(lang, cfg, "chat", chatMeta)),
      visModel ? block(t(lang, "model_card_vision", visModel), visInfo, t(lang, "model_card_vision_thinks")) : t(lang, "model_card_vision_same"),
      block(sumModel !== chatModel ? t(lang, "model_card_summary", sumModel) : t(lang, "model_card_summary_same"), sumInfo, roleReasoningText(lang, cfg, "summary", sumMeta)),
      block(usage, (Number(ctx.chatData.spend) || 0) > 0 ? t(lang, "model_spent", Number(ctx.chatData.spend).toFixed(4), ctx.chatData.spendCount) : ""),
      t(lang, "model_card_hint"),
    ]),
    markup: { inline_keyboard: [
      ...roleKeyboard(lang, cfg, "chat", chatMeta), ...roleKeyboard(lang, cfg, "summary", sumMeta),
      breakRow(lang, broken),
      navRow(lang),
    ] },
  };
}

// The joke row: «Break» when whole; «Break harder» (until the max) + «Fix» while broken.
function breakRow(lang: string, level: number): Btn[] {
  if (!level) return [btn(t(lang, "model_kb_break"), "rz:break")];
  return [
    ...(level < BREAK_MAX_LEVEL ? [btn(t(lang, "model_kb_break_more"), "rz:break")] : []),
    btn(t(lang, "model_kb_fix"), "rz:fix"),
  ];
}
const brokenMinutesLeft = (ctx: Ctx): number => Math.max(1, Math.ceil(((Number(ctx.chatData.config?.broken_until) || 0) - Date.now()) / 60_000));

// Set a role's reasoning from a button or `/model [summary] reasoning <v>` (on|off|auto|<level>). A level the
// model doesn't have, or `off` on a model that can't stop thinking, is refused with what it CAN do.
export async function applyReasoningChoice(ctx: Ctx, role: ReasoningRole, v: string): Promise<{ ok: boolean; note: string }> {
  const cfg = freshCfg(ctx);
  const lang = cfg.lang;
  const k = ROLE_KEYS[role];
  const model = roleModel(cfg, role);
  const meta = await getReasoningMeta(cfg, model);
  const levels = effortLevels(meta);
  const conf = { ...ctx.chatData.config };
  if (v === "on") conf[k.on] = true;
  else if (v === "off") {
    if (meta?.mandatory) return { ok: false, note: t(lang, "model_reasoning_cant_off", model, levels[0] || "low") };
    conf[k.on] = false;
  } else if (v === "auto") { conf[k.on] = true; conf[k.eff] = ""; }
  else if (REASONING_EFFORTS.includes(v)) {
    if (levels.length && !levels.includes(v)) return { ok: false, note: t(lang, "model_reasoning_unsupported", model, v, levels.join(" · ")) };
    conf[k.on] = true; conf[k.eff] = v;
  } else return { ok: false, note: t(lang, "model_reasoning_bad", ["on", "off", "auto", ...REASONING_EFFORTS].join(" · "), role === "summary" ? "summary " : "") };
  saveChatConfig(ctx, conf);
  const label = reasoningLabel(lang, !!conf[k.on], String(conf[k.eff] ?? cfg[k.eff] ?? ""));
  noteChange(ctx, `${cfgLabel(lang, k.on)}: ${label}`);
  return { ok: true, note: t(lang, "model_reasoning_set", t(lang, "reasoning_scope_" + role), label) };
}

async function handleModelTap(ctx: Ctx, data: string): Promise<CardTap> {
  const lang = freshCfg(ctx).lang;
  if (data === "rz:home") return { toast: "", card: await buildModelCard(ctx) };
  if (data === "rz:x") return { toast: t(lang, "model_kb_pick") };
  if (!(await mayChange(ctx))) return locked(ctx);
  // The joke button, for real: each «Break» raises the chat's break level (1..BREAK_MAX_LEVEL) for
  // BREAK_DURATION_MS — while broken the bot's replies come out glitched (the prompt line + glitchText in
  // sendAndStore) — and the card turns into a fake crash screen. «Fix» (or the timeout) mends it. State =
  // reserved non-schema config keys (break_count / broken_level / broken_until, like `aliases`); the lines are
  // i18n lists, so a pack re-voices them.
  if (data === "rz:break") {
    const now = Date.now();
    const n = (Number(ctx.chatData.config?.break_count) || 0) + 1;
    const level = Math.min(BREAK_MAX_LEVEL, brokenLevel(ctx.chatData.config, now) + 1);
    saveChatConfig(ctx, { ...ctx.chatData.config, break_count: n, broken_level: level, broken_until: now + BREAK_DURATION_MS });
    noteChange(ctx, t(lang, "note_broke", level, BREAK_MAX_LEVEL));
    return {
      toast: pickOne(tList(lang, "model_break_toasts")),
      card: {
        text: t(lang, "model_broken", ctx.cfg.botName, pickOne(tList(lang, "model_broken_errors")), n, level, BREAK_MAX_LEVEL, Math.round(BREAK_DURATION_MS / 60_000)),
        markup: { inline_keyboard: [breakRow(lang, level)] },
      },
    };
  }
  if (data === "rz:fix") {
    saveChatConfig(ctx, { ...ctx.chatData.config, broken_level: 0, broken_until: 0 });
    noteChange(ctx, t(lang, "note_fixed"));
    return { toast: pickOne(tList(lang, "model_fix_toasts")), card: await buildModelCard(ctx) };
  }
  const m = data.match(/^rz:([cs]):([a-z]+)$/);
  if (!m) return { toast: t(lang, "model_kb_pick") };
  const r = await applyReasoningChoice(ctx, m[1] === "s" ? "summary" : "chat", m[2]);
  return { toast: plain(r.note), card: await buildModelCard(ctx) };
}

/* ---------- memory (/memory) ---------- */

// The slices `/memory forget <target>` and the card's «Forget…» wipe (aliases → the canonical target).
export const FORGET_TARGETS = ["history", "memory", "role", "state", "cache", "spend", "all"];
const FORGET_ALIASES: Record<string, string> = { facts: "memory", mood: "state", photos: "cache" };

// Wipe a slice of the chat (or `all`). Returns the reply text, or null for an unknown target.
export async function forgetChat(ctx: Ctx, target: string): Promise<string | null> {
  const lang = freshCfg(ctx).lang;
  const tg = FORGET_ALIASES[target] || target;
  if (!FORGET_TARGETS.includes(tg)) return null;
  const hit = (k: string): boolean => tg === "all" || tg === k;
  if (hit("history")) {
    ctx.chatData._summary = "";
    ctx.chatData._dailyUptoId = 0; // reset the summary boundaries (the id autoincrement is not reused)
    ctx.chatData._cmdUptoId = 0;
    ctx.chatData._cmdDay = "";
    ctx.chatData._memUptoId = 0;   // history gone → re-curate facts from scratch
    await clearChatHistory(ctx);   // history=[] + _dirty + DELETE rows from D1
  }
  if (hit("memory")) {
    ctx.chatData._memUptoId = 0;
    await clearMemories(ctx);      // facts + their vectors mem:<chatId>
  }
  if (hit("role")) ctx.chatData.role = null;
  if (hit("state")) ctx.chatData.personaState = getPersonaStateDefaults();
  if (hit("cache")) ctx.chatData.photoCache = {};
  if (hit("spend")) { ctx.chatData.spend = 0; ctx.chatData.spendCount = 0; }
  ctx.chatData._dirty = true;      // persist the chats-row resets (clear* set it only for history/facts)
  noteChange(ctx, t(lang, "note_forgot", t(lang, "mem_kb_forget_" + tg)));
  return t(lang, tg === "all" ? "mem_forgotten" : "mem_forget_" + tg);
}

export async function buildMemoryHome(ctx: Ctx, note = ""): Promise<Card> {
  const cfg = freshCfg(ctx);
  const lang = cfg.lang;
  const facts = await listMemories(ctx.env, ctx.chatId);
  const hist = ctx.chatData.history || [];
  return {
    text: cardText(ctx, [note, t(lang, "mem_card_title"),
      t(lang, "mem_card_status", hist.length, historyChars(hist), formatCfgValue(lang, "history_chars", cfg.history_chars), facts.length, Object.keys(ctx.chatData.photoCache || {}).length, t(lang, cfg.rag ? "cfg_on" : "cfg_off")),
      cfg.rag ? "" : t(lang, "mem_hint_notes").trim(), t(lang, "mem_card_hint")]),
    markup: { inline_keyboard: [
      [btn(t(lang, "mem_kb_facts", facts.length), "mm:l:0"), btn(t(lang, "mem_kb_forget"), "mm:f")],
      [btn(t(lang, "mem_kb_settings"), `cf:g:${configGroupIndex("cfg_group_rag")}`)],
      navRow(lang),
    ] },
  };
}

// A page of facts (newest last, numbered as in `/memory list`), with a 🗑 per fact and ◀ ▶ paging.
async function buildMemoryList(ctx: Ctx, page: number, note = ""): Promise<Card> {
  const cfg = freshCfg(ctx);
  const lang = cfg.lang;
  const facts = await listMemories(ctx.env, ctx.chatId);
  const pages = Math.max(1, Math.ceil(facts.length / MEMORY_CARD_PAGE));
  const p = Math.min(Math.max(0, page), pages - 1);
  const start = p * MEMORY_CARD_PAGE;
  const slice = facts.slice(start, start + MEMORY_CARD_PAGE);
  const lines = slice.map((m, j) => `${start + j + 1}. ${m.source === "manual" ? "✍️" : "🤖"} ${m.text.length > 160 ? m.text.slice(0, 157) + "…" : m.text} _(${tzStamp(Number(m.created_at) || 0, cfg.timezone).slice(0, 10)})_`);
  const rows: Btn[][] = chunk(slice.map((m, j) => btn(`🗑 ${start + j + 1}`, `mm:d:${m.id}:${p}`)), 3);
  if (pages > 1) rows.push([
    btn(p > 0 ? "◀" : " ", p > 0 ? `mm:l:${p - 1}` : `mm:l:${p}`),
    btn(`${p + 1}/${pages}`, `mm:l:${p}`),
    btn(p < pages - 1 ? "▶" : " ", p < pages - 1 ? `mm:l:${p + 1}` : `mm:l:${p}`),
  ]);
  rows.push([btn(t(lang, "mem_kb_back"), "mm:home"), ...navRow(lang)]);
  return {
    text: cardText(ctx, [note, t(lang, "mem_card_facts_title", p + 1, pages, facts.length), lines.join("\n") || t(lang, "mem_card_no_facts")]),
    markup: { inline_keyboard: rows },
  };
}

function buildForgetMenu(ctx: Ctx): Card {
  const lang = freshCfg(ctx).lang;
  return {
    text: cardText(ctx, [t(lang, "mem_card_forget_title"), t(lang, "mem_card_forget_hint")]),
    markup: { inline_keyboard: [
      ...chunk(FORGET_TARGETS.map(tg => btn(t(lang, "mem_kb_forget_" + tg), `mm:f:${tg}`)), 3),
      [btn(t(lang, "mem_kb_back"), "mm:home"), ...navRow(lang)],
    ] },
  };
}

async function handleMemoryTap(ctx: Ctx, data: string): Promise<CardTap> {
  const lang = freshCfg(ctx).lang;
  const [, act, a1, a2] = data.split(":");
  if (act === "home") return { toast: "", card: await buildMemoryHome(ctx) };
  if (act === "l") return { toast: "", card: await buildMemoryList(ctx, Number(a1) || 0) };
  if (act === "f" && !a1) return { toast: "", card: buildForgetMenu(ctx) };
  if (act === "f") {
    // A destructive step always asks once more.
    return { toast: "", card: {
      text: cardText(ctx, [t(lang, "mem_card_forget_q", t(lang, "mem_kb_forget_" + a1))]),
      markup: { inline_keyboard: [[btn(t(lang, "mem_kb_yes_forget"), `mm:fy:${a1}`), btn(t(lang, "mem_kb_cancel"), "mm:f")]] },
    } };
  }
  if (act === "d") {
    const fact = (await listMemories(ctx.env, ctx.chatId)).find(m => m.id === Number(a1));
    if (!fact) return { toast: "", card: await buildMemoryList(ctx, Number(a2) || 0) };
    return { toast: "", card: {
      text: cardText(ctx, [t(lang, "mem_card_fact_del_q", fact.text)]),
      markup: { inline_keyboard: [[btn(t(lang, "mem_kb_yes_delete"), `mm:dy:${a1}:${a2}`), btn(t(lang, "mem_kb_cancel"), `mm:l:${a2}`)]] },
    } };
  }
  if (act === "fy" || act === "dy") {
    if (!(await mayChange(ctx))) return locked(ctx);
    if (act === "fy") {
      const res = await forgetChat(ctx, a1);
      return { toast: plain(res || ""), card: await buildMemoryHome(ctx, res || "") };
    }
    const gone = await deleteMemory(ctx, Number(a1));
    if (gone) noteChange(ctx, t(lang, "note_fact_deleted"));
    return { toast: t(lang, gone ? "mem_card_deleted" : "mem_card_not_found"), card: await buildMemoryList(ctx, Number(a2) || 0) };
  }
  return { toast: "", card: await buildMemoryHome(ctx) };
}

/* ---------- role (/rp) ---------- */

// Ready roles: the i18n list `rp_presets` of "Label|role text" lines — a pack re-voices them.
const rolePresets = (lang: string): { label: string; text: string }[] =>
  tList(lang, "rp_presets").map(s => { const i = s.indexOf("|"); return i > 0 ? { label: s.slice(0, i).trim(), text: s.slice(i + 1).trim() } : null; })
    .filter((x): x is { label: string; text: string } => !!x);

export function buildRoleCard(ctx: Ctx, note = ""): Card {
  const lang = freshCfg(ctx).lang;
  const role = ctx.chatData.role;
  const presets = rolePresets(lang);
  const rows: Btn[][] = chunk(presets.map((p, i) => btn((role === p.text ? "✅ " : "") + p.label, `rp:s:${i}`)), 2);
  if (role) rows.push([btn(t(lang, "rp_kb_reset"), "rp:x")]);
  rows.push(navRow(lang));
  return {
    text: cardText(ctx, [note, t(lang, "rp_card_title"), role ? t(lang, "rp_card_current", role) : t(lang, "rp_card_default"), t(lang, "rp_card_hint")]),
    markup: { inline_keyboard: rows },
  };
}

async function handleRoleTap(ctx: Ctx, data: string): Promise<CardTap> {
  const lang = freshCfg(ctx).lang;
  const [, act, a1] = data.split(":");
  if (act === "s" || act === "x") {
    if (!(await mayChange(ctx))) return locked(ctx);
    if (act === "x") {
      setRole(ctx, null);
      noteChange(ctx, t(lang, "note_role_reset"));
      return { toast: plain(t(lang, "rp_reset")), card: buildRoleCard(ctx) };
    }
    const p = rolePresets(lang)[Number(a1)];
    if (!p) return { toast: "", card: buildRoleCard(ctx) };
    setRole(ctx, p.text);
    noteChange(ctx, t(lang, "note_role", p.label));
    return { toast: p.label, card: buildRoleCard(ctx) };
  }
  return { toast: "", card: buildRoleCard(ctx) };
}

/* ---------- the router ---------- */

export async function handleCardCallback(ctx: Ctx, data: string): Promise<CardTap> {
  if (data === "x") return { toast: "", close: true };
  const kind = data.split(":")[0];
  if (kind === "in") return handleHubTap(ctx, data);
  if (kind === "cf") return handleConfigTap(ctx, data);
  if (kind === "rz") return handleModelTap(ctx, data);
  if (kind === "mm") return handleMemoryTap(ctx, data);
  if (kind === "rp") return handleRoleTap(ctx, data);
  return { toast: "" };
}
