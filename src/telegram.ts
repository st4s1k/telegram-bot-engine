/* ================= TELEGRAM ================= */
// Telegram output: converting our "lightweight" markup to MarkdownV2, sending with a
// fallback to plain, the "typing" indicator, splitting long messages, writing to history.

import { TELEGRAM_MSG_LIMIT, GETFILE_TIMEOUT_MS, TYPING_INTERVAL_MS } from "./constants";
import { t, tList, DEFAULT_LANG, LOCALES } from "./i18n";
import { isFallbackMessage, buildAssistantItem, brokenLevel, glitchText } from "./utils";
import { modeSignature } from "./prompts";
import { appendHistory } from "./storage";
import { traceEvent, traceRaw } from "./trace";
import { getAllCommands } from "./persona/registry";
import type { Ctx, Env, TgReplyMarkup, TgSendResult } from "./types";

// All MarkdownV2 special characters that require escaping in plain text.
export const MDV2_SPECIALS = /[_*[\]()~`>#+\-=|{}.!\\]/g;

// Converts our "lightweight" Markdown into valid MarkdownV2, preserving intentional
// markup and escaping everything else (stray special characters in text/names/LLM output).
// Supported: *bold*, _italic_, ~strikethrough~, ||spoiler||, `code`, ```block```,
// [text](link). We don't touch command templates — the converter works transparently on send.
export function toMarkdownV2(text: string): string {
  const src = String(text ?? "");
  let out = "";
  let i = 0;

  const escPlain = (s: string): string => s.replace(MDV2_SPECIALS, "\\$&"); // plain text
  const escCode = (s: string): string => s.replace(/[`\\]/g, "\\$&");        // inside code
  const escLinkUrl = (s: string): string => s.replace(/[)\\]/g, "\\$&");     // inside link url

  // Inside a STYLED span (*bold*/_italic_/~strike~/||spoiler||) we still escape plain text, but we must
  // PRESERVE a nested `[text](url)` link — Telegram allows a text_link inside those entities (e.g. a /summary
  // header `*…[17:04](deep-link)…*`), and escaping its brackets would render the link as raw `[17:04](url)`.
  // Only links are preserved (code/pre may NOT nest inside bold per Telegram, so backticks stay escaped, and
  // we don't reopen markers — so stray `*_~|` inside the span keep escaping exactly as before).
  const escInline = (s: string): string => {
    let r = "";
    let j = 0;
    while (j < s.length) {
      if (s[j] === "[") {
        const m = s.slice(j).match(/^\[([^\]\n]+)\]\(([^)\n]+)\)/);
        if (m) { r += "[" + escPlain(m[1]) + "](" + escLinkUrl(m[2]) + ")"; j += m[0].length; continue; }
      }
      r += escPlain(s[j]);
      j++;
    }
    return r;
  };

  while (i < src.length) {
    const ch = src[i];
    const rest = src.slice(i);

    // Multi-line code block: ```...```
    if (rest.startsWith("```")) {
      const end = src.indexOf("```", i + 3);
      if (end > i) {
        out += "```" + escCode(src.slice(i + 3, end)) + "```";
        i = end + 3;
        continue;
      }
    }

    // Spoiler: ||...||
    if (rest.startsWith("||")) {
      const end = src.indexOf("||", i + 2);
      const inner = end > i ? src.slice(i + 2, end) : "";
      if (end > i && inner.length > 0 && !inner.includes("\n")) {
        out += "||" + escInline(inner) + "||";
        i = end + 2;
        continue;
      }
    }

    // Link: [text](url)
    if (ch === "[") {
      const m = rest.match(/^\[([^\]\n]+)\]\(([^)\n]+)\)/);
      if (m) {
        out += "[" + escPlain(m[1]) + "](" + escLinkUrl(m[2]) + ")";
        i += m[0].length;
        continue;
      }
    }

    // Inline code: `...`
    if (ch === "`") {
      const end = src.indexOf("`", i + 1);
      if (end > i) {
        out += "`" + escCode(src.slice(i + 1, end)) + "`";
        i = end + 1;
        continue;
      }
    }

    // Bold *...*, italic _..._, strikethrough ~...~ — a paired marker on a single line.
    if (ch === "*" || ch === "_" || ch === "~") {
      const end = src.indexOf(ch, i + 1);
      const inner = end > i ? src.slice(i + 1, end) : "";
      if (end > i && inner.length > 0 && !inner.includes("\n")) {
        out += ch + escInline(inner) + ch;
        i = end + 1;
        continue;
      }
    }

    // Ordinary character — escape it if it's a special character.
    out += escPlain(ch);
    i++;
  }
  return out;
}

