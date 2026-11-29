// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  BwsTemplateError,
  checkAgainstEnvFile,
  parseBwsTemplate,
  parseEnvFile,
  renderBwsTemplate,
  templateProjects,
  type SecretLookup,
} from './bws-template';

const SECRET_A = 'sEcReT-aaaa-1111';
const SECRET_B = 'sEcReT-bbbb-2222';

function lookupFrom(values: Record<string, string>): SecretLookup {
  return (project, key) => values[`${project}/${key}`];
}

const TEMPLATE = [
  '# header',
  'API_TOKEN={{BWS:Infrastructure/API_TOKEN}}',
  '',
  'OTHER_URL={{BWS:Other Project/OTHER_URL}}',
  '',
].join('\n');

describe('parseBwsTemplate', () => {
  it('reads names and references and keeps comments', () => {
    const parsed = parseBwsTemplate(TEMPLATE);
    expect(parsed.entries).toEqual([
      { name: 'API_TOKEN', project: 'Infrastructure', key: 'API_TOKEN', line: 2 },
      { name: 'OTHER_URL', project: 'Other Project', key: 'OTHER_URL', line: 4 },
    ]);
    expect(templateProjects(parsed)).toEqual(['Infrastructure', 'Other Project']);
  });

  it('refuses a literal value, so no value can be committed in the template', () => {
    expect(() => parseBwsTemplate('REDIS_HOST=10.0.0.5\n')).toThrow(BwsTemplateError);
    expect(() => parseBwsTemplate('REDIS_HOST=10.0.0.5\n')).toThrow('template line 1');
  });

  it('refuses a name used twice', () => {
    expect(() =>
      parseBwsTemplate('A={{BWS:Infrastructure/A}}\nA={{BWS:Infrastructure/B}}\n'),
    ).toThrow('A appears twice');
  });
});

describe('renderBwsTemplate', () => {
  it('fills each reference in template order and keeps comments', () => {
    const out = renderBwsTemplate(
      parseBwsTemplate(TEMPLATE),
      lookupFrom({ 'Infrastructure/API_TOKEN': SECRET_A, 'Other Project/OTHER_URL': 'https://example.test' }),
    );
    expect(out).toBe(`# header\nAPI_TOKEN=${SECRET_A}\n\nOTHER_URL=https://example.test\n`);
  });

  it('names every missing reference and prints no values', () => {
    const run = () =>
      renderBwsTemplate(parseBwsTemplate(TEMPLATE), lookupFrom({ 'Infrastructure/API_TOKEN': SECRET_A }));
    expect(run).toThrow('not in Bitwarden: OTHER_URL (Other Project/OTHER_URL)');
    try {
      run();
    } catch (error) {
      expect(String(error)).not.toContain(SECRET_A);
    }
  });

  it('refuses a multi-line value and names only the variable', () => {
    const run = () =>
      renderBwsTemplate(
        parseBwsTemplate('API_TOKEN={{BWS:Infrastructure/API_TOKEN}}\n'),
        lookupFrom({ 'Infrastructure/API_TOKEN': `${SECRET_A}\n${SECRET_B}` }),
      );
    expect(run).toThrow('multi-line values cannot be written to an env file: API_TOKEN');
    try {
      run();
    } catch (error) {
      expect(String(error)).not.toContain(SECRET_B);
    }
  });
});

describe('checkAgainstEnvFile', () => {
  it('reports each name with its status and no values', () => {
    const template = parseBwsTemplate(
      [
        'SAME={{BWS:Infrastructure/SAME}}',
        'CHANGED={{BWS:Infrastructure/CHANGED}}',
        'NOT_STORED={{BWS:Infrastructure/NOT_STORED}}',
        'NOT_IN_FILE={{BWS:Infrastructure/NOT_IN_FILE}}',
      ].join('\n'),
    );
    const lookup = lookupFrom({
      'Infrastructure/SAME': SECRET_A,
      'Infrastructure/CHANGED': SECRET_B,
      'Infrastructure/NOT_IN_FILE': 'x',
    });
    const envFile = `SAME="${SECRET_A}"\nexport CHANGED=old-value\nNOT_STORED=y\n# note\nLOCAL_ONLY=z\n`;
    const results = checkAgainstEnvFile(template, lookup, envFile);
    expect(results).toEqual([
      { name: 'SAME', status: 'match' },
      { name: 'CHANGED', status: 'differs' },
      { name: 'NOT_STORED', status: 'missing-in-bitwarden' },
      { name: 'NOT_IN_FILE', status: 'missing-in-file' },
      { name: 'LOCAL_ONLY', status: 'extra-in-file' },
    ]);
    expect(JSON.stringify(results)).not.toMatch(/sEcReT|old-value/);
  });

  it('reads quoted and exported lines like an env file', () => {
    expect(parseEnvFile("export A='one'\nB=\"two\"\nC=three=3\n# D=4\n")).toEqual(
      new Map([
        ['A', 'one'],
        ['B', 'two'],
        ['C', 'three=3'],
      ]),
    );
  });
});

describe('the committed .env.local.bws', () => {
  it('names the twelve local variables and holds references only', () => {
    const source = readFileSync(join(__dirname, '..', '..', '..', '.env.local.bws'), 'utf8');
    const parsed = parseBwsTemplate(source);
    expect(parsed.entries.map((entry) => entry.name).sort()).toEqual(
      [
        'COOLIFY_API_TOKEN',
        'COOLIFY_API_URL',
        'CRON_MANAGEMENT_ACTIONS',
        'DASHBOARD_PASSWORD',
        'HERMES_SIDECAR_TIMEOUT_MS',
        'HERMES_SIDECAR_TOKEN',
        'HERMES_SIDECAR_URL',
        'NEXT_PUBLIC_APP_URL',
        'PROMETHEUS_URL',
        'REDIS_HOST',
        'REDIS_PASSWORD',
        'REDIS_PORT',
      ].sort(),
    );
    expect(templateProjects(parsed)).toEqual(['Infrastructure']);
  });
});
