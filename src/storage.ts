import { PHOTO_CACHE_CAP, HISTORY_HARD_CAP_ITEMS, SUMMARY_BACKLOG_CAP } from "./constants";
import { photoCacheKey, visualNote, visualLabel } from "./utils";
import { ragUpsertMemory, deleteChatMemoryVectors, ragDeleteIdsEnv, memVectorId } from "./rag";
import { getPersonaStateDefaults } from "./persona/registry";
import type { ChatConfig, ChatData, Ctx, Env, HistoryItem, HistoryMeta, Memory, PersonaState, TgMessage } from "./types";

export function parseJson<T>(s: unknown, fallback: T): T {
  if (typeof s !== "string" || !s) return fallback;
  try { return JSON.parse(s) as T; } catch { return fallback; }
}

export async function messageStats(env: Env, chatId?: number | string): Promise<{ msgs: number; chars: number }> {
  const sql = "SELECT COUNT(*) AS msgs, COALESCE(SUM(LENGTH(content)),0) AS chars FROM messages"
    + (chatId != null ? " WHERE chat_id=?" : "");
  const stmt = env.DB.prepare(sql);
  const row: any = await (chatId != null ? stmt.bind(String(chatId)) : stmt).first();
  return { msgs: Number(row?.msgs) || 0, chars: Number(row?.chars) || 0 };
}

export function rowToHistoryItem(r: any): HistoryItem {
  const meta = parseJson<HistoryMeta | undefined>(r.meta, undefined);
  const ts = r.created_at != null ? (Number(r.created_at) || undefined) : undefined;
  if (!meta && !ts) return { role: r.role, content: r.content };
  return { role: r.role, content: r.content, meta: { ...(meta || {}), ...(ts ? { ts } : {}) } };
}

export async function messagesSince(
  env: Env, chatId: number | string, afterId: number
): Promise<{ items: HistoryItem[]; maxId: number }> {
  const r = await env.DB.prepare(
    "SELECT id, role, content, meta, created_at FROM messages WHERE chat_id=? AND id>? ORDER BY id ASC"
  ).bind(String(chatId), afterId || 0).all();
  const rows = (r?.results as any[]) || [];
  if (!rows.length) return { items: [], maxId: 0 };
  return { items: rows.map(rowToHistoryItem), maxId: Number(rows[rows.length - 1].id) || 0 };
}

export const DEFAULT_CHAT_DATA = (): ChatData => ({
  history: [],
  personaState: getPersonaStateDefaults(),
  role: null,
  paused: false,
  config: {},
  photoCache: {},
  spend: 0,
  spendCount: 0,
  _name: "",
  _summary: "",
  _summaryMsgId: 0,
  _dailyUptoId: 0,
  _cmdUptoId: 0,
  _cmdDay: "",
  _memUptoId: 0,
});

export async function getChatData(chatId: number | string, env: Env): Promise<ChatData> {
  const id = String(chatId);
  let row: any = null;
  let msgRows: any[] = [];
  try {
    const [r, m] = await Promise.all([
      env.DB.prepare("SELECT * FROM chats WHERE chat_id = ?").bind(id).first(),
      env.DB.prepare(
        "SELECT role, content, meta, message_id, created_at FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT ?"
      ).bind(id, HISTORY_HARD_CAP_ITEMS).all(),
    ]);
    row = r;
    msgRows = (m?.results as any[]) || [];
  } catch (e: any) {
    console.error("getChatData: D1 read failed", { chatId, err: e?.message || e });

    return { ...DEFAULT_CHAT_DATA(), _loadFailed: true };
  }

  const history = dedupeHistory(msgRows.reverse().map(rowToHistoryItem));
  if (!row) return { ...DEFAULT_CHAT_DATA(), history };
  return {
    history,
    personaState: { ...getPersonaStateDefaults(), ...parseJson<PersonaState>(row.persona_state, {}) },
    role: row.role || null,
    paused: !!row.paused,
    config: parseJson<ChatConfig>(row.config, {}),
    photoCache: parseJson<Record<string, string>>(row.photo_cache, {}),
    spend: Number(row.spend) || 0,
    spendCount: Number(row.spend_count) || 0,
    _name: typeof row.name === "string" ? row.name : "",
    _summary: typeof row.summary === "string" ? row.summary : "",
    _summaryMsgId: Number(row.summary_msg_id) || 0,
    _dailyUptoId: Number(row.daily_upto_id) || 0,
    _cmdUptoId: Number(row.cmd_upto_id) || 0,
    _cmdDay: typeof row.cmd_day === "string" ? row.cmd_day : "",
    _memUptoId: Number(row.mem_upto_id) || 0,
  };
}

