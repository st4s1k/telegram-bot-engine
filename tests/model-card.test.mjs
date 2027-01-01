import * as H from "./harness.mjs";
const {
  test, describe, assert, WORKER,
  COMMANDS, callOpenRouter, getGlobalConfig, mergeConfig, planReasoning, snapEffort,
  makeEnv, makeMsg, makeCtxFor, jsonResp, sse, FETCH, seedChat, dbChat, dbHistory, DEFAULT_CHAT_DATA,
  handleTelegramMessage, stubRandom, glitchText, modeSignature, modeLines,
} = H;

// What OpenRouter says about a model (GET /model/<id> → data.reasoning), as seen live on 2026-12-08.
const GLM = { mandatory: true, default_enabled: true, supported_efforts: ["max", "high", "low"], default_effort: "max" };
const DEEPSEEK = { mandatory: false, default_enabled: true, supported_efforts: ["max", "high", "low", "none"], default_effort: "high" };
const modelCard = (reasoning) => () => jsonResp({ data: { pricing: { prompt: "0.000001", completion: "0.000002" }, architecture: { input_modalities: ["text"] }, reasoning } });
const meta = (r) => ({ mandatory: !!r.mandatory, efforts: r.supported_efforts.filter(e => e !== "none").sort((a, b) => ["minimal", "low", "medium", "high", "xhigh", "max"].indexOf(a) - ["minimal", "low", "medium", "high", "xhigh", "max"].indexOf(b)), defaultEffort: r.default_effort });

const post = (update) => new Request("https://worker.test/", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(update) });
const execCtx = { waitUntil() {}, passThroughOnException() {} };

describe("reasoning fitted to the model", () => {
  test("snapEffort: a level the model has stays; otherwise the nearest (tie → the weaker); unknown list → as asked", () => {
    assert.equal(snapEffort("high", meta(GLM)), "high");
    assert.equal(snapEffort("medium", meta(GLM)), "low");   // low / high are equally near → the weaker
    assert.equal(snapEffort("xhigh", meta(GLM)), "high");   // high and max equally near → high
    assert.equal(snapEffort("minimal", meta(GLM)), "low");
    assert.equal(snapEffort("medium", null), "medium");
  });

  test("planReasoning: off on a model that can't stop thinking → its weakest level, hidden; off elsewhere → enabled:false", () => {
    assert.deepEqual(planReasoning(meta(GLM), false, "").reasoning, { effort: "low", exclude: true });
    assert.equal(planReasoning(meta(GLM), false, "").forced, true);
    assert.deepEqual(planReasoning(meta(DEEPSEEK), false, "").reasoning, { enabled: false });
    assert.deepEqual(planReasoning(meta(GLM), true, "").reasoning, { exclude: true }); // auto = the model's default
  });

  test("a mandatory model with reasoning off: ONE request (no 400 + retry), weakest level; the journal says what went out", async () => {
    FETCH.set("model", modelCard(GLM));
    const env = makeEnv();
    const ctx = makeCtxFor(makeMsg({ chatId: 81 }), env);
    await callOpenRouter(getGlobalConfig(env), [{ role: "user", content: "x" }], { ctx, reasoning: false, maxTokens: 2000, kind: "summary" });
    const calls = FETCH.of("/chat/completions");
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].body.reasoning, { effort: "low", exclude: true });
    assert.ok(calls[0].body.max_tokens >= 8000, "hidden thinking must not eat the digest");
    const row = await env.DB.prepare("SELECT detail FROM trace_events WHERE stage='llm' ORDER BY id DESC LIMIT 1").first();
    const req = JSON.parse(row.detail).request;
    assert.deepEqual(req.reasoning, { effort: "low", exclude: true });
    assert.equal(req.max_tokens, calls[0].body.max_tokens);
    assert.equal(req.wanted, "off");
  });

  test("a level the model lacks is sent as the nearest one, and the journal keeps what the chat wanted", async () => {
    FETCH.set("model", modelCard(GLM));
    const env = makeEnv();
    const ctx = makeCtxFor(makeMsg({ chatId: 82 }), env);
    await callOpenRouter(getGlobalConfig(env), [{ role: "user", content: "x" }], { ctx, reasoning: true, effort: "medium" });
    assert.deepEqual(FETCH.chatBody().reasoning, { effort: "low", exclude: true });
    const row = await env.DB.prepare("SELECT detail FROM trace_events WHERE stage='llm' ORDER BY id DESC LIMIT 1").first();
    assert.equal(JSON.parse(row.detail).request.wanted, "medium");
  });
});

