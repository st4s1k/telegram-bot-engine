/* ================= CONSTANTS ================= */
// Cross-module constants for the worker: limits, timeouts, fallbacks, special characters.
// Domain-specific literals (persona flavor, token tables, etc.)
// live next to their own modules (persona content — in the persona pack).

export const TELEGRAM_MSG_LIMIT = 4096;
export const REQ_ID_LEN = 8;
export const ROOTS_LIMIT = 8;
// LLM fallback strings (FALLBACK_LLM_ERROR/FALLBACK_NO_CREDITS) are persona content and live in
// the persona pack's i18n files; the engine resolves them per call via getPersonaTexts().
// Safety ceiling on the number of messages in history (so the array doesn't grow without bound
// when replies are very short). The primary limit is by characters (history_chars).
export const HISTORY_HARD_CAP_ITEMS = 500;
// For chats with a daily summary (daily_summary): do NOT trim rows not yet summarized
// (id > daily_upto_id), so the summary doesn't lose them. But if the cron is stuck the backlog must not
// grow without bound — this is the absolute ceiling on messages rows for such a chat.
export const SUMMARY_BACKLOG_CAP = 5000;
// How many image descriptions to keep cached per chat (to avoid describing them again).
export const PHOTO_CACHE_CAP = 50;
// Network request timeouts. Per-kind hard caps: a reasoning model can think for minutes; the webhook
// no longer waits on the LLM (work runs in the Queue consumer, 15 min wall), so the caps sit well
// under that ceiling rather than under Telegram's ~60s webhook wait.
export const LLM_TIMEOUT_MS = 120_000;              // reply / preview / vision / pack commands
export const LLM_TIMEOUT_SUMMARY_MS = 300_000;      // /summary, daily digest, fact curation
export const LLM_TIMEOUT_REWRITE_MS = 8_000;        // recall query rewrite (also wrapped by RAG_REWRITE_TIMEOUT_MS)
export const LLM_IDLE_TIMEOUT_MS = 25_000;          // max pause WITHOUT new chunks in the stream → abort
export const LLM_IDLE_TIMEOUT_LONG_MS = 60_000;     // summary/curation: thinking can pause between chunks
export const TYPING_INTERVAL_MS = 4_000;            // Telegram typing lasts ~5s; refresh while the model thinks
export const DEDUP_TTL_SEC = 900;                   // cover queue delay + a long job (was 300, sized for a 50s webhook)
export const JOB_DONE_TTL_SEC = 3600;               // queue at-least-once: skip a job we already finished
// Hidden reasoning counts against max_tokens on most providers. Reserve this many tokens ON TOP of the
// visible answer cap so reasoning cannot consume the whole budget and leave finish=length with empty content.
export const LLM_REASONING_TOKEN_RESERVE = 24_000;
export const LLM_QUEUE_BINDING = "LLM_QUEUE";
// Reasoning effort levels OpenRouter accepts (`reasoning.effort`); "" in config = auto (the model's default).
export const REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];
// The full OpenRouter scale, weakest → strongest ("none" = no thinking); used to snap to a model's nearest level.
export const EFFORT_SCALE = ["none", ...REASONING_EFFORTS];
// A model's reasoning capabilities (OpenRouter /model/<id> → data.reasoning) are cached per isolate.
export const MODEL_META_TTL_MS = 6 * 3600_000;
export const MODEL_META_FAIL_TTL_MS = 10 * 60_000; // a failed lookup is retried sooner
export const MODEL_META_TIMEOUT_MS = 3000;
// The /model joke button: each «Break» raises the level (up to the max); the chat mends itself after the duration.
export const BREAK_MAX_LEVEL = 3;
export const BREAK_DURATION_MS = 30 * 60_000;
// The cards (/info, /config, /memory, /rp): facts per page in the memory card; how long a chat-admin check is trusted.
export const MEMORY_CARD_PAGE = 6;
export const CHAT_ADMIN_TTL_MS = 5 * 60_000;
export const LLM_REASONING_RETRY_MIN_TOKENS = 8000; // the mandatory-reasoning retry: min max_tokens (hidden reasoning counts against it)
export const GETFILE_TIMEOUT_MS = 10_000;   // Telegram getFile
// Delimiter between the image description and the bot's reply in a vision response.
export const PHOTO_DELIM = "|||";

