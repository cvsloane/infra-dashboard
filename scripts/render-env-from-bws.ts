/**
 * Render or check a local env file from Bitwarden Secrets Manager.
 *
 *   npx tsx scripts/render-env-from-bws.ts --out .env.local      # writes the file, owner-only (0600)
 *   npx tsx scripts/render-env-from-bws.ts --check .env.local    # names and match status only
 *   npx tsx scripts/render-env-from-bws.ts --template other.bws --check .env.local
 *
 * The template defaults to `.env.local.bws`. The Bitwarden access token comes from
 * BWS_ACCESS_TOKEN or ~/.config/bws/access-token and is passed only to the `bws` process.
 * Values go to the --out file (0600) and nowhere else; --check prints variable names and statuses.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  BwsTemplateError,
  checkAgainstEnvFile,
  parseBwsTemplate,
  renderBwsTemplate,
  templateProjects,
  type SecretLookup,
} from '../src/lib/env/bws-template';

interface Args {
  template: string;
  check?: string;
  out?: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { template: '.env.local.bws' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--template' && argv[i + 1]) args.template = argv[++i];
    else if (arg === '--check' && argv[i + 1]) args.check = argv[++i];
    else if (arg === '--out' && argv[i + 1]) args.out = argv[++i];
    else throw new BwsTemplateError(`unknown argument: ${arg}`);
  }
  return args;
}

function bwsEnv(): NodeJS.ProcessEnv {
  if (process.env.BWS_ACCESS_TOKEN) return process.env;
  const tokenFile = process.env.BWS_TOKEN_FILE || join(homedir(), '.config', 'bws', 'access-token');
  return { ...process.env, BWS_ACCESS_TOKEN: readFileSync(tokenFile, 'utf8').trim() };
}

function bwsJson(args: string[], env: NodeJS.ProcessEnv): unknown {
  const out = execFileSync('bws', [...args, '--output', 'json'], {
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(out);
}

function bitwardenLookup(projects: string[]): SecretLookup {
  const env = bwsEnv();
  const listed = bwsJson(['project', 'list'], env) as Array<{ id: string; name: string }>;
  const ids = new Map(listed.map((project) => [project.name, project.id]));
  const values = new Map<string, Map<string, string>>();
  for (const project of projects) {
    const id = ids.get(project);
    if (!id) continue;
    const secrets = bwsJson(['secret', 'list', id], env) as Array<{ key: string; value: string }>;
    values.set(project, new Map(secrets.map((secret) => [secret.key, secret.value])));
  }
  return (project, key) => values.get(project)?.get(key);
}

function main(): number {
  const args = parseArgs(process.argv.slice(2));
  const template = parseBwsTemplate(readFileSync(args.template, 'utf8'));
  const lookup = bitwardenLookup(templateProjects(template));
  if (args.check) {
    const results = checkAgainstEnvFile(template, lookup, readFileSync(args.check, 'utf8'));
    for (const { name, status } of results) process.stdout.write(`${name}\t${status}\n`);
    return results.every((result) => result.status === 'match') ? 0 : 1;
  }
  if (!args.out) throw new BwsTemplateError('name the file to write with --out, or compare one with --check');
  // Render first, so a missing key leaves the existing file alone; owner-only from the start.
  const rendered = renderBwsTemplate(template, lookup);
  const temporary = `${args.out}.${process.pid}.tmp`;
  writeFileSync(temporary, rendered, { mode: 0o600, flag: 'wx' });
  renameSync(temporary, args.out);
  return 0;
}

function describe(error: unknown): string {
  if (error instanceof BwsTemplateError) return error.message;
  const err = error as NodeJS.ErrnoException;
  if (err?.code === 'ENOENT' && err.syscall?.startsWith('spawn')) return 'bws is not installed or not on PATH';
  if (err?.code === 'ENOENT') return `cannot read ${err.path}`;
  // Anything else came from running `bws` or parsing its output, which holds secret values, so its
  // text is never echoed.
  return 'bws command failed (check the access token and project access)';
}

try {
  process.exitCode = main();
} catch (error) {
  process.stderr.write(`render-env-from-bws: ${describe(error)}\n`);
  process.exitCode = 2;
}
