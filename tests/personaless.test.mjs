import * as H from "./harness.mjs";
const {
  test, describe, beforeEach, assert,
  setPersona, getPersona, getPersonaTexts,
  assemblePrompt, buildHelp, buildInfoStatus, messageMentionsBot, buildCommandRegex,
  COMMANDS, getGlobalConfig, DEFAULT_CHAT_DATA, makeEnv, makeMsg, makeCtxFor,
  seedChat,
  LEAVE_COMMANDS,
} = H;

const NEUTRAL_BUILD = !getPersonaTexts("en").defaultVoice;

const NEUTRAL_PACK = { wakeWords: [], usernameAliases: {} };

describe("personaless (neutral pack)", () => {
  beforeEach(() => { const saved = getPersona(); setPersona(NEUTRAL_PACK); return () => setPersona(saved); });

  test.skipIf(!NEUTRAL_BUILD)("assemblePrompt without a role: no junk 'ТВОЯ РОЛЬ: \"\"' and no 'undefined'", () => {
    const ctx = makeCtxFor(makeMsg(), makeEnv(), { ...DEFAULT_CHAT_DATA(), role: null, personaState: { mood: 3 } });
    const p = assemblePrompt(["Ты отвечаешь на сообщение."], ctx);
    assert.ok(p.includes("Ты отвечаешь на сообщение."));
    assert.ok(!p.includes("ТВОЯ РОЛЬ"));
    assert.ok(!p.includes("undefined"));
    assert.ok(!p.includes("mood"));
  });

  test("assemblePrompt with a chat role: the role works even without a persona", () => {
    const ctx = makeCtxFor(makeMsg(), makeEnv(), { ...DEFAULT_CHAT_DATA(), role: "вежливый секретарь", personaState: { mood: 0 } });
    const p = assemblePrompt(["x"], ctx);
    assert.ok(p.includes('ТВОЯ РОЛЬ: "вежливый секретарь"'));
  });

  test("buildHelp: neutral text, no persona content", () => {
    const h = buildHelp();
    assert.ok(h.includes("/help"));
    assert.ok(!/анек/i.test(h));
  });

  test.skipIf(!NEUTRAL_BUILD)("buildInfoStatus: neutral title, no persona state line", () => {
    const env = makeEnv({ BOT_LANG: "en" });
    const ctx = makeCtxFor(makeMsg({ chatType: "private" }), env, { ...DEFAULT_CHAT_DATA(), personaState: { mood: 4 } });
    const out = buildInfoStatus(ctx);
    assert.ok(out.includes("Status"));
    assert.ok(!out.includes("mood"));
  });

  test("messageMentionsBot: without wakeWords it reacts only to an @-mention", () => {
    const cfg = getGlobalConfig(makeEnv());
    const msg = makeMsg({ chatType: "group" });
    assert.equal(messageMentionsBot("привет всем", msg, cfg), false);
    assert.equal(messageMentionsBot("@testbot привет", msg, cfg), true);
  });

  test("buildCommandRegex: without a persona — only engine commands", () => {
    const types = buildCommandRegex(makeEnv(), "neutral_probe_bot").map((e) => e.type);
    const ENGINE = ["admin", "help", "config", "memory", "model", "summary", "rp", "info", "stop", "resume", "lang", "alias", "start", "retry", ...LEAVE_COMMANDS];
    for (const t of ENGINE) assert.ok(types.includes(t), `engine command ${t} must be present`);

    assert.deepEqual(types.slice().sort(), ENGINE.slice().sort());
  });

  test("admin chat <id>: the dump does not expose persona state labels", async () => {
    const env = makeEnv();
    await seedChat(env, -100, { _name: "Группа", personaState: { mood: 5 } });
    const ctx = makeCtxFor(makeMsg({ username: "admin", chatType: "private" }), env);
    const out = await COMMANDS.admin(ctx, { argText: "chat -100" });
    assert.ok(out.includes("-100"));
    assert.ok(!out.includes("mood"));
  });
});
