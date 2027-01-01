import { ROOTS_LIMIT, REQ_ID_LEN, SUMMARY_LINK_NAME_WINDOW, BREAK_MAX_LEVEL } from "./constants";
import { getPersona, getPersonaTexts, getAllFallbackTexts } from "./persona/registry";
import { t, DEFAULT_LANG } from "./i18n";
import type {
  BotConfig, ChatConfig, ChatData, CommandMode, Ctx, Env, HistoryItem, HistoryMeta,
  TgMessage, TgPhotoSize, TgSendResult, TgUser, Visual, VisualKind,
} from "./types";

export function visualFromMsg(m: TgMessage | null | undefined): Visual | null {
  if (!m) return null;
  if (Array.isArray(m.photo) && m.photo.length) {
    return { kind: "photo", photos: m.photo, emoji: "" };
  }
  if (m.sticker) {
    const s = m.sticker;
    const src = (s.is_animated || s.is_video) ? (s.thumbnail || s.thumb) : s;
    const photos: TgPhotoSize[] | null = src?.file_id
      ? [{ file_id: src.file_id, file_unique_id: src.file_unique_id || s.file_unique_id }]
      : null;
    return { kind: "sticker", photos, emoji: s.emoji || "" };
  }
  return null;
}

export function makeCtx(msg: TgMessage, env: Env, effectiveCfg: BotConfig, chatData: ChatData): Ctx {

  const text = msg.text || msg.caption || "";

  const own = visualFromMsg(msg);
  const rep = visualFromMsg(msg.reply_to_message);
  const v = own || rep;

  return {
    cfg: effectiveCfg,
    chatData,
    env,
    msg,
    chatId: msg.chat.id,
    replyTargetId: msg.message_id,
    textRaw: text,
    textLower: text.toLowerCase(),
    photo: v?.photos || null,
    hasPhoto: !!(v && v.photos),
    hasVisual: !!v,
    visualKind: (v?.kind || null) as VisualKind | null,
    stickerEmoji: v?.kind === "sticker" ? v.emoji : "",
    photoFromReply: !own && !!rep,
  };
}

export function visualLabel(ctx: Ctx): string {
  if (ctx.visualKind === "sticker") {
    return ctx.stickerEmoji ? t(ctx.cfg.lang, "vis_sticker_emoji", ctx.stickerEmoji) : t(ctx.cfg.lang, "vis_sticker");
  }
  return t(ctx.cfg.lang, "vis_photo");
}

export function visualNote(label: string, caption: string, desc: string): string {
  if (desc) return caption ? `[${label}: ${desc}] ${caption}` : `[${label}: ${desc}]`;
  return caption ? `[${label}] ${caption}` : `[${label}]`;
}

export function photoCacheKey(photos: TgPhotoSize[] | null | undefined): string | null {
  if (!Array.isArray(photos) || !photos.length) return null;
  const largest = photos[photos.length - 1];
  return largest?.file_unique_id || largest?.file_id || null;
}

export function shouldAnswer(text: string, msg: TgMessage, cfg: BotConfig): { answer: boolean; reason: string } {
  if (msg.chat && msg.chat.type === "private") return { answer: true, reason: "addressed" };
  if (messageMentionsBot(text, msg, cfg)) return { answer: true, reason: "addressed" };
  if (!cfg.random) return { answer: false, reason: "random_disabled" };
  const ok = Math.random() < cfg.answer_prob;
  return { answer: ok, reason: ok ? "random" : "skip" };
}

export function parseCommandAndArg(text: string, cfg: BotConfig): CommandMode {
  for (const { type, re } of cfg._cmdRegex) {
    const m = String(text || "").match(re);
    if (m) return { type, argText: stripBotMentions(String(text).slice(m[0].length), cfg) };
  }
  return { type: "llm", argText: "" };
}

