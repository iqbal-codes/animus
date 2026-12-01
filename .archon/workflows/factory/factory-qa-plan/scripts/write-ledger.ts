import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildQaTestCasesMarkdown, emit, parseSliceContract, text } from '../../.shared/contract.ts';

const contract = parseSliceContract(readFileSync(text(process.env.INPUTS_CONTRACT_PATH), 'utf8'));
const codeOnlyReason = text(process.env.INPUTS_CODE_ONLY_REASON);
const input: unknown = JSON.parse(process.env.INPUTS_FLOWS || 'null');
if (!Array.isArray(input)) throw new Error('QA plan must contain a flows array.');
const requiredUi = text(process.env.INPUTS_HAS_UI) === 'true' || contract.hasUi;
const requiredApi = text(process.env.INPUTS_HAS_API) === 'true' || contract.hasApi;
const surfaces = new Set(input.map((flow) => flow?.surface));
if ((requiredUi && !surfaces.has('UI')) || (requiredApi && !surfaces.has('API'))) {
  throw new Error('QA plan omitted a UI/API surface declared by the contract.');
}
if ((input.length === 0) !== Boolean(codeOnlyReason)) {
  throw new Error('An empty QA plan is valid only for a code-only slice with a specific reason.');
}

const repoSourcePath = /(?:^|[\s`"'(])(?:[\w@.-]+\/)+[\w.-]+\.(?:[cm]?[jt]sx?|vue|svelte|css|sql|py|rs|go|java|ya?ml)(?=$|[\s`"'),:])/i;
const bareCodeFile = /(?:^|[\s`"'(])[\w.-]+\.(?:[cm]?tsx?|jsx|vue|svelte|rs|go|java)(?=$|[\s`"'),:])/i;
const testCommand = /(?:^|[\s`"'(])(?:bun|npm|pnpm|yarn|vp|cargo|go)\s+(?:run\s+)?(?:test|lint|build|check|typecheck)\b/i;
function publicText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`QA plan requires nonempty ${label}.`);
  if (repoSourcePath.test(value) || bareCodeFile.test(value) || testCommand.test(value)) {
    throw new Error(`QA plan ${label} contains a source file or build/test command. Use public UI or HTTP behavior.`);
  }
  return value.trim();
}

const testCases: Array<{ id: string; description: string }> = [];
const names = new Set<string>();
for (const flow of input) {
  if (flow?.surface !== 'UI' && flow?.surface !== 'API') throw new Error('QA flow surface must be UI or API.');
  const name = publicText(flow.name, 'flow name');
  if (names.has(name.toLowerCase())) throw new Error(`Duplicate QA flow: ${name}.`);
  names.add(name.toLowerCase());
  if (!Array.isArray(flow.negative) || flow.negative.length === 0) {
    throw new Error(`QA flow ${name} needs at least one negative or boundary scenario.`);
  }
  const actions = new Set<string>();
  for (const [index, scenario] of [flow.happy, ...flow.negative].entries()) {
    const setup = publicText(scenario?.setup, `${name} setup`);
    const action = publicText(scenario?.action, `${name} action`);
    const expected = publicText(scenario?.expected, `${name} expected result`);
    const attempt = `${setup}\n${action}`.toLowerCase();
    if (actions.has(attempt)) throw new Error(`QA flow ${name} repeats the same setup and action.`);
    actions.add(attempt);
    testCases.push({
      id: `TC-${String(testCases.length + 1).padStart(2, '0')}`,
      description: `[${flow.surface}] **${name} — ${index === 0 ? 'Happy path' : 'Negative / boundary'}**. Setup: ${setup} • Action: ${action} • Expected: ${expected}`,
    });
  }
}

const riskTier = text(process.env.INPUTS_RISK_TIER) === 'strict' ? 'strict' : contract.riskTier;
const ledger = buildQaTestCasesMarkdown({ ...contract, riskTier, testCases, codeOnlyLedger: testCases.length === 0 });
const note = codeOnlyReason ? `\n## Why no black-box cases\n${codeOnlyReason.replace(/\s+/g, ' ')}\n` : '';
writeFileSync(join(process.env.ARTIFACTS_DIR ?? '', 'qa-testcases.md'), ledger + note, 'utf8');
emit({ case_count: testCases.length });
