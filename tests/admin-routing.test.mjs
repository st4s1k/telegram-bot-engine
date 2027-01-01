import * as H from "./harness.mjs";
const {
  test, describe, assert, WORKER,

  toMarkdownV2, sendTelegramMessage, sendAndStore, isFallbackMessage,
  dedupeHistory, collapseConsecutiveDuplicates, trimHistoryByChars, historyChars,
  appendHistory, updateHistoryMessage,
  getGlobalConfig, mergeConfig, parseConfigValue, setConfigParam, buildConfigHelp,
  buildHelp, buildInfoStatus, CONFIG_SCHEMA, CONFIG_GROUPS,
  parseCommandAndArg, isCommand, stripBotMentions, parseRoots, escapeRegExp, lastToken,
  pickOne, newReqId, messageMentionsBot, resolveUserName, pickTargetName, pickRandomUserText,
  getReplyText, getUserName, chatTitleFromMsg, getUserMeta, buildUserItem, buildAssistantItem,
  buildCommandRegex,
  makeCtx, visualFromMsg, visualLabel, visualNote, photoCacheKey, pickVisionDetail, albumContext,
  assemblePrompt, buildDefaultPrompt, buildReplyPrompt, buildVisionPrompt, buildPhotoFromCachePrompt,
  PHOTO_DELIM,
  DEFAULT_CHAT_DATA, getChatData, flushChatData, updatePersonaState, setRole, setPaused, saveChatConfig,
  addSpend, cachePhotoDesc, PHOTO_CACHE_CAP,
  callOpenRouter, runLLMWithHistory, toLLMMessages, formatWithMeta, asciiHeader,
  fetchModelPrice, fetchOpenRouterUsage,
  getTelegramPhotoUrl, runVision, handlePhotoMessage, describeCtxPhoto, getReplySource,
  logIgnoredPhoto,
  shouldAnswer, pickRandomRandomKind, tryQuickReply, tryCommand, handleChatMessage,
  handleTelegramMessage, COMMANDS, LLM_COMMANDS, TECH_COMMANDS,
  RANDOM_HANDLERS,
  TELEGRAM_MSG_LIMIT, HISTORY_HARD_CAP_ITEMS, FALLBACK_LLM_ERROR, FALLBACK_NO_CREDITS,

  makeEnv, makeMsg, makeKV, makeCtxFor, photoSizes, sse, jsonResp, streamResp,
  stubRandom, restoreRandom, CONSOLE, clearConsole, FETCH, newFetch,
  seedChat, dbChat, dbHistory, dbMemories, buildBotCommands, LEAVE_COMMANDS,
} = H;

