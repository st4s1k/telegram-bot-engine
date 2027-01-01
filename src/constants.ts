export const TELEGRAM_MSG_LIMIT = 4096;
export const REQ_ID_LEN = 8;
export const ROOTS_LIMIT = 8;

export const HISTORY_HARD_CAP_ITEMS = 500;

export const SUMMARY_BACKLOG_CAP = 5000;

export const PHOTO_CACHE_CAP = 50;

export const LLM_TIMEOUT_MS = 120_000;
export const LLM_TIMEOUT_SUMMARY_MS = 300_000;
export const LLM_TIMEOUT_REWRITE_MS = 8_000;
export const LLM_IDLE_TIMEOUT_MS = 25_000;
export const LLM_IDLE_TIMEOUT_LONG_MS = 60_000;
export const TYPING_INTERVAL_MS = 4_000;
export const DEDUP_TTL_SEC = 900;
export const JOB_DONE_TTL_SEC = 3600;
export const LLM_REASONING_TOKEN_RESERVE = 24_000;
export const LLM_QUEUE_BINDING = "LLM_QUEUE";

export const REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];

export const EFFORT_SCALE = ["none", ...REASONING_EFFORTS];

export const MODEL_META_TTL_MS = 6 * 3600_000;
export const MODEL_META_FAIL_TTL_MS = 10 * 60_000;
export const MODEL_META_TIMEOUT_MS = 3000;

export const BREAK_MAX_LEVEL = 3;
export const BREAK_DURATION_MS = 30 * 60_000;

export const MEMORY_CARD_PAGE = 6;
export const CHAT_ADMIN_TTL_MS = 5 * 60_000;
export const LLM_REASONING_RETRY_MIN_TOKENS = 8000;
export const GETFILE_TIMEOUT_MS = 10_000;

export const PHOTO_DELIM = "|||";

export const RAG_EMBED_MODEL = "@cf/baai/bge-m3";
export const RAG_MAX_EMBED_CHARS = 2000;
export const RAG_META_TEXT_CAP = 1500;
export const RAG_TIMEOUT_MS = 8_000;

export const RAG_CANDIDATES = 20;
export const RAG_RRF_K = 60;
export const RAG_LEX_MIN_MATCH = 2;

export const RAG_REWRITE_HISTORY = 6;
export const RAG_REWRITE_MAX_TOKENS = 100;
export const RAG_REWRITE_MAX_CHARS = 300;
export const RAG_REWRITE_TIMEOUT_MS = 6_000;
export const RAG_REINDEX_BATCH = 50;

export const TRACE_DAYS = 7;
export const TRACE_DETAIL_CAP = 16_000;
export const TRACE_SYSTEM_CAP = 8_000;
export const TRACE_TEXT_CAP = 2_000;
export const TRACE_RESPONSE_CAP = 4_000;

export const MEM_CURATION_MIN_NEW = 2;
export const MEM_MAX_FACTS_PER_RUN = 5;
export const MEM_MAX_FACT_CHARS = 300;

export const MEM_MAX_TOKENS = 1500;
export const MEM_KNOWN_SHOWN = 40;

export const MEM_APPLY_PARALLEL = 8;
export const MEM_UPDATE_MIN_RATIO = 0.5;
export const SUMMARY_LINK_NAME_WINDOW = 40;
export const SUMMARY_MAX_TOKENS = 2000;