// --- RAG (long-term memory via Vectorize) ---
// Workers AI embeddings model: bge-m3 — multilingual (incl. Russian), 1024-dimensional vectors.
// NOT configurable via /config: changing the model changes the dimensionality → requires recreating the index.
export const RAG_EMBED_MODEL = "@cf/baai/bge-m3"; // 1024-dimensional vectors (= dimensionality of the memory Vectorize index)
export const RAG_MAX_EMBED_CHARS = 2000;   // truncate the embedding input (~< 512 bge-m3 tokens)
export const RAG_META_TEXT_CAP = 1500;     // how much text we carry in the vector's metadata (10 KiB limit)
export const RAG_TIMEOUT_MS = 8_000;       // ceiling on waiting for embed/query on the hot reply path
// Hybrid recall (recall.ts): vector candidates fetched per query (fused with the lexical ranking by RRF, then cut to rag_top_k).
export const RAG_CANDIDATES = 20;
export const RAG_RRF_K = 60;               // reciprocal-rank-fusion constant (the usual 60: rank 1 ≈ 0.016, rank 20 ≈ 0.012 — a fact in BOTH lists wins)
export const RAG_LEX_MIN_MATCH = 2;        // a fact needs this many query stems in common to count as a lexical hit (or all of them for a 1-stem query)
// Query rewrite (recall.ts): the user message → a standalone search query, from the recent history. Hot path → tight caps.
export const RAG_REWRITE_HISTORY = 6;      // recent messages shown to the rewriter
export const RAG_REWRITE_MAX_TOKENS = 100; // one line of query
export const RAG_REWRITE_MAX_CHARS = 300;
export const RAG_REWRITE_TIMEOUT_MS = 6_000; // past this the raw query is used (the reply must not wait for a slow rewrite)
export const RAG_REINDEX_BATCH = 50;
// Observability (trace.ts): every stage of every request is a row in trace_events. Purged by the daily cron after
// TRACE_DAYS; the detail JSON of an event (an LLM call carries the prompt, the last user message and the response) is capped.
export const TRACE_DAYS = 7;
export const TRACE_DETAIL_CAP = 16_000;
export const TRACE_SYSTEM_CAP = 8_000;
export const TRACE_TEXT_CAP = 2_000;
export const TRACE_RESPONSE_CAP = 4_000;       // /memory reindex: facts embedded + upserted per batch (bge-m3 takes up to 100 strings per call)
// Curating facts on the bot's reply:
export const MEM_CURATION_MIN_NEW = 2;     // don't run extraction while there are fewer new messages
export const MEM_MAX_FACTS_PER_RUN = 5;    // maximum facts per single extraction pass
export const MEM_MAX_FACT_CHARS = 300;     // truncate the length of a single fact
// NOTE on the auxiliary caps below: on "thinking" endpoints that refuse reasoning:{enabled:false} (z-ai/glm-*),
// callOpenRouter retries with reasoning kept, and most providers count the reasoning tokens AGAINST max_tokens.
// A cap sized for "a handful of short ops" then starves the visible output (finish:length with little or no
// content → treated as an empty reply → fallback). The caps are ceilings, not targets — a non-thinking model
// stops when it is done — so they are sized to leave room for reasoning.
export const MEM_MAX_TOKENS = 1500;        // response cap for fact extraction (auxiliary call; was 500 — starved on thinking models)
export const MEM_KNOWN_SHOWN = 40;         // how many recent known facts the extractor is shown (and may UPDATE/DELETE)
                                            // thinking model over 120 facts ran past the 50 s webhook ceiling (LLM_TIMEOUT_MS) — passes repeat anyway
                                              // 4, not 10: measured on z-ai/glm-5.3-flash, 9 concurrent passes slowed each from ~20 s to 18–50 s (per-key throughput is shared) and 6/9 failed
export const MEM_APPLY_PARALLEL = 8;              // memory ops applied concurrently per phase (D1 + Vectorize + embed each)
export const MEM_UPDATE_MIN_RATIO = 0.5;          // an UPDATE may not shrink a fact below this share of its length (compression ≠ correction)
export const SUMMARY_LINK_NAME_WINDOW = 40; // linkifySummaryTimes: how far back (chars, same line) a speaker name before HH:MM picks their message
export const SUMMARY_MAX_TOKENS = 2000;    // response cap for the /summary digest (auxiliary call; was 1000 — see the NOTE above)