export function unknownCommandName(text: string, cfg: BotConfig): string | null {
  const m = String(text || "").trim().match(/^\/([a-z0-9_]{1,32})(?:@([a-z0-9_]+))?(?:\s|$)/i);
  if (!m) return null;
  const target = (m[2] || "").toLowerCase();
  if (target && target !== cfg.botUsername.toLowerCase()) return null;
  return m[1].toLowerCase();
}

export function stripBotMentions(s: string, cfg: BotConfig): string {
  return s
    .replace(new RegExp(`@${escapeRegExp(cfg.botUsername)}\\b`, "gi"), "")
    .replace(/[^\S\n]+/g, " ")
    .trim();
}

export function stripBotAddressing(s: string, cfg: BotConfig): string {
  const words = (getPersona().wakeWords ?? []).map(w => w.toLowerCase()).filter(Boolean);
  return stripBotMentions(s, cfg)
    .split(/\s+/)
    .filter(tok => { const lt = tok.toLowerCase(); return !words.some(w => lt.includes(w)); })
    .join(" ")
    .trim();
}

export function parseRoots(s: string, cfg: BotConfig): string[] {
  return Array.from(new Set(
    stripBotMentions(s, cfg).toLowerCase().split(/[,\s]+/).filter(Boolean)
  )).slice(0, ROOTS_LIMIT);
}

export function historyChars(history: HistoryItem[] | undefined | null): number {
  return (history || []).reduce((sum, m) => sum + (m?.content || "").length, 0);
}

export function lastToken(t: string): string {
  return (String(t).toLowerCase().match(/[\p{L}\p{N}]+(?=[^\p{L}\p{N}]*$)/u) || [""])[0];
}

export function escapeRegExp(s: string): string {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function pickOne<T>(a: T[]): T {
  return Array.isArray(a) ? a[Math.floor(Math.random() * a.length)] : a;
}

export function newReqId(): string {
  return crypto.randomUUID().slice(0, REQ_ID_LEN);
}

export function messageMentionsBot(text: string, _msg: TgMessage, cfg: BotConfig): boolean {
  const s = String(text).toLowerCase();

  return s.includes("@" + cfg.botUsername) || (getPersona().wakeWords ?? []).some(w => s.includes(w));
}

export function resolveUserName(user: TgUser | null | undefined, chatAliases: Record<string, string> = {}): string | null {
  if (!user) return null;
  const uname = user.username && user.username.toLowerCase();

  const aliases = { ...(getPersona().usernameAliases ?? {}), ...chatAliases };
  if (uname && aliases[uname]) return aliases[uname];
  return user.first_name || null;
}

export function pickTargetName(msg: TgMessage, lang: string = DEFAULT_LANG, chatAliases: Record<string, string> = {}): string {
  return resolveUserName(msg.reply_to_message?.from, chatAliases)
      || resolveUserName(msg.from, chatAliases)
      || getPersonaTexts(lang).targetNameFallback;
}

export function pickRandomUserText(h: HistoryItem[], bot: string): string {
  const user = h.filter(m => m.role === "user" && !m.content.includes("@" + bot));
  return pickOne(user)?.content || "";
}

export function getReplyText(msg: TgMessage): string | null {
  return msg.reply_to_message?.text || null;
}

export function getUserName(msg: TgMessage, lang: string = DEFAULT_LANG, chatAliases: Record<string, string> = {}): string {
  return resolveUserName(msg.from, chatAliases) || t(lang, "name_user_fallback");
}

export function chatAliases(ctx: Ctx): Record<string, string> {
  return ctx.chatData.config.aliases ?? {};
}

export function chatTitleFromMsg(msg: TgMessage): string {
  const chat = msg.chat || {};
  if (chat.title) return chat.title;
  const f = msg.from || {};
  const name = [f.first_name, f.last_name].filter(Boolean).join(" ");
  const uname = f.username ? `@${f.username}` : "";
  return [name, uname].filter(Boolean).join(" ").trim();
}

const _tzFmtCache = new Map<string, Intl.DateTimeFormat>();
function tzFormatter(tz: string): Intl.DateTimeFormat {
  let fmt = _tzFmtCache.get(tz);
  if (!fmt) {
    const opts: Intl.DateTimeFormatOptions = {
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
    };
    try {
      fmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, ...opts });
    } catch {

      fmt = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC", ...opts });
    }
    _tzFmtCache.set(tz, fmt);
  }
  return fmt;
}

