import { TELEGRAM_MSG_LIMIT, GETFILE_TIMEOUT_MS, TYPING_INTERVAL_MS } from "./constants";
import { t, tList, DEFAULT_LANG, LOCALES } from "./i18n";
import { isFallbackMessage, buildAssistantItem, brokenLevel, glitchText } from "./utils";
import { modeSignature } from "./prompts";
import { appendHistory } from "./storage";
import { traceEvent, traceRaw } from "./trace";
import { getAllCommands } from "./persona/registry";
import type { Ctx, Env, TgReplyMarkup, TgSendResult } from "./types";

export const MDV2_SPECIALS = /[_*[\]()~`>#+\-=|{}.!\\]/g;

export function toMarkdownV2(text: string): string {
  const src = String(text ?? "");
  let out = "";
  let i = 0;

  const escPlain = (s: string): string => s.replace(MDV2_SPECIALS, "\\$&");
  const escCode = (s: string): string => s.replace(/[`\\]/g, "\\$&");
  const escLinkUrl = (s: string): string => s.replace(/[)\\]/g, "\\$&");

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

    if (rest.startsWith("```")) {
      const end = src.indexOf("```", i + 3);
      if (end > i) {
        out += "```" + escCode(src.slice(i + 3, end)) + "```";
        i = end + 3;
        continue;
      }
    }

    if (rest.startsWith("||")) {
      const end = src.indexOf("||", i + 2);
      const inner = end > i ? src.slice(i + 2, end) : "";
      if (end > i && inner.length > 0 && !inner.includes("\n")) {
        out += "||" + escInline(inner) + "||";
        i = end + 2;
        continue;
      }
    }

    if (ch === "[") {
      const m = rest.match(/^\[([^\]\n]+)\]\(([^)\n]+)\)/);
      if (m) {
        out += "[" + escPlain(m[1]) + "](" + escLinkUrl(m[2]) + ")";
        i += m[0].length;
        continue;
      }
    }

    if (ch === "`") {
      const end = src.indexOf("`", i + 1);
      if (end > i) {
        out += "`" + escCode(src.slice(i + 1, end)) + "`";
        i = end + 1;
        continue;
      }
    }

    if (ch === "*" || ch === "_" || ch === "~") {
      const end = src.indexOf(ch, i + 1);
      const inner = end > i ? src.slice(i + 1, end) : "";
      if (end > i && inner.length > 0 && !inner.includes("\n")) {
        out += ch + escInline(inner) + ch;
        i = end + 1;
        continue;
      }
    }

    out += escPlain(ch);
    i++;
  }
  return out;
}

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

export async function editTelegramMessage(token: string | undefined, chatId: number, messageId: number, text: string, replyMarkup?: TgReplyMarkup): Promise<TgSendResult | null> {
  return postText(token, "editMessageText", chatId, text, { message_id: messageId, ...(replyMarkup ? { reply_markup: replyMarkup } : {}) });
}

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

async function postText(token: string | undefined, method: string, chatId: number, text: string, extra: Record<string, unknown>): Promise<TgSendResult | null> {
  const url = `https://api.telegram.org/bot${token}/${method}`;
  const baseBody = { chat_id: chatId, ...extra };
  const notModified = (d: any): boolean => !d?.ok && /message is not modified/i.test(String(d?.description || ""));

  const normalized = String(text || "")
    .replace(/\*\*/g, "*")
    .replace(/^#{2,4} /gm, "*");

  if (!normalized.trim()) {
    console.warn("Telegram send: empty text after normalize", { chatId, original: String(text).slice(0, 200) });
    return null;
  }

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...baseBody, text: toMarkdownV2(normalized), parse_mode: "MarkdownV2" }),
      signal: AbortSignal.timeout(GETFILE_TIMEOUT_MS),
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

    .replace(/\[from:[^\]\n]*\]\s*/gi, "")

    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (!clean) {
    console.warn("sendAndStore: empty content after cleanup", {
      chatId: ctx.chatId,
      original: String(content).slice(0, 300),
    });
    return null;
  }

  const isFb = isFallbackMessage(clean);

  const broken = !skipHistory && !isFb ? brokenLevel(ctx.chatData.config) : 0;
  const spoken = broken ? glitchText(clean, broken, tList(ctx.cfg.lang, "broken_noise")) : clean;
  const outText = isFb ? `${clean}\n\n${t(ctx.cfg.lang, "retry_hint")}` : spoken;

  const parts: string[] = [];
  if (outText.length <= TELEGRAM_MSG_LIMIT) {
    parts.push(outText);
  } else {
    let i = 0;
    while (i < outText.length) {
      let end = Math.min(i + TELEGRAM_MSG_LIMIT, outText.length);
      if (end < outText.length) {

        const nl = outText.lastIndexOf("\n", end - 1);
        const sp = outText.lastIndexOf(" ", end - 1);
        const half = i + TELEGRAM_MSG_LIMIT / 2;
        if (nl >= half) end = nl + 1; else if (sp >= half) end = sp + 1;
        const c = outText.charCodeAt(end - 1);
        if (c >= 0xD800 && c <= 0xDBFF) end--;
      }
      parts.push(outText.slice(i, end));
      i = end;
    }
  }
  let lastSent: TgSendResult | null = null;
  const sendT0 = Date.now();
  for (let i = 0; i < parts.length; i++) {

    lastSent = await sendTelegramMessage(ctx.cfg.telegramToken, ctx.chatId, parts[i], i === 0 ? ctx.replyTargetId : undefined, i === parts.length - 1 ? replyMarkup : undefined);
  }
  const stored = !skipHistory && !isFb && !!lastSent?.result?.message_id;
  await traceEvent(ctx, "send", { outcome: lastSent?.result?.message_id ? "ok" : "error", elapsedMs: Date.now() - sendT0, detail: { chunks: parts.length, len: outText.length, message_id: lastSent?.result?.message_id ?? null, fallback: isFb, stored } });

  if (!skipHistory && !isFb && lastSent?.result?.message_id) {
    const item = buildAssistantItem(clean, ctx.cfg, ctx.replyTargetId, lastSent);

    const mode = modeSignature(ctx);
    if (mode && item.meta) item.meta.mode = mode;
    await appendHistory(ctx, [item]);
  }
  return lastSent;
}

