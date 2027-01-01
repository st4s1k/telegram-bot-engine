import { PHOTO_DELIM, GETFILE_TIMEOUT_MS } from "./constants";
import { getPersonaTexts } from "./persona/registry";
import { t } from "./i18n";
import {
  photoCacheKey, visualLabel, visualNote, buildUserItem, messageMentionsBot, shouldAnswer, chatAliases,
} from "./utils";
import { appendHistory, cachePhotoDesc } from "./storage";
import { callOpenRouter, runLLMWithHistory } from "./llm";
import { withTyping, sendAndStore } from "./telegram";
import { buildVisionPrompt, buildPhotoFromCachePrompt } from "./prompts";
import type { Ctx, LLMMessage } from "./types";

export async function logIgnoredPhoto(ctx: Ctx, caption: string): Promise<void> {
  if (ctx.photoFromReply) return;
  const key = photoCacheKey(ctx.photo);
  const cachedDesc = (key && ctx.chatData.photoCache?.[key]) || "";
  await appendHistory(ctx, [buildUserItem(ctx.msg, visualNote(visualLabel(ctx), caption, cachedDesc), chatAliases(ctx))]);
}

export function splitVisionReply(raw: string): { desc: string; reply: string; hasDelim: boolean } {
  const idx = raw.indexOf(PHOTO_DELIM);
  if (idx === -1) return { desc: "", reply: raw, hasDelim: false };
  return { desc: raw.slice(0, idx).trim(), reply: raw.slice(idx + PHOTO_DELIM.length).trim(), hasDelim: true };
}

export async function handlePhotoMessage(ctx: Ctx): Promise<void> {
  const caption = ctx.textRaw;

  if (!ctx.cfg.vision) {
    await logIgnoredPhoto(ctx, caption);
    return;
  }

  const mentioned = messageMentionsBot(caption, ctx.msg, ctx.cfg);
  const decision = ctx.photoFromReply
    ? { answer: mentioned, reason: "addressed" }
    : shouldAnswer(caption, ctx.msg, ctx.cfg);

  if (!decision.answer || ctx.chatData.paused) {
    await logIgnoredPhoto(ctx, caption);
    return;
  }

  await withTyping(ctx, () => answerPhoto(ctx));
}

async function answerPhoto(ctx: Ctx): Promise<void> {
  const caption = ctx.textRaw;
  const label = visualLabel(ctx);

  const key = photoCacheKey(ctx.photo);
  const cachedDesc = key && ctx.chatData.photoCache?.[key];

  const album = ctx.photoFromReply ? albumContext(ctx, key) : "";

  let desc = "";
  let reply = "";

  if (cachedDesc) {

    desc = cachedDesc;
    const userMsg = [caption || t(ctx.cfg.lang, "vis_no_caption"), album].filter(Boolean).join("\n");
    reply = await runLLMWithHistory(
      ctx.cfg,
      buildPhotoFromCachePrompt(cachedDesc, ctx),
      ctx.chatData.history,
      userMsg,
      ctx.msg,
      { forceAppendUser: true, ctx }
    );
  } else if (ctx.photo) {

    const detail = pickVisionDetail(caption, ctx.cfg);
    const imageUrl = await getTelegramPhotoUrl(ctx, detail);
    if (!imageUrl) {
      await logIgnoredPhoto(ctx, caption);
      console.warn("visual: failed to resolve file url", { chatId: ctx.chatId });
      return;
    }

    const visionCaption = [caption, album].filter(Boolean).join("\n");
    const raw = await runVision(ctx, imageUrl, visionCaption, detail);

    ({ desc, reply } = splitVisionReply(raw));

    if (desc) cachePhotoDesc(ctx, key, desc);
  } else {

    desc = ctx.stickerEmoji ? t(ctx.cfg.lang, "vis_sticker_emoji", ctx.stickerEmoji) : t(ctx.cfg.lang, "vis_sticker");
    reply = await runLLMWithHistory(
      ctx.cfg,
      buildPhotoFromCachePrompt(desc, ctx),
      ctx.chatData.history,
      caption || t(ctx.cfg.lang, "vis_sticker_paren"),
      ctx.msg,
      { forceAppendUser: true, ctx }
    );
  }

  const lang = ctx.cfg.lang;
  let note: string;
  if (ctx.photoFromReply) {
    note = desc
      ? (caption ? `${t(lang, "vis_reply_to_desc", label, desc)} ${caption}` : t(lang, "vis_reply_to_desc", label, desc))
      : (caption || t(lang, "vis_reply_to", label));
  } else {
    note = visualNote(label, caption, desc);
  }
  await appendHistory(ctx, [buildUserItem(ctx.msg, note, chatAliases(ctx))]);

  await sendAndStore(ctx, reply || getPersonaTexts(ctx.cfg.lang).fallbackError);
}