describe("COMMANDS.admin", () => {
  async function adminEnv() {
    const env = makeEnv();
    await seedChat(env, -100, {
      history: [{ role: "user", content: "a", meta: { message_id: 1 } }, { role: "assistant", content: "b", meta: { message_id: 2 } }],
      spend: 0.01, spendCount: 2, role: "x", _name: "Группа A", config: { model: "m/x" }, personaState: { mood: 3 },
    });
    await seedChat(env, 42, { history: [], _name: "Аня" });
    return env;
  }
  const adminMsg = () => makeMsg({ username: "admin", chatType: "private" });

  test("non-admin → null", async () => {
    const ctx = makeCtxFor(makeMsg({ username: "vasya", chatType: "private" }), await adminEnv());
    assert.equal(await COMMANDS.admin(ctx, { argText: "chats" }), null);
  });
  test("admin, but not in a private chat → null", async () => {
    const ctx = makeCtxFor(makeMsg({ username: "admin", chatType: "group" }), await adminEnv());
    assert.equal(await COMMANDS.admin(ctx, { argText: "chats" }), null);
  });
  test("without a subcommand → help", async () => {
    const ctx = makeCtxFor(adminMsg(), await adminEnv());
    assert.match(await COMMANDS.admin(ctx, { argText: "" }), /Админ-команды/);
  });

  test("ADMIN_USERNAMES: anyone from the CSV list (with spaces) is an admin", async () => {
    const env = makeEnv({ ADMIN_USERNAMES: "alice, admin , Bob" });
    for (const u of ["alice", "bob", "admin"]) {
      const ctx = makeCtxFor(makeMsg({ username: u, chatType: "private" }), env);
      assert.match(await COMMANDS.admin(ctx, { argText: "" }), /Админ-команды/, `${u} should be an admin`);
    }
  });

  test("ADMIN_USER_IDS: admin by immutable user id (any username)", async () => {
    const env = makeEnv({ ADMIN_USER_IDS: "777, 999" });
    const ok = makeCtxFor(makeMsg({ from: { id: 999, username: "stranger" }, chatType: "private" }), env);
    assert.match(await COMMANDS.admin(ok, { argText: "" }), /Админ-команды/);
    const no = makeCtxFor(makeMsg({ from: { id: 123, username: "stranger" }, chatType: "private" }), env);
    assert.equal(await COMMANDS.admin(no, { argText: "" }), null);
  });
  test("ADMIN_USERNAMES: case-insensitive username comparison", async () => {
    const env = makeEnv({ ADMIN_USERNAMES: "alice" });
    const ctx = makeCtxFor(makeMsg({ username: "ALICE", chatType: "private" }), env);
    assert.match(await COMMANDS.admin(ctx, { argText: "" }), /Админ-команды/);
  });
  test("ADMIN_USERNAMES: anyone not in the list → null (default admin displaced)", async () => {
    const env = makeEnv({ ADMIN_USERNAMES: "alice,bob" });
    const ctx = makeCtxFor(makeMsg({ username: "admin", chatType: "private" }), env);
    assert.equal(await COMMANDS.admin(ctx, { argText: "" }), null);
  });
  test("ADMIN_USERNAMES empty → NO admins (engine has no hardcoded default)", async () => {
    const ctx = makeCtxFor(makeMsg({ username: "admin", chatType: "private" }), makeEnv({ ADMIN_USERNAMES: "" }));
    assert.equal(await COMMANDS.admin(ctx, { argText: "" }), null);
  });
  test("chats → list of sessions with spend", async () => {
    const ctx = makeCtxFor(adminMsg(), await adminEnv());
    const out = await COMMANDS.admin(ctx, { argText: "chats" });
    assert.ok(out.includes("Сессии"));
    assert.ok(out.includes("-100"));
    assert.ok(out.includes("Суммарный расход"));
  });
  test("stats → summary", async () => {
    const ctx = makeCtxFor(adminMsg(), await adminEnv());
    const out = await COMMANDS.admin(ctx, { argText: "stats" });
    assert.ok(out.includes("Сводка"));
    assert.ok(out.includes("личных"));
  });
  test("chat <id> → session details", async () => {
    const ctx = makeCtxFor(adminMsg(), await adminEnv());
    const out = await COMMANDS.admin(ctx, { argText: "chat -100" });
    assert.ok(out.includes("-100"));
    assert.ok(out.includes("Группа A"));
  });
  test("chat <id> /<cmd>: an allowed command runs in the target chat", async () => {
    const env = await adminEnv();
    const ctx = makeCtxFor(adminMsg(), env);
    const out = await COMMANDS.admin(ctx, { argText: "chat -100 /rp ты вежливый" });
    assert.ok(out.includes("rp"));
    assert.ok(out.includes("принята"));
    assert.equal((await dbChat(env, -100)).role, "ты вежливый");
  });
  test("chat <id> /<cmd>: info reads the target chat's status (its model, not the admin's)", async () => {
    const ctx = makeCtxFor(adminMsg(), await adminEnv());
    const out = await COMMANDS.admin(ctx, { argText: "chat -100 /info" });
    assert.ok(out.includes("info"));
    assert.ok(out.includes("🎭"));
    assert.ok(out.includes("m/x"));
  });
  test("chat <id> /<cmd>: model requests the price of the target chat's model, not the admin's default", async () => {
    const ctx = makeCtxFor(adminMsg(), await adminEnv());
    await COMMANDS.admin(ctx, { argText: "chat -100 /model" });
    const urls = FETCH.of("/model/").map(c => c.url);
    assert.ok(urls.some(u => u.includes("/model/m/x")), urls.join(" | "));
    assert.ok(!urls.some(u => u.includes("test/model")), "the admin's model must not be requested");
  });
  test("chat <id> /<cmd>: an LLM preview does NOT persist to the target chat (memory/history/spend)", async () => {
    const env = makeEnv();
    await seedChat(env, -100, {
      config: { rag: true },
      spend: 0.01, spendCount: 2,
      history: [
        { role: "user", content: "меня зовут Иван, работаю в Кишинёве", meta: { message_id: 1 } },
        { role: "user", content: "люблю рыбалку по выходным", meta: { message_id: 2 } },
        { role: "assistant", content: "ага", meta: { message_id: 3 } },
      ],
    });
    const ctx = makeCtxFor(adminMsg(), env);

    FETCH.set("chat", () => sse(["- Ивана зовут Иван\n- Любит рыбалку"], { cost: 0.05 }));
    const out = await COMMANDS.admin(ctx, { argText: "chat -100 /summary" });
    assert.ok(out.includes("summary"));
    assert.equal((await dbMemories(env, -100)).length, 0);
    assert.equal((await dbHistory(env, -100)).length, 3);
    assert.equal(Number((await dbChat(env, -100)).spend), 0.01);
  });
  test("chat <id> /<command> runs the command in the target chat (chat_cmd stays an alias)", async () => {
    const env = await adminEnv();
    const ctx = makeCtxFor(adminMsg(), env);
    const out = await COMMANDS.admin(ctx, { argText: "chat -100 /rp ты вежливый" });
    assert.ok(out.includes("rp") && out.includes("принята"), out);
    assert.equal((await dbChat(env, -100)).role, "ты вежливый");
    assert.match(await COMMANDS.admin(ctx, { argText: "chat -100 /admin chats" }), /недопустимая команда/i);
    assert.match(await COMMANDS.admin(ctx, { argText: "chat abc /info" }), /числовой chatId/);
  });
  test("chat <id> <text>: a preview of the bot's reply IN that chat — its history + memory in the prompt; nothing sent or stored", async () => {
    const env = makeEnv({ ENABLE_RAG: "true" });
    await seedChat(env, -100, {
      spend: 0.01, spendCount: 2, role: "ты вежливый",
      history: [
        { role: "user", content: "у Лены болят зубы", meta: { message_id: 1 } },
        { role: "assistant", content: "ага", meta: { message_id: 2 } },
      ],
    });
    const target = makeCtxFor(makeMsg({ chatId: -100, chatType: "group" }), env);
    await H.addMemory(target, "Лена планирует поставить зубной имплант, но ещё не приняла окончательное решение.", "auto");
    const ctx = makeCtxFor(adminMsg(), env);
    let n = 0;
    FETCH.set("chat", () => (++n === 1 ? sse(["Лена зубной имплант"]) : sse(["превью-ответ"])));
    const out = await COMMANDS.admin(ctx, { argText: "chat -100 а она решилась на имплант?" });
    assert.match(out, /превью ответа/);
    assert.ok(out.includes("превью-ответ"), out);
    const calls = FETCH.of("/chat/completions");
    assert.equal(calls.length, 2);
    const reply = calls[1].body.messages;
    const sys = reply[0].content;
    assert.ok(sys.includes("зубной имплант"), sys);
    assert.ok(/\[\d{4}-\d{2}-\d{2}\] Лена планирует/.test(sys), sys);
    assert.ok(sys.includes("ты вежливый"), sys);
    assert.ok(reply.some(m => m.role === "user" && m.content.includes("болят зубы")));
    assert.ok(reply.at(-1).content.includes("а она решилась на имплант?"));
    assert.equal(FETCH.sends().length, 0);
    assert.equal((await dbHistory(env, -100)).length, 2);
    assert.equal(Number((await dbChat(env, -100)).spend), 0.01);
    assert.equal((await H.dbMemories(env, -100)).length, 1);
  });
  test("chat <id> without a tail is still the session details", async () => {
    const ctx = makeCtxFor(adminMsg(), await adminEnv());
    assert.ok((await COMMANDS.admin(ctx, { argText: "chat -100" })).includes("Группа A"));
  });
  test("chat <id> /<cmd>: the admin command is rejected (no recursion)", async () => {
    const ctx = makeCtxFor(adminMsg(), await adminEnv());
    const out = await COMMANDS.admin(ctx, { argText: "chat -100 /admin chats" });
    assert.match(out, /недопустимая команда/i);
  });
});

