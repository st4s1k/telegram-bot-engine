import { ENGINE_TABLES, PERSONA_TABLES } from "./_generated";

export const DEFAULT_LANG = "en";

const MESSAGES: Record<string, Record<string, string | string[]>> = {};
for (const [lang, table] of Object.entries(ENGINE_TABLES)) MESSAGES[lang] = { ...table };
for (const [lang, table] of Object.entries(PERSONA_TABLES)) MESSAGES[lang] = { ...(MESSAGES[lang] || {}), ...table };

export const LOCALES: string[] = Object.keys(MESSAGES);

export function tRaw(lang: string, key: string): string | undefined {
  const raw = MESSAGES[lang]?.[key] ?? MESSAGES[DEFAULT_LANG]?.[key];
  if (raw === undefined) return undefined;
  return Array.isArray(raw) ? raw.join("\n") : raw;
}

export function t(lang: string, key: string, ...args: (string | number | boolean)[]): string {
  const table = MESSAGES[lang] || MESSAGES[DEFAULT_LANG];
  const raw = table[key] ?? MESSAGES[DEFAULT_LANG][key] ?? key;
  let s = Array.isArray(raw) ? raw.join("\n") : raw;
  for (let i = 0; i < args.length; i++) s = s.split(`{${i}}`).join(String(args[i]));
  return s;
}

export function tList(lang: string, key: string): string[] {
  const raw = MESSAGES[lang]?.[key];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string" && raw) return [raw];
  return [];
}