describe("/model card + buttons", () => {
  test("the card says what the model can do and what actually goes out; buttons only for its levels, ✅ on the current", async () => {
    FETCH.set("model", modelCard(GLM));
    const cd = { ...DEFAULT_CHAT_DATA(), config: { model: "z-ai/glm-5.4", reasoning_effort: "medium" } };
    const ctx = makeCtxFor(makeMsg(), makeEnv(), cd);
    const out = await COMMANDS.model(ctx, { argText: "" });
    assert.match(out, /модель умеет: low · high · max · по умолчанию: max · выключить нельзя/);
    assert.match(out, /уровня medium у модели нет — уходит ближайший: low/);
    assert.match(out, /выключить у этой модели нельзя — уходит самый слабый уровень: low/); // the summary role is off
    const rows = ctx._replyMarkup.inline_keyboard;
    const chatRow = rows[1].map(b => b.text);
    assert.deepEqual(chatRow, ["✅ low", "high", "max", "авто (max)"]); // no "off": the model can't
    assert.equal(rows[1][1].callback_data, "rz:c:high");
    assert.equal(rows[3][0].callback_data, "rz:s:low");
  });

  test("/model reasoning <level>: a level the model lacks / off on a mandatory model are refused with what it CAN do", async () => {
    FETCH.set("model", modelCard(GLM));
    const cd = { ...DEFAULT_CHAT_DATA(), config: { model: "z-ai/glm-5.4" } };
    const ctx = makeCtxFor(makeMsg(), makeEnv(), cd);
    assert.match(await COMMANDS.model(ctx, { argText: "reasoning medium" }), /не умеет уровень medium\. Доступно: low · high · max/);
    assert.equal(ctx.chatData.config.reasoning_effort, undefined);
    assert.match(await COMMANDS.model(ctx, { argText: "summary reasoning off" }), /выключить нельзя/);
    assert.match(await COMMANDS.model(ctx, { argText: "reasoning max" }), /✅ Рассуждения чата.*уровень max/);
    assert.equal(ctx.chatData.config.reasoning_effort, "max");
  });

  test("/model <id> answers with the card of the NEW model (the switch → see its levels → tap flow)", async () => {
    FETCH.set("model", modelCard(DEEPSEEK));
    const ctx = makeCtxFor(makeMsg(), makeEnv());
    const out = await COMMANDS.model(ctx, { argText: "deepseek/deepseek-v4.1-flash" });
    assert.match(out, /установлен/);
    assert.match(out, /`deepseek\/deepseek-v4\.1-flash`/);
    assert.match(out, /модель умеет: low · high · max · по умолчанию: high/);
    assert.deepEqual(ctx._replyMarkup.inline_keyboard[1].map(b => b.text), ["выкл", "low", "high", "max", "✅ авто (high)"]);
  });

  test("a tap in a group: the setting is saved, the card is edited in place, the tap answered with a toast — no new message", async () => {
    FETCH.set("model", modelCard(GLM));
    const env = makeEnv();
    await seedChat(env, -500, { config: { model: "z-ai/glm-5.4" } });
    const update = { update_id: 777, callback_query: { id: "cb1", from: { id: 5, username: "someone" }, data: "rz:s:high", message: { message_id: 42, chat: { id: -500, type: "supergroup" } } } };
    await WORKER.fetch(post(update), env, execCtx);
    const conf = JSON.parse((await dbChat(env, -500)).config);
    assert.equal(conf.summary_reasoning, true);
    assert.equal(conf.summary_reasoning_effort, "high");
    const edit = FETCH.of("/editMessageText");
    assert.equal(edit.length, 1);
    assert.equal(edit[0].body.message_id, 42);
    assert.ok(edit[0].body.reply_markup.inline_keyboard[3].some(b => b.text === "✅ high"));
    const ans = FETCH.of("/answerCallbackQuery");
    assert.equal(ans.length, 1);
    assert.match(ans[0].body.text, /уровень high/);
    assert.equal(FETCH.sends().length, 0);
  });

  test("a refused tap (off on a mandatory model) only toasts the reason; the label row just hints", async () => {
    FETCH.set("model", modelCard(GLM));
    const env = makeEnv();
    await seedChat(env, -501, { config: { model: "z-ai/glm-5.4" } });
    await WORKER.fetch(post({ update_id: 778, callback_query: { id: "cb2", from: { id: 5 }, data: "rz:c:off", message: { message_id: 43, chat: { id: -501, type: "supergroup" } } } }), env, execCtx);
    assert.match(FETCH.of("/answerCallbackQuery")[0].body.text, /выключить нельзя/);
    assert.notEqual(JSON.parse((await dbChat(env, -501)).config).reasoning, false);
    await WORKER.fetch(post({ update_id: 779, callback_query: { id: "cb3", from: { id: 5 }, data: "rz:x", message: { message_id: 43, chat: { id: -501, type: "supergroup" } } } }), env, execCtx);
    assert.match(FETCH.of("/answerCallbackQuery")[1].body.text, /Выбери уровень/);
  });
});