describe("handleTelegramMessage", () => {
  test("plain text in a private chat → replies, history in D1 (input + reply)", async () => {
    const env = makeEnv();
    FETCH.set("chat", () => sse(["привет-привет"]));
    await handleTelegramMessage(makeMsg({ chatType: "private", chatId: 555, text: "хай" }), env);
    assert.equal(FETCH.sends()[0].body.text.includes("привет"), true);
    const hist = await dbHistory(env, 555);
    assert.ok(hist.some(h => h.role === "user" && h.content === "хай"));
    assert.ok(hist.some(h => h.role === "assistant" && h.content.includes("привет")));
  });

  test("edit → updates history, does NOT reply", async () => {
    const env = makeEnv();
    await seedChat(env, 555, { history: [{ role: "user", content: "старое", meta: { message_id: 10 } }] });
    await handleTelegramMessage(makeMsg({ chatType: "private", chatId: 555, message_id: 10, text: "новое" }), env, true);
    assert.equal(FETCH.sends().length, 0);
    assert.equal((await dbHistory(env, 555))[0].content, "новое");
  });

  test("photo without vision and without a command → photo branch (note), no reply", async () => {
    const env = makeEnv();
    await handleTelegramMessage(makeMsg({ chatType: "private", chatId: 555, photo: photoSizes("K"), caption: "гляди" }), env);
    assert.equal(FETCH.sends().length, 0);
    assert.ok((await dbHistory(env, 555)).at(-1).content.includes("[фото"));
  });

  test("paused and not a command → logs, but stays silent", async () => {
    const env = makeEnv();
    await seedChat(env, 555, { paused: true });
    await handleTelegramMessage(makeMsg({ chatType: "private", chatId: 555, text: "эй" }), env);
    assert.equal(FETCH.sends().length, 0);
    assert.equal((await dbHistory(env, 555)).at(-1).content, "эй");
  });

  test("while paused, the /resume command is processed", async () => {
    const env = makeEnv();
    await seedChat(env, 555, { paused: true });
    await handleTelegramMessage(makeMsg({ chatType: "private", chatId: 555, text: "/resume" }), env);
    assert.equal(FETCH.sends().length, 1);
    assert.ok(!(await dbChat(env, 555)).paused);
  });

  test("a TECH command (/help) is NOT written to history (neither the call nor the reply)", async () => {
    const env = makeEnv();
    await seedChat(env, 555, { history: [{ role: "user", content: "раньше", meta: { message_id: 1 } }] });
    await handleTelegramMessage(makeMsg({ chatType: "private", chatId: 555, message_id: 50, text: "/help" }), env);
    assert.equal(FETCH.sends().length, 1);
    const hist = await dbHistory(env, 555);
    assert.ok(!hist.some(h => h.content === "/help"));
    assert.ok(!hist.some(h => h.role === "assistant"));
    assert.equal(hist.length, 1);
  });

  test("updates the chat name (_name) from the incoming message", async () => {
    const env = makeEnv();
    FETCH.set("chat", () => sse(["ок"]));
    await handleTelegramMessage(makeMsg({ chatType: "group", chatId: -100, chatTitle: "Беседа", text: "@testbot привет" }), env);
    assert.equal((await dbChat(env, -100)).name, "Беседа");
  });

  test("unknown /command in a private chat → hint, no LLM call, not stored in history", async () => {
    const env = makeEnv();
    await handleTelegramMessage(makeMsg({ chatType: "private", chatId: 555, text: "/foobar" }), env);
    assert.equal(FETCH.of("/chat/completions").length, 0);
    assert.equal(FETCH.sends().length, 1);
    assert.ok(FETCH.sends()[0].body.text.includes("/foobar"));
    assert.equal((await dbHistory(env, 555)).length, 0);
  });

  test("unknown /command@ourbot in a group → hint (addressed to us)", async () => {
    const env = makeEnv();
    await handleTelegramMessage(makeMsg({ chatType: "group", chatId: -100, text: "/foobar@testbot" }), env);
    assert.equal(FETCH.sends().length, 1);
    assert.ok(FETCH.sends()[0].body.text.includes("/foobar"));
  });

  test("unknown /command@otherbot in a group → silent (it's for another bot)", async () => {
    const env = makeEnv();
    await seedChat(env, -100, { config: { random: false } });
    await handleTelegramMessage(makeMsg({ chatType: "group", chatId: -100, text: "/foobar@otherbot" }), env);
    assert.equal(FETCH.sends().length, 0);
  });

  test("bare unknown /command in a group (not addressed) → no hint", async () => {
    const env = makeEnv();
    const cd = { random: false };
    await seedChat(env, -100, { config: cd });
    await handleTelegramMessage(makeMsg({ chatType: "group", chatId: -100, text: "/foobar" }), env);
    assert.equal(FETCH.sends().length, 0);
  });
});