// Leaves the chat (Telegram leaveChat) — the hidden admin /leave. True only on Telegram's ok; never throws.
export async function leaveChat(token: string | undefined, chatId: number): Promise<boolean> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/leaveChat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId }),
      signal: AbortSignal.timeout(GETFILE_TIMEOUT_MS),
    });
    const data: any = await res.json().catch(() => null);
    if (!data?.ok) console.warn("leaveChat failed", { chatId, description: data?.description });
    return !!data?.ok;
  } catch (e: any) {
    console.warn("leaveChat threw", { chatId, err: e?.message || e });
    return false;
  }
}

// Shows the "bot is typing…" indicator in the chat. An instant reaction while the model thinks.
// The action lives ~5s in Telegram; for long replies that's enough as a "bot is alive" signal.
export async function sendTyping(ctx: Ctx): Promise<void> {
  try {
    await fetch(`https://api.telegram.org/bot${ctx.cfg.telegramToken}/sendChatAction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: ctx.chatId, action: "typing" }),
      signal: AbortSignal.timeout(GETFILE_TIMEOUT_MS),
    });
  } catch (e: any) {
    console.warn("sendChatAction failed", { err: e?.message || e });
  }
}

// Keep the "typing…" indicator alive for a long reasoning call (Telegram drops it after ~5s).
export async function withTyping<T>(ctx: Ctx, fn: () => Promise<T>): Promise<T> {
  await sendTyping(ctx);
  const timer = setInterval(() => { void sendTyping(ctx); }, TYPING_INTERVAL_MS);
  try {
    return await fn();
  } finally {
    clearInterval(timer);
  }
}

export async function sendTelegramMessage(token: string | undefined, chatId: number, text: string, replyToId: number | undefined, replyMarkup?: TgReplyMarkup): Promise<TgSendResult | null> {
  return postText(token, "sendMessage", chatId, text, {
    reply_to_message_id: replyToId,
    allow_sending_without_reply: true,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
}

// Rewrites a message we sent (the /model card after a button tap), keyboard included. "Message is not modified"
// (the tap changed nothing) counts as success — otherwise the plain-text fallback would strip the formatting.
export async function editTelegramMessage(token: string | undefined, chatId: number, messageId: number, text: string, replyMarkup?: TgReplyMarkup): Promise<TgSendResult | null> {
  return postText(token, "editMessageText", chatId, text, { message_id: messageId, ...(replyMarkup ? { reply_markup: replyMarkup } : {}) });
}

// Closes a button tap: Telegram shows `text` as a short toast (and stops the button's spinner). Never throws.
export async function answerCallbackQuery(token: string | undefined, callbackId: string, text = ""): Promise<void> {
  try {
    await fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ callback_query_id: callbackId, ...(text ? { text: text.slice(0, 200) } : {}) }),
      signal: AbortSignal.timeout(GETFILE_TIMEOUT_MS),
    });
  } catch (e: any) {
    console.warn("answerCallbackQuery failed", { err: e?.message || e });
  }
}

// Removes one of our messages (a card's «✖️ Close»). Never throws; false when Telegram refused (too old, etc.).
export async function deleteTelegramMessage(token: string | undefined, chatId: number, messageId: number): Promise<boolean> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/deleteMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId }),
      signal: AbortSignal.timeout(GETFILE_TIMEOUT_MS),
    });
    const data: any = await res.json().catch(() => null);
    return !!data?.ok;
  } catch (e: any) {
    console.warn("deleteMessage failed", { err: e?.message || e });
    return false;
  }
}

// A member's status in a chat ("creator" / "administrator" / "member" / …), or "" when Telegram can't say.
export async function getChatMemberStatus(token: string | undefined, chatId: number, userId: number): Promise<string> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getChatMember`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, user_id: userId }),
      signal: AbortSignal.timeout(GETFILE_TIMEOUT_MS),
    });
    const data: any = await res.json().catch(() => null);
    return String(data?.result?.status || "");
  } catch (e: any) {
    console.warn("getChatMember failed", { err: e?.message || e });
    return "";
  }
}

