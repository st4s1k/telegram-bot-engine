// Queue offload: webhook acks immediately when LLM_QUEUE is bound; the consumer
// runs the update; duplicate jobs are skipped; cron enqueues per-chat phases.
import {
  test, describe, assert,
  makeEnv, makeMsg, seedChat,
  FETCH, sse, WORKER,
  processLlmJob, runDailySummaries,
} from "./harness.mjs";

function makeQueue() {
  const sent = [];
  return {
    sent,
    async send(body) { sent.push(body); },
  };
}

const ctxObj = { waitUntil() {} };
const post = (update) => ({ method: "POST", json: async () => update });
const SUMMER_8 = Date.UTC(2026, 6, 15, 5, 0);

describe("LLM_QUEUE webhook + consumer", () => {
  test("bound queue: fetch returns ok without calling the LLM; consumer delivers the reply", async () => {
    const q = makeQueue();
    const env = makeEnv({ LLM_QUEUE: q });
    FETCH.set("chat", () => sse(["из очереди"]));
    const upd = { update_id: 501, message: makeMsg({ chatType: "private", chatId: 555, text: "привет" }) };
    const res = await WORKER.fetch(post(upd), env, ctxObj);
    assert.equal(await res.text(), "ok");
    assert.equal(FETCH.sends().length, 0);
    assert.equal(FETCH.of("/chat/completions").length, 0);
    assert.equal(q.sent.length, 1);
    assert.equal(q.sent[0].t, "tg");
    await processLlmJob(q.sent[0], env);
    assert.equal(FETCH.sends().length, 1);
    assert.ok(FETCH.sends()[0].body.text.includes("из очереди"));
  });

  test("duplicate Telegram update is still ignored when the queue is bound", async () => {
    const q = makeQueue();
    const env = makeEnv({ LLM_QUEUE: q });
    const upd = { update_id: 502, message: makeMsg({ chatType: "private", chatId: 555, text: "привет" }) };
    await WORKER.fetch(post(upd), env, ctxObj);
    await WORKER.fetch(post(upd), env, ctxObj);
    assert.equal(q.sent.length, 1);
  });

  test("consumer skips a job already marked done (at-least-once delivery)", async () => {
    const q = makeQueue();
    const env = makeEnv({ LLM_QUEUE: q });
    FETCH.set("chat", () => sse(["раз"]));
    const job = { t: "tg", id: "u503", isEdit: false, traceId: "u503", msg: makeMsg({ chatType: "private", chatId: 555, text: "привет" }) };
    await processLlmJob(job, env);
    assert.equal(FETCH.sends().length, 1);
    await processLlmJob(job, env);
    assert.equal(FETCH.sends().length, 1);
  });

  test("/summary with the queue bound curates then enqueues a follow-up; follow-up posts the digest", async () => {
    const q = makeQueue();
    const env = makeEnv({ LLM_QUEUE: q });
    await seedChat(env, 555, {
      config: { rag: true },
      history: [
        { role: "user", content: "раз", meta: { message_id: 1 } },
        { role: "user", content: "два", meta: { message_id: 2 } },
        { role: "user", content: "три", meta: { message_id: 3 } },
      ],
    });
    FETCH.set("chat", () => sse(["NONE"]));
    const job = {
      t: "tg", id: "u504", isEdit: false, traceId: "u504",
      msg: makeMsg({ chatType: "private", chatId: 555, text: "/summary", message_id: 10 }),
    };
    await processLlmJob(job, env);
    assert.equal(q.sent.length, 1);
    assert.equal(q.sent[0].t, "summary");
    FETCH.set("chat", () => sse(["дайджест из follow-up"]));
    await processLlmJob(q.sent[0], env);
    assert.ok(FETCH.sends().some(s => String(s.body.text).includes("дайджест")));
  });

  test("cron with the queue bound enqueues per-chat work and does not call the LLM inline", async () => {
    const q = makeQueue();
    const env = makeEnv({ LLM_QUEUE: q, BOT_TZ: "Europe/Chisinau" });
    await seedChat(env, 100, {
      config: { daily_summary: true },
      history: [
        { role: "user", content: "обсудили релиз" },
        { role: "assistant", content: "ну норм" },
        { role: "user", content: "и планы на завтра" },
      ],
    });
    await runDailySummaries(env, SUMMER_8);
    assert.equal(FETCH.of("/chat/completions").length, 0);
    assert.equal(q.sent.length, 1);
    assert.equal(q.sent[0].t, "cron");
    assert.equal(q.sent[0].phase, "summary");
    FETCH.set("chat", () => sse(["дайджест за сутки"]));
    await processLlmJob(q.sent[0], env);
    assert.equal(FETCH.sends().length, 1);
  });
});
