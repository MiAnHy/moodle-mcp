import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface CatalogFunctionEntry {
  name: string;
  description: string;
  component: string;
  parameters: Record<string, any>;
  returns: Record<string, any>;
  risk_tier?: string;
  requires_second_signature?: boolean;
  type?: 'read' | 'write';
  capabilities?: string;
  loginrequired?: boolean;
  mobile_service?: boolean;
}

export class FunctionCatalogService {
  private static instance: FunctionCatalogService | null = null;
  private functions: Map<string, CatalogFunctionEntry> = new Map();

  // Never overridable internal dangerous/system functions
  private blockedFunctions = new Set([
    'tool_installaddon_install_addon',
    'core_admin_run_cli',
    'core_maintenance_enable',
    'core_upgrade_database',
  ]);

  // High-impact destructive or privilege-escalation functions blocked unless MOODLE_ALLOW_DESTRUCTIVE=true
  private destructiveFunctions = new Set([
    'core_user_delete_users',
    'core_user_update_users',
    'core_course_delete_courses',
    'core_course_delete_categories',
    'core_course_delete_modules',
    'enrol_manual_unenrol_users',
    'enrol_manual_enrol_users',
    'core_enrol_unenrol_user_enrolment',
    'core_role_assign_roles',
    'core_role_unassign_roles',
    'core_group_delete_groups',
    'core_calendar_delete_calendar_events',
    'mod_forum_delete_post',
    'core_grades_update_grades',
    'core_auth_request_password_reset',
    'core_cohort_delete_cohorts',
  ]);

  private destructivePattern =
    /(?:_delete_|_remove_|_purge_|_reset_|_unenrol_|_assign_roles|_unassign_roles|^core_backup_|password_reset|update_users)/i;

  // Mutation keywords for fallback detection
  private mutationKeywords = [
    'create',
    'update',
    'delete',
    'save',
    'add',
    'enrol',
    'unenrol',
    'set',
    'remove',
    'assign',
    'submit',
    'drop',
    'insert',
    'send',
    'start',
    'process',
    'mark',
    'copy',
    'move',
    'revoke',
    'grade',
    'approve',
    'complete',
    'reopen',
    'reorder',
    'enable',
    'disable',
  ];

  constructor() {
    this.loadCatalog();
  }

  public static getInstance(): FunctionCatalogService {
    if (!FunctionCatalogService.instance) {
      FunctionCatalogService.instance = new FunctionCatalogService();
    }
    return FunctionCatalogService.instance;
  }

  private normalizeName(functionName: string): string {
    return typeof functionName === 'string' ? functionName.trim().toLowerCase() : '';
  }

  private loadCatalog(): void {
    try {
      const currentFilePath = fileURLToPath(import.meta.url);
      const catalogPath = path.resolve(
        path.dirname(currentFilePath),
        '../../data/moodle-catalog.json'
      );
      if (fs.existsSync(catalogPath)) {
        const raw = fs.readFileSync(catalogPath, 'utf8');
        const list: CatalogFunctionEntry[] = JSON.parse(raw);
        for (const item of list) {
          if (item && item.name) {
            this.functions.set(this.normalizeName(item.name), item);
          }
        }
      }
    } catch {
      // Fallback empty catalog
    }
  }

  public search(query: string, limit = 10): CatalogFunctionEntry[] {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) {
      return Array.from(this.functions.values())
        .filter((e) => !this.blockedFunctions.has(this.normalizeName(e.name)))
        .slice(0, limit);
    }

    const tokens = trimmed.split(/\s+/);
    const scored: Array<{ entry: CatalogFunctionEntry; score: number }> = [];

    for (const entry of this.functions.values()) {
      if (this.blockedFunctions.has(this.normalizeName(entry.name))) {
        continue;
      }

      let score = 0;
      const nameLower = entry.name.toLowerCase();
      const descLower = (entry.description || '').toLowerCase();
      const compLower = (entry.component || '').toLowerCase();

      for (const token of tokens) {
        if (nameLower === token) score += 50;
        else if (nameLower.includes(token)) score += 20;
        if (compLower.includes(token)) score += 10;
        if (descLower.includes(token)) score += 5;
      }

      if (score > 0) {
        scored.push({ entry, score });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((s) => s.entry);
  }

  public describe(functionName: string): CatalogFunctionEntry | undefined {
    const norm = this.normalizeName(functionName);
    if (!norm || this.blockedFunctions.has(norm)) {
      return undefined;
    }
    return this.functions.get(norm);
  }

  public isUnknown(functionName: string): boolean {
    const norm = this.normalizeName(functionName);
    if (!norm) return false;
    if (this.blockedFunctions.has(norm)) return false;
    if (norm.startsWith('core_webservice_') && norm !== 'core_webservice_get_site_info') return false;
    if (this.destructiveFunctions.has(norm) || this.destructivePattern.test(norm)) return false;
    return !this.functions.has(norm);
  }

  public isAllowed(functionName: string): boolean {
    const norm = this.normalizeName(functionName);
    if (!norm) {
      return false;
    }

    if (this.blockedFunctions.has(norm)) {
      return false;
    }

    if (norm.startsWith('core_webservice_') && norm !== 'core_webservice_get_site_info') {
      return false;
    }

    // Catalog-presence allowlist: block unknown/non-catalog functions unless explicitly opted in
    if (!this.functions.has(norm)) {
      const extraAllowed = new Set(
        (process.env.MOODLE_EXTRA_ALLOWED_FUNCTIONS || '')
          .split(',')
          .map((s) => this.normalizeName(s))
          .filter(Boolean)
      );
      if (!extraAllowed.has(norm)) {
        return false;
      }
    }

    if (process.env.MOODLE_ALLOW_DESTRUCTIVE === 'true') {
      return true;
    }

    if (this.destructiveFunctions.has(norm)) {
      return false;
    }

    if (this.destructivePattern.test(norm)) {
      return false;
    }

    return true;
  }

  public isMutating(functionName: string): boolean {
    const norm = this.normalizeName(functionName);
    if (!norm) {
      return true;
    }

    const entry = this.functions.get(norm);
    if (!entry) {
      // Fail closed for unknown / custom Moodle functions not present in the catalog
      return true;
    }

    if (entry.type === 'write' || entry.requires_second_signature) {
      return true;
    }

    if (entry.risk_tier && !entry.risk_tier.includes('Safe Read')) {
      return true;
    }

    if (entry.type === 'read') {
      return false;
    }

    return this.mutationKeywords.some((keyword) => norm.includes(keyword));
  }

  public getRiskTier(functionName: string): string {
    const norm = this.normalizeName(functionName);
    const entry = norm ? this.functions.get(norm) : undefined;
    if (!entry) {
      return 'Tier 3 (Unknown Function - Fail Closed)';
    }
    if (entry.risk_tier) {
      return entry.risk_tier;
    }
    return this.isMutating(norm) ? 'Tier 2 (Academic Mutation)' : 'Tier 0 (Safe Read)';
  }

  public requiresSecondSignature(functionName: string): boolean {
    const norm = this.normalizeName(functionName);
    const entry = norm ? this.functions.get(norm) : undefined;
    if (!entry) {
      return true;
    }
    if (entry.requires_second_signature !== undefined) {
      return entry.requires_second_signature;
    }
    return this.isMutating(norm);
  }
}
