import type { Trace } from "./trace";

export interface Env {
  KV: KVNamespace;
  DB: D1Database;
  AI: Ai;
  VECTORIZE: Vectorize;
  LLM_QUEUE?: Queue;

  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  OPENROUTER_API_KEY?: string;
  OPENROUTER_PROVISIONING_KEY?: string;
  OPENROUTER_HOST?: string;
  OPENROUTER_MODEL?: string;
  OPENROUTER_TITLE?: string;
  OPENROUTER_VISION_MODEL?: string;
  OPENROUTER_SUMMARY_MODEL?: string;
  OPENROUTER_FALLBACK_MODEL?: string;
  MAX_HISTORY_CHARS?: string;
  MAX_TOKENS?: string;
  ENABLE_RAG?: string;
  ENABLE_RAG_REWRITE?: string;
  RAG_TOP_K?: string;
  RAG_MIN_SCORE?: string;
  BOT_USERNAME?: string;
  BOT_NAME?: string;
  ADMIN_USERNAMES?: string;
  ADMIN_CHAT_IDS?: string;
  ADMIN_USER_IDS?: string;
  LLM_LOG?: string;
  TRACE_LOG?: string;
  ANSWER_PROB?: string;
  ENABLE_VISION?: string;
  ENABLE_REASONING?: string;
  VISION_DETAIL?: string;
  VISION_HD_WORDS?: string;
  BOT_LANG?: string;
  BOT_TZ?: string;
  RETENTION_DAYS?: string;

}

export interface TgUser {
  id?: number;
  first_name?: string;
  last_name?: string;
  username?: string;
}

export interface TgChat {
  id: number;
  type: string;
  title?: string;
}

export interface TgPhotoSize {
  file_id: string;
  file_unique_id?: string;
  width?: number;
  height?: number;
}

export interface TgSticker {
  file_id?: string;
  file_unique_id?: string;
  emoji?: string;
  is_animated?: boolean;
  is_video?: boolean;
  thumbnail?: TgPhotoSize;
  thumb?: TgPhotoSize;
}

export interface TgMessage {
  message_id: number;
  chat: TgChat;
  from?: TgUser;
  text?: string;
  caption?: string;
  photo?: TgPhotoSize[];
  sticker?: TgSticker;
  reply_to_message?: TgMessage;
  media_group_id?: string | number;
  date?: number;
}

export interface TgUpdate {
  update_id?: number;
  message?: TgMessage;
  edited_message?: TgMessage;
  callback_query?: TgCallbackQuery;
}

export interface TgCallbackQuery {
  id: string;
  from?: TgUser;
  message?: TgMessage;
  data?: string;
}

export interface TgReplyMarkup {
  inline_keyboard: { text: string; callback_data: string }[][];
}

export interface TgSendResult {
  ok?: boolean;
  description?: string;
  result?: { message_id?: number };
}

export type Role = "user" | "assistant";

export interface HistoryMeta {
  message_id?: number;
  reply_message_id?: number;
  user_id?: number | null;
  username?: string;
  name?: string;
  media_group_id?: string;
  photo_key?: string;
  ts?: number;
  broken?: boolean;
  mode?: string;
}

export interface HistoryItem {
  role: Role;
  content: string;
  meta?: HistoryMeta;
}

export interface Memory {
  id: number;
  chat_id: string;
  text: string;
  source: string;
  created_at: number;
}

export interface LLMContentPart {
  type: string;
  text?: string;
  image_url?: { url: string; detail?: string };
}
export interface LLMMessage {
  role: string;
  content: string | LLMContentPart[];
}

export interface ChatConfig {
  [key: string]: string | number | boolean | Record<string, string> | undefined;
  aliases?: Record<string, string>;
}

export type PersonaState = Record<string, unknown>;

export interface ChatState {

  personaState: PersonaState;
  role: string | null;
  paused: boolean;
  config: ChatConfig;
  photoCache: Record<string, string>;
  spend: number;
  spendCount: number;
  _name: string;

  _summary: string;

  _summaryMsgId: number;

  _dailyUptoId: number;

  _cmdUptoId: number;

  _cmdDay: string;

  _memUptoId: number;
}

export interface ChatData extends ChatState {
  history: HistoryItem[];

  _dirty?: boolean;

  _loadFailed?: boolean;

  title?: string;
}

export interface CmdRegexEntry {
  type: string;
  re: RegExp;
}

export interface BotConfig {
  telegramToken?: string;
  openrouterApiKey?: string;
  openrouterProvisioningKey: string;
  openrouterHost: string;
  openrouterModel: string;
  openrouterTitle: string;
  model: string;
  visionModel: string;
  summaryModel: string;
  fallbackModel: string;
  history_chars: number;
  maxTokens: number;
  rag: boolean;
  rag_top_k: number;
  rag_min_score: number;
  ragRewrite: boolean;
  daily_summary: boolean;
  botUsername: string;
  botName: string;
  botId: number | null;
  adminUsernames: string[];
  adminUserIds: number[];
  llmLog: boolean;
  lang: string;
  timezone: string;
  retentionDays: number;
  random: boolean;
  answer_prob: number;

  vision: boolean;
  reasoning: boolean;
  visionDetail: string;
  visionHdWords: string[];
  _cmdRegex: CmdRegexEntry[];

  [key: string]: any;
}

export type VisualKind = "photo" | "sticker";

export interface Ctx {
  cfg: BotConfig;
  chatData: ChatData;
  env: Env;
  msg: TgMessage;
  chatId: number;
  replyTargetId: number;
  textRaw: string;
  textLower: string;
  photo: TgPhotoSize[] | null;
  hasPhoto: boolean;
  hasVisual: boolean;
  visualKind: VisualKind | null;
  stickerEmoji: string;
  photoFromReply: boolean;

  _preview?: boolean;

  _trackSummaryMsg?: boolean;

  _replyMarkup?: TgReplyMarkup;

  _trace?: Trace;

  _recall?: { raw: string; query: string; facts: string[] };
  _summaryFollowup?: boolean;
}

export interface CommandMode {
  type: string;
  argText: string;
}

export interface ConfigMeta {
  type: "bool" | "float" | "int" | "string";
  desc: string;
  min?: number;
  max?: number;

  values?: string[];

  choices?: (string | number)[];
}

export interface Visual {
  kind: VisualKind;
  photos: TgPhotoSize[] | null;
  emoji: string;
}