describe("default.fetch (webhook)", () => {
  const ctxObj = { waitUntil() {} };
  const post = (update) => ({ method: "POST", json: async () => update });

  test("menu self-sync on deploy: the FIRST update in an isolate pushes setMyCommands, later ones skip", async () => {
    H._resetMenuSyncMemo();
    const env = makeEnv();
    let bg;
    const capturingCtx = { waitUntil(p) { bg = p; } };
    FETCH.set("chat", () => sse(["хай"]));
    await WORKER.fetch(post({ update_id: 900, message: makeMsg({ chatType: "private", chatId: 555, text: "привет" }) }), env, capturingCtx);
    assert.ok(bg);
    await bg;
    const syncCalls = FETCH.of("/setMyCommands").length;
    assert.ok(syncCalls > 0, "fresh isolate + new fingerprint → the menu is pushed");

    bg = undefined;
    await WORKER.fetch(post({ update_id: 901, message: makeMsg({ chatType: "private", chatId: 555, text: "ещё" }) }), env, capturingCtx);
    assert.equal(bg, undefined);
    assert.equal(FETCH.of("/setMyCommands").length, syncCalls);
  });

  test("GET → string about the worker running", async () => {
    const res = await WORKER.fetch({ method: "GET" }, makeEnv(), ctxObj);
    assert.ok((await res.text()).includes("running"));
  });

  test("message without text/photo/sticker → ok, no processing", async () => {
    const env = makeEnv();
    const upd = { update_id: 1, message: { chat: { id: 1, type: "private" }, from: {}, message_id: 1 } };
    const res = await WORKER.fetch(post(upd), env, ctxObj);
    assert.equal(await res.text(), "ok");
    assert.equal(FETCH.sends().length, 0);
  });

  test("valid message → processed", async () => {
    const env = makeEnv();
    FETCH.set("chat", () => sse(["здарова"]));
    const upd = { update_id: 2, message: makeMsg({ chatType: "private", chatId: 555, text: "привет" }) };
    const res = await WORKER.fetch(post(upd), env, ctxObj);
    assert.equal(await res.text(), "ok");
    assert.equal(FETCH.sends().length, 1);
  });

  test("dedup by update_id: a repeated update is ignored", async () => {
    const env = makeEnv();
    FETCH.set("chat", () => sse(["раз"]));
    const upd = { update_id: 77, message: makeMsg({ chatType: "private", chatId: 555, text: "привет" }) };
    await WORKER.fetch(post(upd), env, ctxObj);
    assert.equal(FETCH.sends().length, 1);
    await WORKER.fetch(post(upd), env, ctxObj);
    assert.equal(FETCH.sends().length, 1);
  });

  test("KV failure in dedup is fail-open → the message is still processed", async () => {
    const env = makeEnv();
    env.KV = { get: async () => { throw new Error("kv down"); }, put: async () => {} };
    FETCH.set("chat", () => sse(["отвечу несмотря на сбой KV"]));
    const upd = { update_id: 4242, message: makeMsg({ chatType: "private", chatId: 555, text: "привет" }) };
    const res = await WORKER.fetch(post(upd), env, ctxObj);
    assert.equal(await res.text(), "ok");
    assert.equal(FETCH.sends().length, 1);
    assert.ok(CONSOLE.warn.some(l => l.includes("dedup check failed")));
  });

  test("an error in the handler is swallowed → always ok", async () => {
    const env = makeEnv();
    delete env.DB;
    FETCH.set("chat", () => sse(["ок"]));
    const upd = { update_id: 3, message: makeMsg({ chatType: "private", text: "привет" }) };
    const res = await WORKER.fetch(post(upd), env, ctxObj);
    assert.equal(await res.text(), "ok");
  });

  test("broken JSON in the body → ok, no crash", async () => {
    const badReq = { method: "POST", json: async () => { throw new SyntaxError("bad json"); } };
    const res = await WORKER.fetch(badReq, makeEnv(), ctxObj);
    assert.equal(await res.text(), "ok");
  });

  test("message with only a sticker → processed (photo branch)", async () => {
    const env = makeEnv();
    const upd = { update_id: 10, message: { chat: { id: 555, type: "private" }, from: { first_name: "A" }, message_id: 1, sticker: { file_id: "s", file_unique_id: "u", emoji: "😂" } } };
    const res = await WORKER.fetch(post(upd), env, ctxObj);
    assert.equal(await res.text(), "ok");
    assert.equal(FETCH.sends().length, 0);
    assert.ok((await dbHistory(env, 555)).at(-1).content.includes("[стикер"));
  });
});

