import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RoleProfile } from '../tools/types.js';
import { sha256Hex } from '../security/canonical-json.js';

export interface BundledSkillMeta {
  name: string;
  description: string;
  version?: string;
  uri: string;
  sha256: string;
  profiles: RoleProfile[];
}

export interface BundledSkillDocument extends BundledSkillMeta {
  markdown: string;
}

const SKILL_NAME_RE = /^[a-z0-9-]+$/;

const SKILL_PROFILES: Record<string, RoleProfile[]> = {
  'moodle-student-tutor': ['student', 'all'],
  'moodle-grading-assistant': ['teacher', 'admin', 'all'],
  'moodle-course-designer': ['teacher', 'admin', 'all'],
  'moodle-admin-ops': ['admin', 'all'],
};

function resolveSkillsDir(): string | null {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(__dirname, '../skills'),
    path.resolve(process.cwd(), 'dist/skills'),
    path.resolve(process.cwd(), '.moodle/skills'),
    path.resolve(__dirname, '../../.moodle/skills'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      return dir;
    }
  }
  return null;
}

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { meta: {}, body: raw };
  }
  const meta: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^([a-zA-Z0-9_-]+):\s*(.+)$/);
    if (kv) {
      meta[kv[1].trim()] = kv[2].trim();
    }
  }
  return { meta, body: match[2].trim() };
}

function isSkillAllowedForProfile(skillName: string, profile: RoleProfile): boolean {
  if (profile === 'all') return true;
  const allowed = SKILL_PROFILES[skillName] || ['all'];
  return allowed.includes(profile);
}

export function listBundledSkills(profile: RoleProfile = 'all'): BundledSkillMeta[] {
  const skillsDir = resolveSkillsDir();
  if (!skillsDir) return [];

  const entries = fs.readdirSync(skillsDir, { withFileTypes: true });
  const results: BundledSkillMeta[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || !SKILL_NAME_RE.test(entry.name)) continue;
    if (!isSkillAllowedForProfile(entry.name, profile)) continue;

    const skillPath = path.join(skillsDir, entry.name, 'SKILL.md');
    if (!fs.existsSync(skillPath)) continue;

    const raw = fs.readFileSync(skillPath, 'utf-8');
    const { meta } = parseFrontmatter(raw);
    const name = meta.name || entry.name;
    results.push({
      name,
      description: meta.description || `Moodle MCP playbook for ${name}.`,
      version: meta.version,
      uri: `skill://${name}/SKILL.md`,
      sha256: sha256Hex(raw),
      profiles: SKILL_PROFILES[name] || ['all'],
    });
  }

  return results.sort((a, b) => a.name.localeCompare(b.name));
}

export function readBundledSkill(
  name: string,
  profile: RoleProfile = 'all'
): BundledSkillDocument | null {
  if (!SKILL_NAME_RE.test(name)) {
    return null;
  }
  if (!isSkillAllowedForProfile(name, profile)) {
    return null;
  }

  const skillsDir = resolveSkillsDir();
  if (!skillsDir) return null;

  const skillPath = path.join(skillsDir, name, 'SKILL.md');
  if (!fs.existsSync(skillPath)) {
    return null;
  }

  const raw = fs.readFileSync(skillPath, 'utf-8');
  const { meta, body } = parseFrontmatter(raw);
  const resolvedName = meta.name || name;

  return {
    name: resolvedName,
    description: meta.description || `Moodle MCP playbook for ${resolvedName}.`,
    version: meta.version,
    uri: `skill://${resolvedName}/SKILL.md`,
    sha256: sha256Hex(raw),
    profiles: SKILL_PROFILES[resolvedName] || ['all'],
    markdown: body,
  };
}