describe("webhook delivers button taps", () => {
  const { maybeSyncWebhookUpdates } = H;
  test("a webhook subscribed only to messages is widened once (url, secret kept); then a KV flag skips the check", async () => {
    FETCH.set("getWebhookInfo", () => jsonResp({ ok: true, result: { url: "https://bot.example/", allowed_updates: ["message", "edited_message"], max_connections: 40 } }));
    const env = makeEnv({ TELEGRAM_WEBHOOK_SECRET: "s3" });
    await maybeSyncWebhookUpdates(env);
    const set = FETCH.of("/setWebhook");
    assert.equal(set.length, 1);
    assert.deepEqual(set[0].body, { url: "https://bot.example/", allowed_updates: ["message", "edited_message", "callback_query"], secret_token: "s3", max_connections: 40 });
    await maybeSyncWebhookUpdates(env);
    assert.equal(FETCH.of("/getWebhookInfo").length, 1); // remembered
  });
  test("Telegram's default subscription (no list) already includes taps → nothing is changed", async () => {
    FETCH.set("getWebhookInfo", () => jsonResp({ ok: true, result: { url: "https://bot.example/" } }));
    await maybeSyncWebhookUpdates(makeEnv());
    assert.equal(FETCH.of("/setWebhook").length, 0);
  });
});

describe("a reply said in another mode is hidden from the model", () => {
  test("tagged replies of another mode drop out; the current mode's and normal ones stay", async () => {
    const env = makeEnv();
    const config = { broken_level: 1, broken_until: Date.now() + 600_000 };
    const now = modeSignature(makeCtxFor(makeMsg({ chatType: "private", chatId: 702 }), env, { ...DEFAULT_CHAT_DATA(), config }));
    assert.match(now, /^m/);
    await seedChat(env, 702, { config, history: [
      { role: "user", content: "привет" },
      { role: "assistant", content: "ГРОМКИЙ ДРУГОЙ РЕЖИМ", meta: { mode: "mOther" } },
      { role: "assistant", content: "сл█маный но свой", meta: { mode: now } },
      { role: "assistant", content: "обычный ответ" },
      { role: "user", content: "ну?" },
    ] });
    await handleTelegramMessage(makeMsg({ chatType: "private", chatId: 702, text: "ау" }), env);
    const seen = FETCH.chatBody().messages.map(m => String(m.content)).join("\n");
    assert.ok(!seen.includes("ДРУГОЙ РЕЖИМ"));
    assert.ok(seen.includes("сл█маный но свой"));
    assert.ok(seen.includes("обычный ответ"));
  });
  test("no mode lines (no pack state, not broken) → no mode: nothing is tagged, nothing is hidden", () => {
    const ctx = makeCtxFor(makeMsg(), makeEnv());
    assert.equal(modeSignature(ctx) === "", modeLines(ctx).length === 0); // a pack may always carry a state line
    const whole = makeCtxFor(makeMsg(), makeEnv(), { ...DEFAULT_CHAT_DATA(), personaState: {} });
    assert.equal(modeSignature(whole) === "", modeLines(whole).length === 0);
  });
});