export async function flushChatData(chatId: number | string, env: Env, data: ChatData): Promise<void> {

  if (data._loadFailed) return;
  const id = String(chatId);
  await env.DB.prepare(
    `INSERT INTO chats (chat_id, name, persona_state, role, paused, config, photo_cache, spend, spend_count, summary, summary_msg_id, daily_upto_id, cmd_upto_id, cmd_day, mem_upto_id, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(chat_id) DO UPDATE SET
       name=excluded.name, persona_state=excluded.persona_state, role=excluded.role, paused=excluded.paused,
       config=excluded.config, photo_cache=excluded.photo_cache, spend=excluded.spend,
       spend_count=excluded.spend_count, summary=excluded.summary, summary_msg_id=excluded.summary_msg_id,
       daily_upto_id=excluded.daily_upto_id, cmd_upto_id=excluded.cmd_upto_id, cmd_day=excluded.cmd_day,
       mem_upto_id=excluded.mem_upto_id, updated_at=excluded.updated_at`
  ).bind(
    id,
    data._name || "",
    JSON.stringify(data.personaState || {}),
    data.role ?? null,
    data.paused ? 1 : 0,
    JSON.stringify(data.config || {}),
    JSON.stringify(data.photoCache || {}),
    data.spend || 0,
    data.spendCount || 0,
    data._summary || "",
    data._summaryMsgId || 0,
    data._dailyUptoId || 0,
    data._cmdUptoId || 0,
    data._cmdDay || "",
    data._memUptoId || 0,
    Date.now(),
  ).run();
}

export function updatePersonaState(ctx: Ctx, patch: PersonaState): void {
  ctx.chatData.personaState = { ...(ctx.chatData.personaState || {}), ...patch };
  ctx.chatData._dirty = true;
}
export function setRole(ctx: Ctx, v: string | null): void { ctx.chatData.role = v;     ctx.chatData._dirty = true; }
export function setPaused(ctx: Ctx, v: boolean): void      { ctx.chatData.paused = v;   ctx.chatData._dirty = true; }
export function saveChatConfig(ctx: Ctx, v: ChatConfig): void { ctx.chatData.config = v; ctx.chatData._dirty = true; }

export function addSpend(ctx: Ctx, cost: number): void {
  ctx.chatData.spend = (Number(ctx.chatData.spend) || 0) + cost;
  ctx.chatData.spendCount = (Number(ctx.chatData.spendCount) || 0) + 1;
  ctx.chatData._dirty = true;
}

export function cachePhotoDesc(ctx: Ctx, key: string | null, desc: string): void {
  if (!key || !desc) return;
  const cache = ctx.chatData.photoCache || (ctx.chatData.photoCache = {});
  delete cache[key];
  cache[key] = desc;
  const keys = Object.keys(cache);
  if (keys.length > PHOTO_CACHE_CAP) {
    for (const k of keys.slice(0, keys.length - PHOTO_CACHE_CAP)) delete cache[k];
  }
  ctx.chatData._dirty = true;
}