// The shared two-attempt text POST (sendMessage / editMessageText): MarkdownV2 first, then plain text.
// `extra` rides in both bodies (reply target, message_id, reply_markup…).
async function postText(token: string | undefined, method: string, chatId: number, text: string, extra: Record<string, unknown>): Promise<TgSendResult | null> {
  const url = `https://api.telegram.org/bot${token}/${method}`;
  const baseBody = { chat_id: chatId, ...extra };
  const notModified = (d: any): boolean => !d?.ok && /message is not modified/i.test(String(d?.description || ""));

  // Normalize our lightweight markup before conversion: ** → * (bold),
  // headings ##/###/#### → bold (Telegram has no concept of headings).
  const normalized = String(text || "")
    .replace(/\*\*/g, "*")
    .replace(/^#{2,4} /gm, "*");

  if (!normalized.trim()) {
    console.warn("Telegram send: empty text after normalize", { chatId, original: String(text).slice(0, 200) });
    return null;
  }

  // Attempt 1: MarkdownV2 (via the converter — it escapes everything except paired markup).
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...baseBody, text: toMarkdownV2(normalized), parse_mode: "MarkdownV2" }),
      signal: AbortSignal.timeout(GETFILE_TIMEOUT_MS), // don't let a hung send hold the worker open
    });
    const data: any = await res.json().catch(() => null);
    if (data?.ok) return data;
    if (notModified(data)) return { ...data, ok: true };
    console.warn("Telegram MarkdownV2 send failed, falling back to plain", {
      chatId,
      status: res.status,
      description: data?.description,
    });
  } catch (e: any) {
    console.warn("Telegram MarkdownV2 send threw, falling back to plain", { chatId, err: e?.message });
  }

  // Attempt 2: plain text without parse_mode (in case the converter missed something).
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...baseBody, text: normalized }),
      signal: AbortSignal.timeout(GETFILE_TIMEOUT_MS),
    });
    const data: any = await res.json().catch(() => null);
    if (notModified(data)) return { ...data, ok: true };
    if (!data?.ok) {
      console.error("Telegram plain send failed", {
        chatId,
        status: res.status,
        description: data?.description,
        textPreview: normalized.slice(0, 200),
      });
    }
    return data;
  } catch (e: any) {
    console.error("Telegram plain send error:", e?.message || e);
    return null;
  }
}

