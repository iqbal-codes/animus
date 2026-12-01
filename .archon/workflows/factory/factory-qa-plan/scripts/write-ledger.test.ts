import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const script = join(import.meta.dir, 'write-ledger.ts');
const contract = '# SaaS demo\n- **Required UI States:**\n  - Prices in monthly and annual modes\n## Acceptance Criteria\n- [ ] Prices use `packages/ui/src/lib/format.ts`\n';
const plan = {
  name: 'Plan price',
  surface: 'UI',
  happy: { setup: 'Sign in and open /demo/saas in monthly mode', action: 'Select Annual', expected: 'Annual price and billing interval are shown' },
  negative: [{ setup: 'Open a 320 px viewport in annual mode', action: 'Rapidly switch Monthly → Annual → Monthly', expected: 'Only the monthly price remains and controls fit on screen' }],
};

function writeLedger(
  markdown: string,
  flows: unknown[],
  reason = '',
  opts: { hasUi?: boolean; hasApi?: boolean } = {}
) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-qa-plan-'));
  try {
    const path = join(dir, 'contract.md');
    const ledger = join(dir, 'qa-testcases.md');
    writeFileSync(path, markdown);
    const result = Bun.spawnSync([process.execPath, script], {
      cwd: dir,
      env: {
        ...process.env,
        ARTIFACTS_DIR: dir,
        INPUTS_CONTRACT_PATH: path,
        INPUTS_HAS_UI: String(opts.hasUi ?? false),
        INPUTS_HAS_API: String(opts.hasApi ?? false),
        INPUTS_RISK_TIER: 'standard',
        INPUTS_FLOWS: JSON.stringify(flows),
        INPUTS_CODE_ONLY_REASON: reason,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return { code: result.exitCode, error: result.stderr.toString(), ledger: existsSync(ledger) ? readFileSync(ledger, 'utf8') : '' };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('writes separate executable happy and negative UI cases without promoting technical acceptance', () => {
  const result = writeLedger(contract, [plan]);
  expect(result.code).toBe(0);
  expect(result.ledger).toContain('| `TC-01` | [UI] **Plan price — Happy path**. Setup: Sign in and open /demo/saas');
  expect(result.ledger).toContain('| `TC-02` | [UI] **Plan price — Negative / boundary**.');
  expect(result.ledger).toContain('Expected: Only the monthly price remains');
  expect(result.ledger).not.toContain('format.ts');
});

test('rejects a missing negative, file-based verification, and code-only for a UI contract', () => {
  for (const [flows, reason, error] of [
    [[{ ...plan, negative: [] }], '', 'needs at least one negative'],
    [[{ ...plan, happy: { ...plan.happy, action: 'Inspect packages/ui/src/lib/format.ts' } }], '', 'contains a source file'],
    [[], 'No preview', 'omitted a UI/API surface'],
  ] as const) {
    const result = writeLedger(contract, [...flows], reason);
    expect(result.code).toBe(1);
    expect(result.error).toContain(error);
    expect(result.ledger).toBe('');
  }
});

test('only allows empty ledgers with a code-only reason', () => {
  const markdown = '# Internal parser\n## Acceptance Criteria\n- [ ] Preserve the parser contract';
  expect(writeLedger(markdown, []).code).toBe(1);
  const result = writeLedger(markdown, [], 'Internal parser refactor with no changed UI or HTTP contract');
  expect(result.code).toBe(0);
  expect(result.ledger).toContain('`CODE_ONLY');
  expect(result.ledger).not.toContain('| `TC-01` |');
});

test('enforces API surface from Runtime Surface and permits user-facing upload filenames while blocking source paths', () => {
  const apiContract = '# Import settings\n- **Runtime Surface:** `API`\n## Acceptance Criteria\n- [ ] POST /api/import accepts YAML\n';
  expect(writeLedger(apiContract, [], 'No API', { hasApi: true }).code).toBe(1);

  const apiFlow = {
    name: 'Import settings',
    surface: 'API',
    happy: { setup: 'Authenticated admin token', action: 'POST /api/import uploading config.yaml', expected: 'Returns 200 and persists imported settings' },
    negative: [{ setup: 'Authenticated admin token', action: 'POST /api/import uploading malformed backup.sql', expected: 'Returns 400 and leaves existing settings unchanged' }],
  };
  const ok = writeLedger(apiContract, [apiFlow], '', { hasApi: true });
  expect(ok.code).toBe(0);
  expect(ok.ledger).toContain('| `TC-01` | [API] **Import settings — Happy path**.');

  const badRepoPath = writeLedger(apiContract, [{
    ...apiFlow,
    happy: { ...apiFlow.happy, action: 'Verify db/schema.sql migration' },
  }], '', { hasApi: true });
  expect(badRepoPath.code).toBe(1);
  expect(badRepoPath.error).toContain('contains a source file');

  const badBareCode = writeLedger(apiContract, [{
    ...apiFlow,
    happy: { ...apiFlow.happy, action: 'Check format.ts output' },
  }], '', { hasApi: true });
  expect(badBareCode.code).toBe(1);
  expect(badBareCode.error).toContain('contains a source file');
});
