import * as H from "./harness.mjs";
const {
  test, describe, assert, WORKER,
  COMMANDS, CONFIG_GROUPS, CONFIG_PRESETS, addMemory, listMemories,
  makeEnv, makeMsg, makeCtxFor, jsonResp, FETCH, seedChat, dbChat, dbHistory, DEFAULT_CHAT_DATA,
} = H;

const post = (update) => new Request("https://worker.test/", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(update) });
const execCtx = { waitUntil() {}, passThroughOnException() {} };
let seq = 5000;
// A tap on a card in chat `chatId` by user `from`; returns the toast, the edited card (if any) and whether it closed.
async function tap(env, chatId, data, from = { id: 7, username: "stas", first_name: "Стас" }, type = "supergroup") {
  const before = { edits: FETCH.of("/editMessageText").length, answers: FETCH.of("/answerCallbackQuery").length, dels: FETCH.of("/deleteMessage").length };
  await WORKER.fetch(post({ update_id: ++seq, callback_query: { id: "q" + seq, from, data, message: { message_id: 77, chat: { id: chatId, type } } } }), env, execCtx);
  const edit = FETCH.of("/editMessageText")[before.edits]?.body;
  return {
    toast: FETCH.of("/answerCallbackQuery")[before.answers]?.body?.text || "",
    text: (edit?.text || "").replace(/\\(.)/g, "$1"), // the card as people read it (MarkdownV2 escapes off)
    rows: edit?.reply_markup?.inline_keyboard || [],
    closed: FETCH.of("/deleteMessage").length > before.dels,
  };
}
const conf = async (env, id) => JSON.parse((await dbChat(env, id)).config || "{}");
const datas = (rows) => rows.flat().map(b => b.callback_data);
const mainGroup = () => Object.keys(CONFIG_GROUPS).indexOf("cfg_group_main");

describe("/info — the hub", () => {
  test("status + a button to every card, pause, close", async () => {
    const ctx = makeCtxFor(makeMsg(), makeEnv());
    const out = await COMMANDS.info(ctx, { argText: "" });
    assert.match(out, /Активен/);
    assert.deepEqual(datas(ctx._replyMarkup.inline_keyboard), ["cf:home", "rz:home", "mm:home", "rp:home", "in:pause", "x"]);
  });

  test("pause from the hub: the bot pauses, the button flips, the card says who did it", async () => {
    const env = makeEnv();
    await seedChat(env, -900, {});
    const r = await tap(env, -900, "in:pause");
    assert.equal((await dbChat(env, -900)).paused, 1);
    assert.ok(datas(r.rows).includes("in:resume"));
    assert.match(r.text, /Последнее изменение: Стас — пауза/);
    await tap(env, -900, "in:resume");
    assert.equal((await dbChat(env, -900)).paused, 0);
  });

  test("«✖️ Закрыть» deletes the card; any card can go back to the hub", async () => {
    const env = makeEnv();
    await seedChat(env, -901, {});
    assert.equal((await tap(env, -901, "x")).closed, true);
    const r = await tap(env, -901, "in:home");
    assert.ok(datas(r.rows).includes("cf:home"));
  });
});

describe("/config — settings by section", () => {
  test("home: a button per section, models, presets (when the pack has some), menu + close", async () => {
    const ctx = makeCtxFor(makeMsg(), makeEnv());
    await COMMANDS.config(ctx, { argText: "" });
    const d = datas(ctx._replyMarkup.inline_keyboard);
    Object.keys(CONFIG_GROUPS).forEach((_, i) => assert.ok(d.includes(`cf:g:${i}`)));
    assert.ok(d.includes("rz:home"));
    for (const p of Object.keys(CONFIG_PRESETS)) assert.ok(d.includes(`cf:p:${p}`));
    assert.deepEqual(d.slice(-2), ["in:home", "x"]);
  });

  test("a switch is one tap (✅/⬜), a value is one tap from its row; both show up as the last change", async () => {
    const env = makeEnv();
    await seedChat(env, -902, {});
    let r = await tap(env, -902, `cf:g:${mainGroup()}`);
    assert.ok(r.rows.flat().some(b => b.callback_data === "cf:t:random" && b.text.startsWith("✅")));
    r = await tap(env, -902, "cf:t:random");
    assert.equal((await conf(env, -902)).random, false);
    assert.ok(r.rows.flat().some(b => b.callback_data === "cf:t:random" && b.text.startsWith("⬜")));
    assert.match(r.text, /Встревать самому — \*выкл\* ✏️/i);
    assert.match(r.text, /Последнее изменение: Стас — Встревать самому: выкл/i);
    const btn25 = r.rows.flat().find(b => b.callback_data.startsWith("cf:v:answer_prob:") && b.text.includes("25%"));
    r = await tap(env, -902, btn25.callback_data);
    assert.equal((await conf(env, -902)).answer_prob, 0.25);
    assert.ok(r.rows.flat().some(b => b.callback_data === btn25.callback_data && b.text.startsWith("✅")));
  });

  test("the model-owned keys aren't duplicated here — the section links to the models card", async () => {
    const ctx = makeCtxFor(makeMsg(), makeEnv());
    await COMMANDS.config(ctx, { argText: "thinking" });
    const d = datas(ctx._replyMarkup.inline_keyboard);
    assert.ok(!d.some(x => x.startsWith("cf:t:reasoning") || x.startsWith("cf:v:reasoning_effort")));
    assert.ok(d.includes("rz:home"));
    assert.ok(d.some(x => x.startsWith("cf:v:max_tokens:")));
  });

  test("/config <key> <value> answers with that key's section, the result on top", async () => {
    const ctx = makeCtxFor(makeMsg(), makeEnv());
    const out = await COMMANDS.config(ctx, { argText: "vision on" });
    assert.match(out, /установлен/);
    assert.match(out, /Смотреть фото — \*вкл\*/i);
    assert.ok(datas(ctx._replyMarkup.inline_keyboard).includes("cf:t:vision"));
  });
});