export async function sendAndStore(ctx: Ctx, content: string, { skipHistory = false, replyMarkup }: { skipHistory?: boolean; replyMarkup?: TgReplyMarkup } = {}): Promise<TgSendResult | null> {
  const clean = String(content)
    // Remove [from:...] prefixes wherever they appear
    .replace(/\[from:[^\]\n]*\]\s*/gi, "")
    // Collapse triple+ line breaks into double ones
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (!clean) {
    console.warn("sendAndStore: empty content after cleanup", {
      chatId: ctx.chatId,
      original: String(content).slice(0, 300),
    });
    return null;
  }

  // On a fallback (LLM error/timeout) append a tappable `/retry` hint so the user can re-run in one tap
  // (Telegram makes the registered /retry command clickable). The hint goes only to the sent text — NOT to
  // history (a fallback is never stored anyway). `isFb` is computed once and reused for the history gate.
  const isFb = isFallbackMessage(clean);
  // A "broken" chat (the /model joke): the bot's own speech (stored replies, not tech/fallback output) goes out
  // mangled; history keeps the clean text, tagged with the mode (meta.mode), so other modes don't see it.
  const broken = !skipHistory && !isFb ? brokenLevel(ctx.chatData.config) : 0;
  const spoken = broken ? glitchText(clean, broken, tList(ctx.cfg.lang, "broken_noise")) : clean;
  const outText = isFb ? `${clean}\n\n${t(ctx.cfg.lang, "retry_hint")}` : spoken;

  // Split by the Telegram limit. The common single-chunk reply — without extra allocation/copy.
  // We cut on UTF-16 code units (the same way Telegram measures the limit), but we don't break a
  // surrogate pair — otherwise the boundary yields "lone" surrogates and the emoji turns into U+FFFD.
  const parts: string[] = [];
  if (outText.length <= TELEGRAM_MSG_LIMIT) {
    parts.push(outText);
  } else {
    let i = 0;
    while (i < outText.length) {
      let end = Math.min(i + TELEGRAM_MSG_LIMIT, outText.length);
      if (end < outText.length) {
        // Prefer a line break (then a space) in the chunk's second half — a hard cut mid-line could split a
        // `[text](url)` link (a long /summary digest did) or a word; links never span a line.
        const nl = outText.lastIndexOf("\n", end - 1);
        const sp = outText.lastIndexOf(" ", end - 1);
        const half = i + TELEGRAM_MSG_LIMIT / 2;
        if (nl >= half) end = nl + 1; else if (sp >= half) end = sp + 1;
        const c = outText.charCodeAt(end - 1);
        if (c >= 0xD800 && c <= 0xDBFF) end--; // the boundary landed on a high surrogate → its pair moves to the next chunk
      }
      parts.push(outText.slice(i, end));
      i = end;
    }
  }
  let lastSent: TgSendResult | null = null;
  const sendT0 = Date.now();
  for (let i = 0; i < parts.length; i++) {
    // Buttons (the /model card) ride on the last chunk — under the end of the message.
    lastSent = await sendTelegramMessage(ctx.cfg.telegramToken, ctx.chatId, parts[i], i === 0 ? ctx.replyTargetId : undefined, i === parts.length - 1 ? replyMarkup : undefined);
  }
  const stored = !skipHistory && !isFb && !!lastSent?.result?.message_id;
  await traceEvent(ctx, "send", { outcome: lastSent?.result?.message_id ? "ok" : "error", elapsedMs: Date.now() - sendT0, detail: { chunks: parts.length, len: outText.length, message_id: lastSent?.result?.message_id ?? null, fallback: isFb, stored } });
  // We do NOT write to history: technical replies (status of /config, /info commands, etc.) and
  // fallback errors — otherwise the model later "picks them up" as its own utterance. Also skip when the
  // send FAILED (lastSent has no result.message_id: both MarkdownV2 and plain attempts errored / non-ok) —
  // recording a reply the user never received would leave a phantom turn the model then "remembers" saying.
  // History stores `clean` (never the /retry hint).
  if (!skipHistory && !isFb && lastSent?.result?.message_id) {
    const item = buildAssistantItem(clean, ctx.cfg, ctx.replyTargetId, lastSent);
    // Said in a non-normal mode (a pack state, "broken") → tagged, so other modes don't see it (toLLMMessages).
    const mode = modeSignature(ctx);
    if (mode && item.meta) item.meta.mode = mode;
    await appendHistory(ctx, [item]);
  }
  return lastSent;
}