export async function appendHistory(ctx: Ctx, items: HistoryItem[]): Promise<void> {
  let merged = dedupeHistory([...ctx.chatData.history, ...items]);
  merged = collapseConsecutiveDuplicates(merged);
  const newHistory = trimHistoryByChars(merged, ctx.cfg.history_chars);

  const toInsert = items.filter(it => newHistory.includes(it));
  ctx.chatData.history = newHistory;
  ctx.chatData._dirty = true;
  if (!toInsert.length) return;

  const id = String(ctx.chatId);
  const now = Date.now();
  const limit = Number.isFinite(ctx.cfg.history_chars) && ctx.cfg.history_chars > 0 ? ctx.cfg.history_chars : 8000;

  const guards: number[] = [];
  if (ctx.cfg.daily_summary) guards.push(ctx.chatData._dailyUptoId || 0);
  if (ctx.cfg.rag) guards.push(ctx.chatData._memUptoId || 0);
  const protectId = guards.length ? Math.min(...guards) : Number.MAX_SAFE_INTEGER;
  const stmts = toInsert.map(it => ctx.env.DB.prepare(
    "INSERT OR IGNORE INTO messages (chat_id, role, content, meta, message_id, created_at) VALUES (?,?,?,?,?,?)"
  ).bind(id, it.role, it.content, it.meta ? JSON.stringify(it.meta) : null, it.meta?.message_id ?? null, now));

  stmts.push(ctx.env.DB.prepare(
    "DELETE FROM messages WHERE chat_id=? AND id<=? AND id NOT IN (SELECT id FROM messages WHERE chat_id=? ORDER BY id DESC LIMIT ?)"
  ).bind(id, protectId, id, HISTORY_HARD_CAP_ITEMS));
  stmts.push(ctx.env.DB.prepare(
    `DELETE FROM messages WHERE chat_id=? AND id<=? AND id IN (
       SELECT id FROM (
         SELECT id, (SUM(LENGTH(content)) OVER (ORDER BY id DESC) - LENGTH(content)) AS rb
         FROM messages WHERE chat_id=?
       ) WHERE rb >= ?
     )`
  ).bind(id, protectId, id, limit));

  if (ctx.cfg.daily_summary || ctx.cfg.rag) {
    stmts.push(ctx.env.DB.prepare(
      "DELETE FROM messages WHERE chat_id=? AND id NOT IN (SELECT id FROM messages WHERE chat_id=? ORDER BY id DESC LIMIT ?)"
    ).bind(id, id, SUMMARY_BACKLOG_CAP));
  }
  await ctx.env.DB.batch(stmts);

}

export async function updateHistoryMessage(ctx: Ctx, msg: TgMessage): Promise<void> {
  const id = msg.message_id;
  if (!id) return;
  const item = ctx.chatData.history.find(h => h.role === "user" && h.meta?.message_id === id);
  if (!item) return;

  const text = msg.text || msg.caption || "";
  const hasVisual = (Array.isArray(msg.photo) && msg.photo.length) || !!msg.sticker;
  let content = text;
  if (hasVisual) {
    const key = photoCacheKey(ctx.photo);
    const desc = (key && ctx.chatData.photoCache?.[key]) || "";
    content = visualNote(visualLabel(ctx), text, desc);
  }
  item.content = content;
  ctx.chatData._dirty = true;
  await ctx.env.DB.prepare("UPDATE messages SET content=? WHERE chat_id=? AND role='user' AND message_id=?")
    .bind(content, String(ctx.chatId), id).run();
}

export async function clearChatHistory(ctx: Ctx): Promise<void> {
  ctx.chatData.history = [];
  ctx.chatData._dirty = true;

  await ctx.env.DB.prepare("DELETE FROM messages WHERE chat_id=?").bind(String(ctx.chatId)).run();
}

export async function dedupeChatHistory(ctx: Ctx): Promise<number> {
  const id = String(ctx.chatId);
  const all = await ctx.env.DB.prepare(
    "SELECT id, content FROM messages WHERE chat_id=? ORDER BY id"
  ).bind(id).all();
  const rows = (all?.results as any[]) || [];
  const dropIds: number[] = [];
  let prevKey: string | null = null;
  for (const r of rows) {
    const key = String(r.content ?? "").trim().toLowerCase();
    if (key && key === prevKey) { dropIds.push(Number(r.id)); continue; }
    prevKey = key;
  }
  if (dropIds.length) {
    const placeholders = dropIds.map(() => "?").join(",");
    await ctx.env.DB.prepare(`DELETE FROM messages WHERE id IN (${placeholders})`).bind(...dropIds).run();
    ctx.chatData.history = collapseConsecutiveDuplicates(ctx.chatData.history);
  }
  return dropIds.length;
}

export async function addMemory(ctx: Ctx, text: string, source: "auto" | "manual"): Promise<number> {
  const clean = String(text ?? "").trim();
  if (!clean) return 0;

  const r = await ctx.env.DB.prepare(
    "INSERT OR IGNORE INTO memories (chat_id, text, source, created_at) VALUES (?,?,?,?)"
  ).bind(String(ctx.chatId), clean, source, Date.now()).run();
  if (Number((r as any)?.meta?.changes) !== 1) return 0;
  const memId = Number((r as any)?.meta?.last_row_id) || 0;
  if (memId) await ragUpsertMemory(ctx, { id: memId, text: clean, source });
  return memId;
}