describe("/memory — the card", () => {
  test("facts page by page, a 🗑 per fact with a confirmation", async () => {
    const env = makeEnv();
    await seedChat(env, -903, {});
    const ctx = makeCtxFor(makeMsg({ chatId: -903 }), env);
    for (let i = 1; i <= 8; i++) await addMemory(ctx, `факт номер ${i}`, "manual");
    let r = await tap(env, -903, "mm:l:0");
    assert.match(r.text, /стр\. 1\/2, всего 8/);
    assert.match(r.text, /6\. ✍️ факт номер 6/);
    r = await tap(env, -903, "mm:l:1");
    assert.match(r.text, /8\. ✍️ факт номер 8/);
    const del = r.rows.flat().find(b => b.text === "🗑 8");
    r = await tap(env, -903, del.callback_data);
    assert.match(r.text, /Удалить этот факт\?/);
    assert.equal((await listMemories(env, -903)).length, 8); // not yet
    r = await tap(env, -903, r.rows[0][0].callback_data);    // «Да, удалить»
    assert.equal(r.toast, "Факт удалён.");
    assert.equal((await listMemories(env, -903)).length, 7);
  });

  test("«Забыть…» → what → «точно?» → done (history here)", async () => {
    const env = makeEnv();
    await seedChat(env, -904, { history: [{ role: "user", content: "привет" }], role: "зек" });
    let r = await tap(env, -904, "mm:f");
    assert.ok(datas(r.rows).includes("mm:f:history"));
    r = await tap(env, -904, "mm:f:history");
    assert.match(r.text, /Точно забыть: \*История\*/);
    assert.equal((await dbHistory(env, -904)).length, 1); // not yet
    r = await tap(env, -904, "mm:fy:history");
    assert.equal((await dbHistory(env, -904)).length, 0);
    assert.equal((await dbChat(env, -904)).role, "зек"); // only the history
  });
});

describe("/rp — ready roles", () => {
  test("a role in one tap (✅ on it), back to the own voice in one more", async () => {
    const env = makeEnv();
    await seedChat(env, -905, {});
    const ctx = makeCtxFor(makeMsg({ chatId: -905 }), env);
    await COMMANDS.rp(ctx, { argText: "" });
    const first = ctx._replyMarkup.inline_keyboard[0][0];
    assert.equal(first.callback_data, "rp:s:0");
    let r = await tap(env, -905, "rp:s:0");
    assert.ok((await dbChat(env, -905)).role);
    assert.ok(r.rows[0][0].text.startsWith("✅"));
    r = await tap(env, -905, "rp:x");
    assert.equal((await dbChat(env, -905)).role, null);
  });
});

describe("settings_admins_only — in a group only the chat's admins change things", () => {
  test("a member is refused (button and text), looking still works; an admin passes; a private chat is free", async () => {
    const env = makeEnv();
    await seedChat(env, -906, { config: { settings_admins_only: true } });
    let r = await tap(env, -906, "cf:t:random");
    assert.match(r.toast, /только админы/);
    assert.equal((await conf(env, -906)).random, undefined);
    r = await tap(env, -906, "cf:home"); // looking is fine
    assert.ok(datas(r.rows).includes("cf:g:0"));

    const member = makeCtxFor(makeMsg({ chatId: -906, chatType: "supergroup", username: "rando" }), env, { ...DEFAULT_CHAT_DATA(), config: { settings_admins_only: true } });
    assert.match(await COMMANDS.config(member, { argText: "random off" }), /только админы/);
    assert.match(await COMMANDS.stop(member, { argText: "" }), /только админы/);

    FETCH.set("getChatMember", () => jsonResp({ ok: true, result: { status: "administrator" } }));
    await tap(env, -906, "cf:t:random", { id: 8, username: "boss" });
    assert.equal((await conf(env, -906)).random, false);

    const priv = makeCtxFor(makeMsg({ chatType: "private" }), env, { ...DEFAULT_CHAT_DATA(), config: { settings_admins_only: true } });
    await COMMANDS.config(priv, { argText: "vision on" });
    assert.equal(priv.chatData.config.vision, true);
  });
});

describe("probabilities below 1%", () => {
  const { parseConfigValue, CONFIG_SCHEMA, formatCfgValue, cfgChoices } = H;
  test("typed as a percentage (1%, 0,5%) or a fraction; shown with a decimal when below 1%; offered on the card", () => {
    const meta = CONFIG_SCHEMA.answer_prob;
    assert.deepEqual(parseConfigValue(meta, "1%", "ru"), { ok: true, value: 0.01 });
    assert.deepEqual(parseConfigValue(meta, "0,5%", "ru"), { ok: true, value: 0.005 });
    assert.deepEqual(parseConfigValue(meta, "0,01", "ru"), { ok: true, value: 0.01 });
    assert.equal(parseConfigValue(meta, "150%", "ru").ok, false);
    assert.equal(formatCfgValue("ru", "answer_prob", 0.005), "0.5%");
    assert.equal(formatCfgValue("ru", "answer_prob", 0.015), "1.5%");
    assert.equal(formatCfgValue("ru", "answer_prob", 0.1), "10%");
    assert.ok(cfgChoices("answer_prob", 0.02).includes(0.005) && cfgChoices("answer_prob", 0.02).includes(0.01));
  });
});