describe("audit: entry point and routing", () => {
  test("a D1 write error in finally is swallowed (not rethrown)", async () => {
    const env = makeEnv();
    const realDB = env.DB;

    env.DB = {
      prepare(sql) {
        if (sql.includes("INSERT INTO chats")) return { bind: () => ({ run: async () => { throw new Error("d1 down"); } }) };
        return realDB.prepare(sql);
      },
      batch: (s) => realDB.batch(s),
    };
    FETCH.set("chat", () => sse(["ок"]));
    await handleTelegramMessage(makeMsg({ chatType: "private", chatId: 555, text: "привет" }), env);
    assert.equal(FETCH.sends().length, 1);
    assert.ok(CONSOLE.error.some(l => l.includes("flushChatData")));
  });

  test("getChatData read failure → critical admin alert (to ADMIN_CHAT_IDS)", async () => {
    const env = makeEnv({ ADMIN_CHAT_IDS: "999" });
    await seedChat(env, 556, { role: "x" });
    const realDB = env.DB;
    env.DB = {
      prepare(sql) {
        if (sql.includes("SELECT * FROM chats")) return { bind: () => ({ first: async () => { throw new Error("d1 read down"); } }) };
        return realDB.prepare(sql);
      },
      batch: (s) => realDB.batch(s),
    };
    FETCH.set("chat", () => sse(["ок"]));
    await handleTelegramMessage(makeMsg({ chatType: "private", chatId: 556, text: "привет" }), env);
    const alerts = FETCH.sends().filter(s => s.body.chat_id === 999);
    assert.equal(alerts.length, 1);
    assert.ok(alerts[0].body.text.includes("getChatData"));
  });

  test("flushChatData write failure → critical admin alert (to ADMIN_CHAT_IDS)", async () => {
    const env = makeEnv({ ADMIN_CHAT_IDS: "999" });
    const realDB = env.DB;
    env.DB = {
      prepare(sql) {
        if (sql.includes("INSERT INTO chats")) return { bind: () => ({ run: async () => { throw new Error("d1 down"); } }) };
        return realDB.prepare(sql);
      },
      batch: (s) => realDB.batch(s),
    };
    FETCH.set("chat", () => sse(["ок"]));
    await handleTelegramMessage(makeMsg({ chatType: "private", chatId: 555, text: "привет" }), env);
    const alerts = FETCH.sends().filter(s => s.body.chat_id === 999);
    assert.equal(alerts.length, 1);
    assert.ok(alerts[0].body.text.includes("flushChatData"));
  });

  test("a chats READ failure in getChatData does not overwrite the real row with defaults", async () => {
    const env = makeEnv();
    await seedChat(env, 556, { role: "маньяк", spend: 1.23, spendCount: 5, config: { rag: true }, _dailyUptoId: 42 });
    const realDB = env.DB;

    env.DB = {
      prepare(sql) {
        if (sql.includes("SELECT * FROM chats")) return { bind: () => ({ first: async () => { throw new Error("d1 read down"); } }) };
        return realDB.prepare(sql);
      },
      batch: (s) => realDB.batch(s),
    };
    FETCH.set("chat", () => sse(["ок"]));
    await handleTelegramMessage(makeMsg({ chatType: "private", chatId: 556, text: "привет" }), env);
    env.DB = realDB;

    const row = await dbChat(env, 556);
    assert.equal(row.role, "маньяк");
    assert.equal(Number(row.spend), 1.23);
    assert.equal(Number(row.daily_upto_id), 42);
    const hist = await dbHistory(env, 556);
    assert.ok(hist.some(h => h.content === "привет"));
  });
});