describe("the joke button: «Сломать» really breaks the bot", () => {
  const tapper = (env, chatId) => (id, data) => WORKER.fetch(post({ update_id: id, callback_query: { id: "b" + id, from: { id: 5 }, data, message: { message_id: 50, chat: { id: chatId, type: "supergroup" } } } }), env, execCtx);

  test("each «Сломать» raises the level (max 3) for 30 min; the crash screen offers «сильнее» + «Починить»; «Починить» mends it", async () => {
    const env = makeEnv();
    await seedChat(env, -600, { config: { model: "z-ai/glm-5.4" } });
    const tap = tapper(env, -600);
    const ctx = makeCtxFor(makeMsg(), makeEnv());
    await COMMANDS.model(ctx, { argText: "" });
    assert.deepEqual(ctx._replyMarkup.inline_keyboard.at(-2), [{ text: "🔨 Сломать", callback_data: "rz:break" }]);
    assert.deepEqual(ctx._replyMarkup.inline_keyboard.at(-1).map(b => b.callback_data), ["in:home", "x"]); // 🏠 Menu · ✖️ Close

    await tap(900, "rz:break");
    await tap(901, "rz:break");
    let conf = JSON.parse((await dbChat(env, -600)).config);
    assert.equal(conf.broken_level, 2);
    assert.ok(conf.broken_until > Date.now() + 29 * 60_000);
    assert.equal(conf.break_count, 2);
    const screen = FETCH.of("/editMessageText")[1].body;
    assert.match(screen.text, /сломан\* — уровень 2\/3/);
    assert.match(screen.text, /Поломка №2/);
    assert.deepEqual(screen.reply_markup.inline_keyboard[0].map(b => b.callback_data), ["rz:break", "rz:fix"]);

    await tap(902, "rz:break");
    await tap(903, "rz:break"); // already at the max — stays 3
    conf = JSON.parse((await dbChat(env, -600)).config);
    assert.equal(conf.broken_level, 3);
    assert.deepEqual(FETCH.of("/editMessageText")[3].body.reply_markup.inline_keyboard, [[{ text: "🩹 Починить", callback_data: "rz:fix" }]]);

    await tap(904, "rz:fix");
    conf = JSON.parse((await dbChat(env, -600)).config);
    assert.equal(conf.broken_level, 0);
    const back = FETCH.of("/editMessageText")[4].body;
    assert.match(back.text, /Модели этого чата/);
    assert.equal(back.reply_markup.inline_keyboard.at(-2)[0].callback_data, "rz:break");
    assert.equal(FETCH.sends().length, 0); // all in place
  });

  test("while broken: the prompt says so (last line), the reply goes out mangled, history keeps it clean + flagged", async () => {
    const env = makeEnv();
    await seedChat(env, 700, { config: { broken_level: 2, broken_until: Date.now() + 600_000 } });
    FETCH.set("chat", () => sse(["нормальный ответ про погоду"]));
    stubRandom(0);
    await handleTelegramMessage(makeMsg({ chatType: "private", chatId: 700, text: "как погода?" }), env);
    const system = FETCH.chatBody().messages[0].content;
    assert.match(system.split("\n").at(-1), /ТЫ СЛОМАН \(2\/3\)/);
    const sent = FETCH.sends()[0].body.text;
    assert.notEqual(sent, "нормальный ответ про погоду"); // mangled: "[ОШИБКА] █ормальный нормальный ответ…"
    assert.match(sent, /█/);
    const said = (await dbHistory(env, 700)).filter(h => h.role === "assistant").at(-1);
    assert.equal(said.content, "нормальный ответ про погоду");
    assert.match(said.meta.mode, /^m/); // tagged with the mode it was said in
  });

  test("once mended (or past the 30 min), the broken replies vanish from the model's view and the prompt is normal", async () => {
    const env = makeEnv();
    await seedChat(env, 701, {
      config: { broken_level: 3, broken_until: Date.now() - 1 }, // expired
      history: [
        { role: "user", content: "до поломки" },
        { role: "assistant", content: "Я ТОСТЕР █", meta: { broken: true } },
        { role: "user", content: "ну что, починился?" },
      ],
    });
    await handleTelegramMessage(makeMsg({ chatType: "private", chatId: 701, text: "ау" }), env);
    const body = FETCH.chatBody();
    assert.ok(!body.messages.some(m => String(m.content).includes("ТОСТЕР")));
    assert.ok(!body.messages[0].content.includes("СЛОМАН"));
    assert.ok(body.messages.some(m => String(m.content).includes("до поломки")));
  });

  test("glitchText: nothing at level 0; worse with each level; emoji survive whole", () => {
    const text = "Сегодня отличная погода для прогулки 🌤️ по парку";
    assert.equal(glitchText(text, 0), text);
    let i = 0; const seq = [0.1, 0.5, 0.3, 0.7, 0.2, 0.9, 0.4, 0.6, 0.8, 0.05];
    const rnd = () => seq[i++ % seq.length];
    const l1 = glitchText(text, 1, ["[ОШИБКА]"], rnd);
    const l3 = glitchText(text, 3, ["[ОШИБКА]"], rnd);
    assert.notEqual(l1, text);
    assert.ok(l3.length > l1.length);
    assert.ok(l1.includes("🌤️") && l3.includes("🌤️"));
  });
});