export function pickVisionDetail(caption: string, cfg: Ctx["cfg"]): string {
  const c = String(caption || "").toLowerCase();
  if (cfg.visionHdWords.some((w: string) => c.includes(w))) return "high";
  return cfg.visionDetail;
}

export function albumContext(ctx: Ctx, currentKey: string | null): string {
  const r = ctx.msg.reply_to_message;
  const groupId = r?.media_group_id ? String(r.media_group_id) : null;
  if (!groupId) return "";

  const keys: string[] = [];
  for (const item of ctx.chatData.history || []) {
    const m = item?.meta;
    if (m?.media_group_id === groupId && m.photo_key && !keys.includes(m.photo_key)) {
      keys.push(m.photo_key);
    }
  }
  if (keys.length <= 1) return "";

  const idx = currentKey ? keys.indexOf(currentKey) : -1;
  const position = idx >= 0 ? t(ctx.cfg.lang, "vis_album_pos", idx + 1, keys.length) : t(ctx.cfg.lang, "vis_album_pos_alt", keys.length);

  const others: string[] = [];
  for (const k of keys) {
    if (k === currentKey) continue;
    const d = ctx.chatData.photoCache?.[k];
    if (d) others.push(d);
  }

  let ctxLine = t(ctx.cfg.lang, "vis_album_ctx", position);
  if (others.length) ctxLine += t(ctx.cfg.lang, "vis_album_others", others.join("; "));
  ctxLine += ")";
  return ctxLine;
}

export async function describeCtxPhoto(ctx: Ctx): Promise<string | null> {
  const photos = ctx.photo;
  if (!Array.isArray(photos) || !photos.length) return null;

  const key = photoCacheKey(photos);
  const cached = key && ctx.chatData.photoCache?.[key];
  if (cached) return cached;
  if (!ctx.cfg.vision) return null;

  const detail = ctx.cfg.visionDetail;
  const imageUrl = await getTelegramPhotoUrl(ctx, detail);
  if (!imageUrl) return null;

  const capt = ctx.photoFromReply ? (ctx.msg.reply_to_message?.caption || "") : (ctx.msg.caption || "");
  const raw = await runVision(ctx, imageUrl, capt, detail);

  const v = splitVisionReply(raw);
  const desc = v.hasDelim ? v.desc : raw.trim();
  if (desc) cachePhotoDesc(ctx, key, desc);
  return desc || null;
}

export async function getReplySource(ctx: Ctx): Promise<string | null> {
  const parts: string[] = [];

  const r = ctx.msg.reply_to_message;
  if (r?.text) parts.push(r.text);

  const desc = await describeCtxPhoto(ctx);
  if (desc) {

    const capt = ctx.photoFromReply ? r?.caption : ctx.msg.caption;
    parts.push(capt ? t(ctx.cfg.lang, "vis_album_desc_capt", desc, capt) : t(ctx.cfg.lang, "vis_photo_desc", desc));
  } else if (r?.caption) {
    parts.push(r.caption);
  }

  return parts.length ? parts.join("\n") : null;
}

export async function getTelegramPhotoUrl(ctx: Ctx, detail: string): Promise<string | null> {
  const photos = ctx.photo || [];
  if (!photos.length) return null;

  const pick = detail === "high"
    ? photos[photos.length - 1]
    : photos[Math.min(photos.length - 1, Math.floor(photos.length / 2))];
  const fileId = pick?.file_id;
  if (!fileId) return null;

  try {
    const res = await fetch(
      `https://api.telegram.org/bot${ctx.cfg.telegramToken}/getFile?file_id=${encodeURIComponent(fileId)}`,
      { signal: AbortSignal.timeout(GETFILE_TIMEOUT_MS) }
    );
    const data: any = await res.json().catch(() => null);
    const path = data?.result?.file_path;
    if (!path) return null;
    return `https://api.telegram.org/file/bot${ctx.cfg.telegramToken}/${path}`;
  } catch (e: any) {
    console.warn("getFile error", { err: e?.message });
    return null;
  }
}

export async function runVision(ctx: Ctx, imageUrl: string, caption: string, detail: string = "low"): Promise<string> {
  const systemPrompt = buildVisionPrompt(ctx);
  const userText = caption
    ? t(ctx.cfg.lang, "vis_runvision_capt", caption)
    : t(ctx.cfg.lang, "vis_runvision");

  const messages: LLMMessage[] = [
    { role: "system", content: systemPrompt },
    {
      role: "user",
      content: [
        { type: "text", text: userText },
        { type: "image_url", image_url: { url: imageUrl, detail } },
      ],
    },
  ];

  const modelOverride = ctx.cfg.visionModel || "";
  return callOpenRouter(ctx.cfg, messages, { tag: "vision", extraLog: { detail }, ctx, modelOverride });
}