function tzFields(unixMs: number, tz: string): { year: string; month: string; day: string; hour: number; minute: string } {
  const parts = tzFormatter(tz).formatToParts(new Date(unixMs));
  const g = (t: string): string => parts.find(p => p.type === t)?.value || "";
  let hour = Number(g("hour"));
  if (!Number.isFinite(hour) || hour === 24) hour = 0;
  return { year: g("year"), month: g("month"), day: g("day"), hour, minute: g("minute") };
}

export function tzParts(unixMs: number, tz: string = "UTC"): { hour: number; day: string } {
  const f = tzFields(unixMs, tz);
  return { hour: f.hour, day: `${f.year}-${f.month}-${f.day}` };
}

export function getUserMeta(msg: TgMessage, chatAliases: Record<string, string> = {}): HistoryMeta {
  const f = msg.from || {};
  const meta: HistoryMeta = {
    message_id: msg.message_id,
    reply_message_id: msg.reply_to_message?.message_id,
    user_id: f.id,
    username: f.username,
    name: resolveUserName(msg.from, chatAliases) ?? f.first_name,
  };

  if (msg.media_group_id) meta.media_group_id = String(msg.media_group_id);
  const pk = photoCacheKey(msg.photo);
  if (pk) meta.photo_key = pk;
  return meta;
}

export function buildUserItem(msg: TgMessage, content: string, chatAliases: Record<string, string> = {}): HistoryItem {
  return { role: "user", content, meta: getUserMeta(msg, chatAliases) };
}

export function buildAssistantItem(content: string, cfg: BotConfig, replyId: number | undefined, sent: TgSendResult | null | undefined): HistoryItem {
  return {
    role: "assistant",
    content,
    meta: {
      message_id: sent?.result?.message_id,
      reply_message_id: replyId,
      user_id: cfg.botId,
      username: "@" + cfg.botUsername,
      name: cfg.botName,
    },
  };
}

export function tzStamp(unixMs: number, tz: string = "UTC"): string {
  const f = tzFields(unixMs, tz);
  return `${f.year}-${f.month}-${f.day} ${String(f.hour).padStart(2, "0")}:${f.minute}`;
}

export function formatWithMeta(item: HistoryItem, tz: string = "UTC"): string {
  const m: HistoryMeta = item.meta || {};

  const when = m.ts ? `; ${tzStamp(m.ts, tz)}` : "";
  return `[from:${m.name || "user"}${when}]\n${item.content || ""}`;
}

export function linkifySummaryTimes(text: string, items: HistoryItem[], chatId: number | string, tz: string = "UTC"): string {
  const sg = String(chatId).match(/^-100(\d+)$/);
  if (!sg) return text;
  const internal = sg[1];

  const byMinute: Record<string, { id: number; name: string }[]> = {};
  for (const it of items) {
    const id = it.meta?.message_id;
    const ts = it.meta?.ts;
    if (!id || !ts) continue;
    const hhmm = tzStamp(ts, tz).slice(11);
    (byMinute[hhmm] ||= []).push({ id, name: String(it.meta?.name || "").toLowerCase() });
  }
  if (!Object.keys(byMinute).length) return text;

  return text.replace(/\b(\d{1,2}):(\d{2})\b/g, (whole: string, h: string, mm: string, offset: number) => {
    const cands = byMinute[`${h.padStart(2, "0")}:${mm}`];
    if (!cands) return whole;
    const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
    const before = text.slice(Math.max(lineStart, offset - SUMMARY_LINK_NAME_WINDOW), offset).toLowerCase();
    let best = cands[0], bestPos = -1;
    for (const c of cands) {
      const p = c.name ? before.lastIndexOf(c.name) : -1;
      if (p > bestPos) { bestPos = p; best = c; }
    }
    return `[${whole}](https://t.me/c/${internal}/${best.id})`;
  });
}