export async function reportError(env: Env, where: string, err: any, opts: { critical?: boolean } = {}): Promise<void> {
  const msg = err?.message || String(err);
  console.error(`${where} failed`, { err: msg });
  await traceRaw(env, "system", undefined, "error", { kind: where, outcome: opts.critical ? "critical" : "logged", detail: { msg: String(msg).slice(0, 2000) } });
  if (!opts.critical) return;

  const adminChats = String(env.ADMIN_CHAT_IDS || "")
    .split(",").map(s => Number(s.trim())).filter(n => Number.isFinite(n) && n !== 0);
  if (!adminChats.length) return;
  try {

    const key = "errnotify:" + where;
    let throttled = false;
    if (env.KV) {
      try { throttled = !!(await env.KV.get(key)); } catch {  }
    }
    if (throttled) return;
    if (env.KV) { try { await env.KV.put(key, "1", { expirationTtl: 600 }); } catch {  } }
    const text = t(env.BOT_LANG || DEFAULT_LANG, "err_admin_alert", env.BOT_NAME || "Bot", where, msg);
    await Promise.all(adminChats.map(id => sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, id, text, undefined)));
  } catch (e: any) {
    console.error("reportError: notify failed", { err: e?.message || e });
  }
}

const MENU_SCOPES_VERSION = "scopes:default+private+group";
const MENU_SCOPES: (undefined | { type: string })[] = [undefined, { type: "all_private_chats" }, { type: "all_group_chats" }];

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

export function botCommandsFingerprint(): string {
  const cmds = getAllCommands().filter(c => c.menuDesc).map(c => `${c.defaultCmd}:${c.menuDesc}`).sort();

  const raw = `${MENU_SCOPES_VERSION}|${LOCALES.slice().sort().join(",")}|${cmds.join(",")}`;
  let h = 5381;
  for (let i = 0; i < raw.length; i++) h = ((h << 5) + h + raw.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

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
  const langs: (undefined | string)[] = [undefined, ...LOCALES.filter(l => /^[a-z]{2}$/.test(l))];
  let ok = 0;
  for (const scope of MENU_SCOPES) {
    for (const lang of langs) {
      const cmds = buildBotCommands(lang ?? (env.BOT_LANG || DEFAULT_LANG));
      if (await call(cmds, scope, lang)) ok++;
    }
  }
  return ok;
}

export const WEBHOOK_UPDATES = ["message", "edited_message", "callback_query"];

export async function maybeSyncWebhookUpdates(env: Env): Promise<void> {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) return;
  const key = "webhook-updates:" + WEBHOOK_UPDATES.join(",");
  if (env.KV) { try { if (await env.KV.get(key)) return; } catch {  } }
  const api = (method: string, body?: Record<string, unknown>): Promise<any> =>
    fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(GETFILE_TIMEOUT_MS),
    }).then(r => r.json()).catch(() => null);
  const info = (await api("getWebhookInfo"))?.result;
  if (!info?.url) return;
  const have: string[] | undefined = info.allowed_updates;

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
  if (env.KV) { try { await env.KV.put(key, "1", { expirationTtl: 60 * 60 * 24 * 30 }); } catch {  } }
}

export async function maybeSyncBotCommands(env: Env): Promise<void> {
  if (!env.KV) { await syncBotCommands(env); return; }
  const key = "botcommands:" + botCommandsFingerprint();
  try { if (await env.KV.get(key)) return; } catch {  }
  await syncBotCommands(env);
  try { await env.KV.put(key, "1", { expirationTtl: 60 * 60 * 24 * 30 }); } catch {  }
}