export async function listMemories(env: Env, chatId: number | string): Promise<Memory[]> {
  const r = await env.DB.prepare(
    "SELECT id, chat_id, text, source, created_at FROM memories WHERE chat_id=? ORDER BY id"
  ).bind(String(chatId)).all();
  return ((r?.results as any[]) || []).map(x => ({
    id: Number(x.id), chat_id: String(x.chat_id), text: x.text, source: x.source, created_at: Number(x.created_at) || 0,
  }));
}

export async function clearMemories(ctx: Ctx): Promise<void> {
  const id = String(ctx.chatId);
  const rows = ((await ctx.env.DB.prepare("SELECT id FROM memories WHERE chat_id=?").bind(id).all())?.results as any[]) || [];
  const memIds = rows.map(r => Number(r.id));
  await ctx.env.DB.prepare("DELETE FROM memories WHERE chat_id=?").bind(id).run();
  if (memIds.length) await deleteChatMemoryVectors(ctx, memIds);
}

export async function deleteMemory(ctx: Ctx, memId: number): Promise<boolean> {
  const r = await ctx.env.DB.prepare("DELETE FROM memories WHERE chat_id=? AND id=?").bind(String(ctx.chatId), memId).run();
  const changed = Number((r as any)?.meta?.changes) === 1;
  if (changed) await deleteChatMemoryVectors(ctx, [memId]);
  return changed;
}

export async function updateMemory(ctx: Ctx, memId: number, text: string): Promise<boolean> {
  const clean = String(text ?? "").trim();
  if (!clean) return false;
  try {
    const r = await ctx.env.DB.prepare(
      "UPDATE memories SET text=?, created_at=? WHERE chat_id=? AND id=? AND text<>?"
    ).bind(clean, Date.now(), String(ctx.chatId), memId, clean).run();
    if (Number((r as any)?.meta?.changes) !== 1) return false;
  } catch (e: any) {

    if (/unique/i.test(String(e?.message || e))) return false;
    throw e;
  }
  const row = await ctx.env.DB.prepare("SELECT source FROM memories WHERE chat_id=? AND id=?").bind(String(ctx.chatId), memId).first() as any;
  await ragUpsertMemory(ctx, { id: memId, text: clean, source: String(row?.source || "auto") });
  return true;
}

export async function purgeExpiredData(env: Env, cutoffMs: number): Promise<{ messages: number; memories: number }> {

  const memRows = ((await env.DB.prepare("SELECT id, chat_id FROM memories WHERE created_at < ?").bind(cutoffMs).all())?.results as any[]) || [];
  if (memRows.length) {
    await ragDeleteIdsEnv(env, memRows.map(r => memVectorId(String(r.chat_id), Number(r.id))));
    await env.DB.prepare("DELETE FROM memories WHERE created_at < ?").bind(cutoffMs).run();
  }

  const cnt: any = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE created_at < ?").bind(cutoffMs).first();
  const messages = Number(cnt?.n) || 0;
  if (messages) await env.DB.prepare("DELETE FROM messages WHERE created_at < ?").bind(cutoffMs).run();
  return { messages, memories: memRows.length };
}

export function collapseConsecutiveDuplicates(h: HistoryItem[]): HistoryItem[] {
  const out: HistoryItem[] = [];
  let prevKey: string | null = null;
  for (const item of h) {
    const key = String(item?.content ?? "").trim().toLowerCase();
    if (key && key === prevKey) continue;
    out.push(item);
    prevKey = key;
  }
  return out;
}

export function trimHistoryByChars(history: HistoryItem[], charLimit: number): HistoryItem[] {
  const limit = Number.isFinite(charLimit) && charLimit > 0 ? charLimit : 8000;
  const capped = history.slice(-HISTORY_HARD_CAP_ITEMS);

  let total = 0;
  const kept: HistoryItem[] = [];
  for (let i = capped.length - 1; i >= 0; i--) {
    const item = capped[i];
    const len = (item?.content || "").length;
    kept.unshift(item);
    total += len;
    if (total >= limit) break;
  }
  return kept;
}

export function dedupeHistory(h: HistoryItem[]): HistoryItem[] {
  const seen = new Set<string>();
  const out: HistoryItem[] = [];
  for (const item of h) {
    const id = item?.meta?.message_id;
    const key = id ? `${item.role}:${id}` : null;
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push(item);
  }
  return out;
}
