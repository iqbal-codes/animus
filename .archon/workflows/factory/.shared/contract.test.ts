import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  appendMissingDocRefsNote,
  auditBoundaries,
  buildQaTestCasesMarkdown,
  extractNativeBlockedByNumbers,
  findMissingLocalDocRefs,
  isRenderedUiFile,
  parseSliceContract,
  validateSliceContract,
} from './contract.ts';

const scopedContract = '# Update feature\n\n- [ ] A blank query returns a validation error.';

describe('Slice contract and boundary guards', () => {
  test('unreserved delivery permits any unprotected path without a path list', () => {
    const res = auditBoundaries(['apps/api/src/index.ts'], [], ['.github/']);
    expect(res.ok).toBe(true);
  });

  test('parallel delivery enforces folder reservations and cannot override forbidden paths', () => {
    const res = auditBoundaries(
      ['apps/pos/src/Menu.tsx', 'apps/pos/src/ci.yaml', 'apps/pos/src-old/App.tsx'],
      ['apps/pos/src/'],
      ['apps/pos/src/ci.yaml']
    );
    expect(res.ok).toBe(false);
    expect(res.forbiddenHits).toEqual(['apps/pos/src/ci.yaml']);
    expect(res.outOfBounds).toEqual(['apps/pos/src-old/App.tsx']);
  });

  test('paths and a check do not make a request ready without acceptance criteria', () => {
    const parsed = parseSliceContract('# Vague request\n- **Work Areas:** `apps/checkout/`\n## Acceptance Criteria & Verification\n- **Verification Command:** `go test ./...`');
    expect(validateSliceContract(parsed).errors).toEqual([
      'Missing observable acceptance criteria. Describe the behavior that must be verified.',
    ]);
  });

  test('legacy paths are only hints; only explicit Allowed Folders reserve areas', () => {
    const parsed = parseSliceContract(`${scopedContract}\n- **Owned / Allowed Paths:** \`src/feature/index.ts\`\n- **Allowed Folders:**\n  - \`src/feature/\`\n- **Forbidden Shared Files:** \`src/feature/schema.ts\``);
    expect(parsed.workAreas).toEqual(['src/feature/index.ts']);
    expect(parsed.parallelFolders).toEqual(['src/feature/']);
    expect(parsed.forbiddenPaths).toEqual(['src/feature/schema.ts']);
    expect(parseSliceContract(`${scopedContract}\n- **Owned / Allowed Paths:** \`src/feature/**\``).parallelFolders).toEqual([]);
  });

  test('explicit verification works with any project stack', () => {
    const parsed = parseSliceContract(scopedContract + '\n\n- **Verification Command:** `go test ./...`');
    expect(validateSliceContract(parsed)).toEqual({
      ok: true,
      errors: [],
      verificationCommand: 'go test ./...',
    });
  });

  test('legacy package scripts use repository evidence without guessing a package manager', () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-contract-'));
    try {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { ci: 'run-checks' } }));
      const parsed = parseSliceContract(scopedContract);
      expect(validateSliceContract(parsed, { cwd: dir }).ok).toBe(false);

      writeFileSync(join(dir, 'yarn.lock'), '');
      expect(validateSliceContract(parsed, { cwd: dir }).verificationCommand).toBe('yarn run ci');

      writeFileSync(join(dir, 'bun.lock'), '');
      expect(validateSliceContract(parsed, { cwd: dir }).ok).toBe(false);

      writeFileSync(join(dir, 'package.json'), JSON.stringify({
        packageManager: 'bun@1.3.10',
        scripts: { test: 'bun test' },
      }));
      expect(validateSliceContract(parsed, { cwd: dir }).verificationCommand).toBe('bun run test');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('UI classification follows declared states and changed surface files', () => {
    expect(parseSliceContract(scopedContract + '\n\n- **Required UI States:**\n  - Preview screen').hasUi).toBe(true);
    expect(parseSliceContract(scopedContract + '\n- **Work Areas:** `apps/pos/src/`').hasUi).toBe(false);
  });

  test('isRenderedUiFile detects real UI extensions from git diff', () => {
    expect(isRenderedUiFile('apps/pos/src/features/menu/MenuTile.tsx')).toBe(true);
    expect(isRenderedUiFile('packages/ui/src/styles/theme.css')).toBe(true);
    expect(isRenderedUiFile('frontend/Search.svelte')).toBe(true);
    expect(isRenderedUiFile('apps/api/src/routes/orders.ts')).toBe(false);
  });

  test('parses Blocked by across bold inline, plain inline, section bullets, and native GitHub blockedBy', () => {
    expect(parseSliceContract('# S\n- **Blocked By:** #1, #2').blockedBy).toEqual([1, 2]);
    expect(parseSliceContract('# S\nBlocked by: #3, #4').blockedBy).toEqual([3, 4]);
    expect(parseSliceContract('# S\n## Blocked by\n- #5\n- #6\n## Next\n#7').blockedBy).toEqual([5, 6]);
    expect(
      extractNativeBlockedByNumbers({
        nodes: [
          { number: 10, state: 'OPEN' },
          { number: 11, state: 'CLOSED' },
        ],
      })
    ).toEqual({ open: [10], all: [10, 11] });
  });

  test('parses Test Case Checklist and Out of Scope and builds qa-testcases ledger', () => {
    const md = [
      '# Export Customers as XLSX',
      '- **Risk Tier:** `strict`',
      '- **Verification Command:** `bun test`',
      '- **Required UI States:**',
      '  - Desktop & 320px export menu',
      '## Acceptance Criteria & Verification Gate',
      '- [ ] Excel downloads literal strings',
      '- **Test Case Checklist (Outcome-Based):**',
      '  - `TC-01` `[UI]` Desktop & 320px menu opens without overflow -> menu fits cleanly',
      '  - `TC-02` `[UI]` 10,001 rows -> shows PAYLOAD_TOO_LARGE alert',
      '- **Out of Scope (Do Not Fail QA On):**',
      '  - Existing Import CSV dialog copy',
    ].join('\n');

    const parsed = parseSliceContract(md);
    expect(parsed.testCases).toEqual([
      { id: 'TC-01', description: '`[UI]` Desktop & 320px menu opens without overflow -> menu fits cleanly' },
      { id: 'TC-02', description: '`[UI]` 10,001 rows -> shows PAYLOAD_TOO_LARGE alert' },
    ]);
    expect(parsed.outOfScope).toEqual(['Existing Import CSV dialog copy']);

    const ledger = buildQaTestCasesMarkdown(parsed);
    expect(ledger).toContain('| `TC-01` |');
    expect(ledger).toContain('| `TC-02` |');
    expect(ledger).toContain('Existing Import CSV dialog copy');
    expect(ledger).toContain('`OPEN (Round 1 may add diff-bounded [TC-R1-*] defects; frozen after Round 1)`');
  });

  test('keeps only public UI/API cases from legacy checklists', () => {
    const md = [
      '# Filter modal polish',
      '- **Verification Command:** `bun test`',
      '## Test Case Checklist',
      '- **TC-01:** `[UI]` Open filter modal -> Clear filters button is inside modal',
      '2. **TC-02** — `[Code]` Reset clears active filters -> query params reset',
      '## Out of Scope',
      '- **Pagination:** untouched by this slice',
    ].join('\n');

    const parsed = parseSliceContract(md);
    expect(parsed.testCases).toEqual([
      { id: 'TC-01', description: '`[UI]` Open filter modal -> Clear filters button is inside modal' },
    ]);
    expect(parsed.outOfScope).toEqual(['**Pagination:** untouched by this slice']);

    const ledger = buildQaTestCasesMarkdown(parsed);
    expect(ledger).toContain('| `TC-01` |');
    expect(ledger).not.toContain('| `TC-02` |');
    expect(ledger).not.toContain('[Code]');
    expect(ledger).toContain('`LOCKED_CONTRACT_ONLY (standard tier — contract TCs only; do not add TC-R1-*)`');
    expect(ledger).not.toContain('## Round 1 Exploratory Cases');
  });

  test('detects missing brace-expanded local docs/... references while skipping existing ones', () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-doc-refs-'));
    try {
      const existing = join(dir, 'docs', 'agents');
      Bun.spawnSync(['mkdir', '-p', existing]);
      writeFileSync(join(existing, 'browser.md'), '# ok');

      const md = [
        'See `docs/agents/browser.md` and `docs/specs/ui-boilerplate-expansion/{spec,ui-design-brief}.md`.',
        'Ignore external https://example.com/docs/missing.md.',
      ].join('\n');

      expect(findMissingLocalDocRefs(md, dir)).toEqual([
        'docs/specs/ui-boilerplate-expansion/spec.md',
        'docs/specs/ui-boilerplate-expansion/ui-design-brief.md',
      ]);
      const annotated = appendMissingDocRefsNote(md, dir);
      expect(annotated).toContain('## Missing Local References');
      expect(annotated).toContain('`docs/specs/ui-boilerplate-expansion/spec.md`');
      expect(appendMissingDocRefsNote('See `docs/agents/browser.md`.', dir)).toBe('See `docs/agents/browser.md`.');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('supports explicit N/A and never promotes technical acceptance to black-box cases', () => {
    const codeOnlyMd = [
      '# Refactor internal parser helper',
      '- **Risk Tier:** `standard`',
      '- **Verification Command:** `bun test`',
      '## Acceptance Criteria & Verification Gate',
      '- [ ] Parser handles nested braces without mutation',
      '- **Test Case Checklist (Black-Box QA — User & API Flows):**',
      '  - N/A (code-only slice)',
    ].join('\n');

    const codeOnly = parseSliceContract(codeOnlyMd);
    expect(codeOnly.codeOnlyLedger).toBe(true);
    expect(codeOnly.testCases).toEqual([]);
    const codeOnlyLedger = buildQaTestCasesMarkdown(codeOnly);
    expect(codeOnlyLedger).toContain('`CODE_ONLY');
    expect(codeOnlyLedger).not.toContain('| `TC-01` |');

    const legacyMd = [
      '# Multi-tenant Organizations',
      '- **Verification Command:** `vp run check && vp run test && vp run test:integration`',
      '## Acceptance Criteria & Verification Gate',
      '- **Required UI States:**',
      '  - Empty list after switching organizations',
      '- [ ] Customer router uses the guard in `packages/api/src/procedures.ts`',
      '- [ ] `vp run check && vp run test && vp run test:integration` passes',
    ].join('\n');

    const legacy = parseSliceContract(legacyMd);
    expect(legacy.codeOnlyLedger).toBe(false);
    expect(legacy.testCases).toEqual([
      { id: 'TC-01', description: '[UI] Empty list after switching organizations' },
    ]);
    expect(buildQaTestCasesMarkdown(legacy)).not.toContain('packages/api/src/procedures.ts');
    const noSurface = parseSliceContract('# Internal refactor\n## Acceptance Criteria\n- [ ] Uses the shared parser');
    expect(noSurface.needsQaPlan).toBe(false);
    expect(noSurface.codeOnlyLedger).toBe(true);
    expect(buildQaTestCasesMarkdown(noSurface)).toContain('`CODE_ONLY');
    expect(buildQaTestCasesMarkdown(noSurface)).not.toContain('| `TC-01` |');
  });

  test('parses Runtime Surface declarations and determines whether QA planning is required', () => {
    const uiOnly = parseSliceContract('# Modal polish\n- **Runtime Surface:** `UI`\n- [ ] Modal closes on Escape');
    expect(uiOnly.hasUi).toBe(true);
    expect(uiOnly.hasApi).toBe(false);
    expect(uiOnly.needsQaPlan).toBe(true);
    expect(uiOnly.codeOnlyLedger).toBe(false);

    const apiOnly = parseSliceContract('# Webhook endpoint\n- **Runtime Surface:** `API`\n- [ ] Invalid signature returns 401');
    expect(apiOnly.hasUi).toBe(false);
    expect(apiOnly.hasApi).toBe(true);
    expect(apiOnly.needsQaPlan).toBe(true);
    expect(apiOnly.codeOnlyLedger).toBe(false);

    const fullStack = parseSliceContract('# Billing toggle\n- **Runtime Surface:** `UI, API` (settings page + PATCH route)\n- [ ] Toggle persists');
    expect(fullStack.hasUi).toBe(true);
    expect(fullStack.hasApi).toBe(true);
    expect(fullStack.needsQaPlan).toBe(true);

    const codeOnlyWithNote = parseSliceContract('# Parser cleanup\n- **Runtime Surface:** `None` (no UI or API changes)\n- [ ] Preserves AST output');
    expect(codeOnlyWithNote.hasUi).toBe(false);
    expect(codeOnlyWithNote.hasApi).toBe(false);
    expect(codeOnlyWithNote.needsQaPlan).toBe(false);
    expect(codeOnlyWithNote.codeOnlyLedger).toBe(true);

    const labeledApi = parseSliceContract('# Auth check\n- [ ] Rejects expired token', { labels: ['area:api'] });
    expect(labeledApi.hasApi).toBe(true);
    expect(labeledApi.needsQaPlan).toBe(true);
  });
});