describe("audit: admin helpers", () => {
  test("admin chat without an id → hint", async () => {
    const ctx = makeCtxFor(makeMsg({ username: "admin", chatType: "private" }), makeEnv());
    assert.match(await COMMANDS.admin(ctx, { argText: "chat" }), /Укажи id/);
  });
  test("admin chat with a non-numeric id → error", async () => {
    const ctx = makeCtxFor(makeMsg({ username: "admin", chatType: "private" }), makeEnv());
    assert.match(await COMMANDS.admin(ctx, { argText: "chat rp /ты" }), /числовой chatId/);
  });
  test("/admin commands → syncs the native menu and reports the count", async () => {
    const ctx = makeCtxFor(makeMsg({ username: "admin", chatType: "private" }), makeEnv());
    const out = await COMMANDS.admin(ctx, { argText: "commands" });
    assert.ok(FETCH.of("/setMyCommands").length > 0);
    assert.match(out, /setMyCommands/);
  });
});

describe("/leave (hidden, admin-only)", () => {
  test("an admin in a group: the bot says goodbye, then leaves that chat; nothing stored", async () => {
    const env = makeEnv();
    await handleTelegramMessage(makeMsg({ username: "admin", chatType: "group", chatId: -300, text: "/leave" }), env);
    const sends = FETCH.sends();
    assert.equal(sends.length, 1);
    assert.equal(sends[0].body.chat_id, -300);
    assert.match(sends[0].body.text, /ушёл/);
    const leaves = FETCH.of("/leaveChat");
    assert.equal(leaves.length, 1);
    assert.equal(leaves[0].body.chat_id, -300);
    assert.ok(FETCH.calls.indexOf(sends[0]) < FETCH.calls.indexOf(leaves[0]), "goodbye first, then leave");
    assert.ok(!(await dbHistory(env, -300)).some(h => /ушёл|leave/.test(h.content)));
  });
  test("a non-admin: silence, the bot stays", async () => {
    const env = makeEnv();
    await handleTelegramMessage(makeMsg({ username: "rando", chatType: "group", chatId: -301, text: "/leave" }), env);
    assert.equal(FETCH.of("/leaveChat").length, 0);
    assert.equal(FETCH.sends().length, 0);
  });
  test("an admin in a private chat: a hint, no leaveChat", async () => {
    const ctx = makeCtxFor(makeMsg({ username: "admin", chatType: "private" }), makeEnv());
    assert.match(await COMMANDS.leave(ctx, { argText: "" }), /личного чата/);
    assert.equal(FETCH.of("/leaveChat").length, 0);
  });
  test("Telegram refuses leaveChat → the admin is told", async () => {
    FETCH.set("leaveChat", () => jsonResp({ ok: false, description: "Bad Request: chat not found" }));
    const ctx = makeCtxFor(makeMsg({ username: "admin", chatType: "group", chatId: -302 }), makeEnv());
    assert.match(await COMMANDS.leave(ctx, { argText: "" }), /Не получилось/);
  });
  test("every alias leaves with its own goodbye (/eject@bot in a group too)", async () => {
    const byes = new Set();
    for (const [i, name] of LEAVE_COMMANDS.entries()) {
      const env = makeEnv(), chatId = -400 - i;
      newFetch();
      await handleTelegramMessage(makeMsg({ username: "admin", chatType: "group", chatId, text: `/${name}@testbot` }), env);
      assert.equal(FETCH.of("/leaveChat").length, 1, name);
      const text = FETCH.sends()[0].body.text;
      assert.ok(!text.includes("leave_bye_"), name + ": goodbye key resolved");
      byes.add(text);
    }
    assert.equal(byes.size, LEAVE_COMMANDS.length, "each alias has its own goodbye");
    assert.deepEqual(LEAVE_COMMANDS, ["leave", "eject", "yeet", "ragequit", "adios", "sayonara", "gtfo"]);
  });
  test("hidden: no menu entry, not in /help", async () => {
    for (const name of LEAVE_COMMANDS) {
      assert.ok(!buildBotCommands("ru").some(c => c.command === name), name);
      assert.ok(!buildHelp("ru").includes("/" + name), name);
    }
  });
});
