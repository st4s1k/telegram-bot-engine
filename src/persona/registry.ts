import type { Ctx, CommandMode, ChatConfig, ConfigMeta, Env } from "../types";
import { t, tRaw, LOCALES } from "../i18n";

export interface ConfigContribution {
  schema?: Record<string, ConfigMeta>;
  groups?: Record<string, string[]>;
  presets?: Record<string, { desc: string; config: ChatConfig }>;
  defaults?: (env: Env) => Record<string, boolean | number>;
}

export interface RegisteredCommand {
  type: string;
  defaultCmd: string;
  handler: (ctx: Ctx, mode: CommandMode) => Promise<string | null>;
  llm?: boolean;
  skipHistory?: boolean;
  remoteAdmin?: boolean;

  menuDesc?: string;

  state?: Record<string, PersonaStateField>;
}

export interface QuickReplyRule {
  cfgFlag: string;
  probKey?: string;
  test?: (textLower: string) => boolean;

  responses?: string;

  tokenTable?: Record<string, string>;
}

export interface RandomThrowKind {
  name: string;
  cfgFlag: string;
  probKey: string;
  handler: (ctx: Ctx, memories?: string[]) => Promise<string>;
}

export interface PersonaTexts {

  defaultVoice: string;

  languageLine: string;

  fallbackError: string;

  fallbackNoCredits: string;

  wakeWords: string[];

  usernameAliases: Record<string, string>;

  targetNameFallback: string;

  helpText: string;

  infoTitle: string;
}

export interface PersonaStateField {
  type: "int" | "float" | "bool" | "string";
  default?: unknown;
  min?: number;
  max?: number;
}

export interface PersonaPack {

  wakeWords?: string[];
  usernameAliases?: Record<string, string>;
  commands?: RegisteredCommand[];
  quickReplies?: QuickReplyRule[];
  randomThrows?: RandomThrowKind[];
  config?: ConfigContribution;

  buildPromptLines?: (ctx: Ctx) => string[];

  infoLines?: (ctx: Ctx) => string[];

  adminFlags?: (state: Record<string, unknown>) => string;
}

const NEUTRAL_KEYS: Record<string, string> = {
  fallbackError: "neutral_fallback_error",
  fallbackNoCredits: "neutral_fallback_no_credits",
  targetNameFallback: "neutral_target_name",
  infoTitle: "neutral_info_title",
};

const NEUTRAL: PersonaPack = {};

let active: PersonaPack = NEUTRAL;

export function setPersona(pack: PersonaPack): void { active = pack; }
export function getPersona(): PersonaPack { return active; }

export function getPersonaTexts(lang: string): PersonaTexts {

  const g = (f: string): string => {
    const fromPack = tRaw(lang, "persona_" + f);
    if (fromPack !== undefined) return fromPack;
    return NEUTRAL_KEYS[f] ? t(lang, NEUTRAL_KEYS[f]) : "";
  };
  return {
    defaultVoice: g("defaultVoice"),
    languageLine: g("languageLine"),
    fallbackError: g("fallbackError"),
    fallbackNoCredits: g("fallbackNoCredits"),
    targetNameFallback: g("targetNameFallback"),
    helpText: g("helpText"),
    infoTitle: g("infoTitle"),
    wakeWords: active.wakeWords ?? [],
    usernameAliases: active.usernameAliases ?? {},
  };
}

export function getAllFallbackTexts(): string[] {

  const out: string[] = [];
  for (const lang of LOCALES) {
    for (const key of ["persona_fallbackError", "persona_fallbackNoCredits", "neutral_fallback_error", "neutral_fallback_no_credits"]) {
      const v = tRaw(lang, key);
      if (v) out.push(v);
    }
  }
  return out;
}
export function getPersonaCommands(): RegisteredCommand[] { return active.commands || []; }

let engineCommands: RegisteredCommand[] = [];
export function setEngineCommands(cmds: RegisteredCommand[]): void { engineCommands = cmds; }
export function getEngineCommands(): RegisteredCommand[] { return engineCommands; }

export function getAllCommands(): RegisteredCommand[] { return [...engineCommands, ...(active.commands || [])]; }
export function getPersonaQuickReplies(): QuickReplyRule[] { return active.quickReplies || []; }
export function getPersonaThrows(): RandomThrowKind[] { return active.randomThrows || []; }
export function getPersonaConfig(): ConfigContribution { return active.config || {}; }

export function getPersonaStateDefaults(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const cmd of active.commands || []) {
    if (!cmd.state) continue;
    for (const [key, field] of Object.entries(cmd.state)) {
      if (field.default !== undefined) out[key] = field.default;
    }
  }
  return out;
}
