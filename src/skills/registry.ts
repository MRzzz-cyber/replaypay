import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SkillDef } from "./types.js";

/** Load every skills/*.json file. Skill ids must be unique, URL-safe slugs. */
export function loadSkills(dir: string): Map<string, SkillDef> {
  const skills = new Map<string, SkillDef>();
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
    const def = JSON.parse(readFileSync(join(dir, file), "utf8")) as SkillDef;
    if (!/^[a-z0-9-]+$/.test(def.id)) throw new Error(`${file}: invalid skill id "${def.id}"`);
    if (skills.has(def.id)) throw new Error(`${file}: duplicate skill id "${def.id}"`);
    if (!/^\d+$/.test(def.priceTinybar)) throw new Error(`${file}: priceTinybar must be an integer string`);
    skills.set(def.id, def);
  }
  return skills;
}