// Single point for reporting internal failures. The worker always returns 200 and swallows errors, so
// without this, failures are INVISIBLE (e.g. flushChatData silently stops writing state). Always — a structured
// console.error (visible in `wrangler tail`/logpush). For critical ones — also a ping to admins in Telegram,
// if ADMIN_CHAT_IDS is set (CSV, like ADMIN_USERNAMES); throttling via KV (1 alert per `where` in
// 10 min) so a systemic failure doesn't flood the admins. Best-effort: the report itself never throws.
export async function reportError(env: Env, where: string, err: any, opts: { critical?: boolean } = {}): Promise<void> {
  const msg = err?.message || String(err);
  console.error(`${where} failed`, { err: msg });
  await traceRaw(env, "system", undefined, "error", { kind: where, outcome: opts.critical ? "critical" : "logged", detail: { msg: String(msg).slice(0, 2000) } });
  if (!opts.critical) return;
  // CSV list of chat_id (negative ones — groups — are valid). Empty/no valid ones → log only.
  const adminChats = String(env.ADMIN_CHAT_IDS || "")
    .split(",").map(s => Number(s.trim())).filter(n => Number.isFinite(n) && n !== 0);
  if (!adminChats.length) return;
  try {
    // Throttle: 1 alert per `where` in 10 min. Fail-OPEN — if the KV read throws we still alert: a KV
    // outage is exactly when a critical failure must reach the admins, and over-alerting beats a silent
    // blackout. The throttle write is best-effort too (a missed write just means the next one isn't muted).
    const key = "errnotify:" + where;
    let throttled = false;
    if (env.KV) {
      try { throttled = !!(await env.KV.get(key)); } catch { /* KV down → don't suppress the alert */ }
    }
    if (throttled) return;                            // alerted recently — stay silent
    if (env.KV) { try { await env.KV.put(key, "1", { expirationTtl: 600 }); } catch { /* best-effort */ } }
    const text = t(env.BOT_LANG || DEFAULT_LANG, "err_admin_alert", env.BOT_NAME || "Bot", where, msg);
    await Promise.all(adminChats.map(id => sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, id, text, undefined)));
  } catch (e: any) {
    console.error("reportError: notify failed", { err: e?.message || e });
  }
}

/* ================= NATIVE COMMAND MENU (setMyCommands) ================= */

// Scopes we set the menu for. We set `default` AND the explicit private/group scopes, because in Telegram a
// SPECIFIC scope (all_private_chats / all_group_chats) OVERRIDES `default`: if those scopes were ever emptied
// (e.g. their toggles turned off in BotFather), a default-only list would never show. Setting them explicitly
// makes the "/" menu appear in DMs and groups without anyone touching BotFather. If the list changes, bump
// MENU_SCOPES_VERSION so the fingerprint changes and the guarded auto-sync re-runs.
const MENU_SCOPES_VERSION = "scopes:default+private+group";
const MENU_SCOPES: (undefined | { type: string })[] = [undefined, { type: "all_private_chats" }, { type: "all_group_chats" }];

// The {command, description} list for the native "/" menu in one locale. Only commands carrying a
// `menuDesc` i18n key are shown (so the hidden /admin is excluded); the description is resolved per locale
// and clamped to Telegram's 256-char limit. command = defaultCmd minus the leading slash; anything that
// doesn't fit Telegram's /^[a-z0-9_]{1,32}$/ is skipped. Order follows getAllCommands (engine, then pack).
export function buildBotCommands(lang: string): { command: string; description: string }[] {
  const out: { command: string; description: string }[] = [];
  for (const c of getAllCommands()) {
    if (!c.menuDesc) continue;
    const command = c.defaultCmd.replace(/^\//, "").toLowerCase();
    if (!/^[a-z0-9_]{1,32}$/.test(command)) continue;
    const description = t(lang, c.menuDesc).slice(0, 256).trim();
    if (description) out.push({ command, description });
  }
  return out;
}

// A short, stable fingerprint of the menu surface (command names + their menuDesc keys + the locale set).
// It changes only when a deploy alters the command set / locales — so the guarded auto-sync re-runs exactly
// once after such a change and stays quiet otherwise.
export function botCommandsFingerprint(): string {
  const cmds = getAllCommands().filter(c => c.menuDesc).map(c => `${c.defaultCmd}:${c.menuDesc}`).sort();
  // MENU_SCOPES_VERSION is part of the fingerprint so changing the scope set re-triggers the guarded sync.
  const raw = `${MENU_SCOPES_VERSION}|${LOCALES.slice().sort().join(",")}|${cmds.join(",")}`;
  let h = 5381;
  for (let i = 0; i < raw.length; i++) h = ((h << 5) + h + raw.charCodeAt(i)) >>> 0; // djb2
  return h.toString(36);
}

// Push the command menu to Telegram for each scope above × the default-language list + one per discovered
// 2-letter locale (language_code). Telegram shows the list matching the user's client language and chat
// scope, falling back to default. Idempotent + best-effort — a failed call is logged, never thrown.
// Returns the count of successful API calls.
export async function syncBotCommands(env: Env): Promise<number> {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) return 0;
  const url = `https://api.telegram.org/bot${token}/setMyCommands`;
  const call = async (commands: { command: string; description: string }[], scope?: { type: string }, language_code?: string): Promise<boolean> => {
    if (!commands.length) return false;
    try {
      const body: Record<string, unknown> = { commands };
      if (scope) body.scope = scope;
      if (language_code) body.language_code = language_code;
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(GETFILE_TIMEOUT_MS),
      });
      const data: any = await res.json().catch(() => null);
      if (!data?.ok) { console.warn("setMyCommands failed", { scope: scope?.type, language_code, description: data?.description }); return false; }
      return true;
    } catch (e: any) {
      console.warn("setMyCommands threw", { scope: scope?.type, language_code, err: e?.message || e });
      return false;
    }
  };
  const langs: (undefined | string)[] = [undefined, ...LOCALES.filter(l => /^[a-z]{2}$/.test(l))]; // undefined = default-language list; Telegram wants ISO-639-1 codes
  let ok = 0;
  for (const scope of MENU_SCOPES) {
    for (const lang of langs) {
      const cmds = buildBotCommands(lang ?? (env.BOT_LANG || DEFAULT_LANG));
      if (await call(cmds, scope, lang)) ok++;
    }
  }
  return ok;
}