export function sortSummaryTopics(text: string, items: HistoryItem[], tz: string = "UTC"): string {
  const blocks = text.trim().split(/\n[ \t]*\n/);
  if (blocks.length < 2) return text;
  const firstIdx: Record<string, number> = {};
  items.forEach((it, i) => {
    const ts = it.meta?.ts;
    if (!ts) return;
    const hhmm = tzStamp(ts, tz).slice(11);
    if (!(hhmm in firstIdx)) firstIdx[hhmm] = i;
  });
  const keyed: { block: string; key: number }[] = [];
  for (const block of blocks) {
    const m = block.split("\n")[0].match(/\b(\d{1,2}):(\d{2})\b/);
    const key = m ? firstIdx[`${m[1].padStart(2, "0")}:${m[2]}`] : undefined;
    if (key === undefined) return text;
    keyed.push({ block, key });
  }
  return keyed.sort((a, b) => a.key - b.key).map(k => k.block).join("\n\n");
}

export function appendPrevSummaryLink(text: string, chatId: number | string, prevMsgId: number, label: string): string {
  if (!prevMsgId) return text;
  const sg = String(chatId).match(/^-100(\d+)$/);
  if (!sg) return text;
  return `${text}\n\n[${label}](https://t.me/c/${sg[1]}/${prevMsgId})`;
}

export function isFallbackMessage(text: string): boolean {
  return getAllFallbackTexts().includes(String(text).trim());
}

export function brokenLevel(config: ChatConfig | undefined, now: number = Date.now()): number {
  const until = Number(config?.broken_until) || 0;
  if (until <= now) return 0;
  return Math.min(BREAK_MAX_LEVEL, Math.max(0, Math.trunc(Number(config?.broken_level) || 0)));
}

const ZALGO = ["̶", "̷", "̸", "̴", "̵"];
export function glitchText(text: string, level: number, noise: string[] = [], rnd: () => number = Math.random): string {
  if (level <= 0 || !text.trim()) return text;
  const words = text.split(" ");
  const at = (n: number): number => Math.floor(rnd() * n);
  const touch = (times: number, f: (w: string) => string): void => {
    for (let i = 0; i < times; i++) {
      const j = at(words.length);
      if (/\p{L}{3,}/u.test(words[j])) words[j] = f(words[j]);
    }
  };
  const letters = (w: string, f: (ch: string) => string): string => [...w].map(ch => /\p{L}/u.test(ch) ? f(ch) : ch).join("");
  touch(1, w => `${w} ${w}`);
  touch(1 + level, w => { const ch = [...w]; const k = at(ch.length); if (/\p{L}/u.test(ch[k])) ch[k] = "█"; return ch.join(""); });
  if (level >= 2) {
    touch(level, w => { const c = [...w][0]; return /\p{L}/u.test(c) ? `${c}-${c}-${w}` : w; });
    if (noise.length) words.splice(at(words.length + 1), 0, noise[at(noise.length)]);
  }
  if (level >= 3) {
    touch(3, w => w.toUpperCase());
    touch(3, w => letters(w, ch => ch + ZALGO[at(ZALGO.length)]));
  }
  return words.join(" ");
}

export function isAdminUser(ctx: Ctx): boolean {
  const who = (ctx.msg?.from?.username || "").toLowerCase();
  const fromId = ctx.msg?.from?.id;
  return (!!who && ctx.cfg.adminUsernames.includes(who)) || (fromId != null && ctx.cfg.adminUserIds.includes(Number(fromId)));
}
