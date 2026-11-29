/**
 * Bitwarden-backed env templates.
 *
 * A template keeps variable names and Bitwarden references, never values:
 *
 *   # comment
 *   REDIS_PASSWORD={{BWS:Infrastructure/REDIS_PASSWORD}}
 *
 * `scripts/render-env-from-bws.ts` fills it from Bitwarden into a local env file, or checks an
 * existing env file against Bitwarden. Nothing in this module prints or stores a value: errors and
 * check results name variables only.
 */

export interface TemplateEntry {
  /** Variable name written to the env file. */
  name: string;
  /** Bitwarden project name, as `bws project list` shows it. */
  project: string;
  /** Secret key inside that project. */
  key: string;
  /** 1-based line number in the template. */
  line: number;
}

export type TemplateLine = { kind: 'text'; text: string } | { kind: 'entry'; entry: TemplateEntry };

export interface ParsedTemplate {
  lines: TemplateLine[];
  entries: TemplateEntry[];
}

/** Looks up one secret value; `undefined` when the project or key does not exist. */
export type SecretLookup = (project: string, key: string) => string | undefined;

export type CheckStatus = 'match' | 'differs' | 'missing-in-bitwarden' | 'missing-in-file' | 'extra-in-file';

export interface CheckResult {
  name: string;
  status: CheckStatus;
}

export class BwsTemplateError extends Error {}

const ENTRY = /^([A-Z][A-Z0-9_]*)=\{\{BWS:([^/{}]+)\/([A-Za-z0-9_.-]+)\}\}$/;

export function parseBwsTemplate(source: string): ParsedTemplate {
  const lines: TemplateLine[] = [];
  const entries: TemplateEntry[] = [];
  const seen = new Set<string>();
  source.split(/\r?\n/).forEach((raw, index) => {
    const text = raw.trimEnd();
    const trimmed = text.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      lines.push({ kind: 'text', text });
      return;
    }
    const match = ENTRY.exec(trimmed);
    if (!match) {
      // A literal value here could be a secret or an internal address in a public repo.
      throw new BwsTemplateError(`template line ${index + 1}: expected NAME={{BWS:Project/KEY}}`);
    }
    const [, name, project, key] = match;
    if (seen.has(name)) {
      throw new BwsTemplateError(`template line ${index + 1}: ${name} appears twice`);
    }
    seen.add(name);
    const entry: TemplateEntry = { name, project: project.trim(), key, line: index + 1 };
    entries.push(entry);
    lines.push({ kind: 'entry', entry });
  });
  return { lines, entries };
}

/** The Bitwarden projects a template reads, in first-use order. */
export function templateProjects(template: ParsedTemplate): string[] {
  return [...new Set(template.entries.map((entry) => entry.project))];
}

export function renderBwsTemplate(template: ParsedTemplate, lookup: SecretLookup): string {
  const missing: string[] = [];
  const multiline: string[] = [];
  const out: string[] = [];
  for (const line of template.lines) {
    if (line.kind === 'text') {
      out.push(line.text);
      continue;
    }
    const { name, project, key } = line.entry;
    const value = lookup(project, key);
    if (value === undefined) {
      missing.push(`${name} (${project}/${key})`);
      continue;
    }
    if (/[\r\n]/.test(value)) {
      multiline.push(name);
      continue;
    }
    out.push(`${name}=${value}`);
  }
  if (missing.length > 0) {
    throw new BwsTemplateError(`not in Bitwarden: ${missing.join(', ')}`);
  }
  if (multiline.length > 0) {
    throw new BwsTemplateError(`multi-line values cannot be written to an env file: ${multiline.join(', ')}`);
  }
  // Drop trailing blank lines from the template, then end with one newline.
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return `${out.join('\n')}\n`;
}

/** Minimal env-file reader for comparison: `NAME=value`, optional `export`, optional matching quotes. */
export function parseEnvFile(source: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const raw of source.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const body = trimmed.replace(/^export\s+/, '');
    const eq = body.indexOf('=');
    if (eq <= 0) continue;
    const name = body.slice(0, eq).trim();
    let value = body.slice(eq + 1);
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value[value.length - 1] === value[0]) {
      value = value.slice(1, -1);
    }
    values.set(name, value);
  }
  return values;
}

/** Compares an existing env file with what Bitwarden would render. Results carry names, never values. */
export function checkAgainstEnvFile(template: ParsedTemplate, lookup: SecretLookup, envSource: string): CheckResult[] {
  const current = parseEnvFile(envSource);
  const results: CheckResult[] = template.entries.map(({ name, project, key }) => {
    const expected = lookup(project, key);
    if (expected === undefined) return { name, status: 'missing-in-bitwarden' };
    if (!current.has(name)) return { name, status: 'missing-in-file' };
    return { name, status: current.get(name) === expected ? 'match' : 'differs' };
  });
  const named = new Set(template.entries.map((entry) => entry.name));
  for (const name of current.keys()) {
    if (!named.has(name)) results.push({ name, status: 'extra-in-file' });
  }
  return results;
}