// Auto-sync the menu at most once per fingerprint — called from scheduled() (cron). A KV flag keyed by the
// fingerprint makes it idempotent: it runs once after a command-set change, then stays silent. Fail-open on
// a KV read error (sync anyway). Without KV (shouldn't happen in prod) it just syncs each cron fire.
// The update types the engine handles. A webhook registered with a narrower `allowed_updates` (older deploy
// scripts used ["message","edited_message"]) never delivers button taps, so the /model buttons would silently
// do nothing — maybeSyncWebhookUpdates widens it once per deploy, keeping the url, secret and max_connections.
export const WEBHOOK_UPDATES = ["message", "edited_message", "callback_query"];

export async function maybeSyncWebhookUpdates(env: Env): Promise<void> {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) return;
  const key = "webhook-updates:" + WEBHOOK_UPDATES.join(",");
  if (env.KV) { try { if (await env.KV.get(key)) return; } catch { /* KV down → check anyway */ } }
  const api = (method: string, body?: Record<string, unknown>): Promise<any> =>
    fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(GETFILE_TIMEOUT_MS),
    }).then(r => r.json()).catch(() => null);
  const info = (await api("getWebhookInfo"))?.result;
  if (!info?.url) return; // no webhook (polling / not set up) — nothing to widen, try again next deploy
  const have: string[] | undefined = info.allowed_updates;
  // No list = Telegram's default (every type but chat_member & co.) — taps already arrive.
  if (have && !WEBHOOK_UPDATES.every(u => have.includes(u))) {
    const res = await api("setWebhook", {
      url: info.url,
      allowed_updates: [...new Set([...have, ...WEBHOOK_UPDATES])],
      ...(env.TELEGRAM_WEBHOOK_SECRET ? { secret_token: env.TELEGRAM_WEBHOOK_SECRET } : {}),
      ...(info.max_connections ? { max_connections: info.max_connections } : {}),
    });
    if (!res?.ok) { console.warn("setWebhook (allowed_updates) failed", { description: res?.description }); return; }
    console.log("webhook allowed_updates widened", { from: have, to: WEBHOOK_UPDATES });
  }
  if (env.KV) { try { await env.KV.put(key, "1", { expirationTtl: 60 * 60 * 24 * 30 }); } catch { /* best-effort */ } }
}

export async function maybeSyncBotCommands(env: Env): Promise<void> {
  if (!env.KV) { await syncBotCommands(env); return; }
  const key = "botcommands:" + botCommandsFingerprint();
  try { if (await env.KV.get(key)) return; } catch { /* KV down → fall through and sync */ }
  await syncBotCommands(env);
  try { await env.KV.put(key, "1", { expirationTtl: 60 * 60 * 24 * 30 }); } catch { /* best-effort */ }
}
