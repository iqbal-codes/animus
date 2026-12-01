/**
 * Joins one QA/review iteration's deterministic gate, optional black-box UX check,
 * and consolidated independent reviewer verdict into a structured loop decision,
 * writes $ARTIFACTS_DIR/round-feedback.md, posts a PR review-round comment on GitHub,
 * and transitions issue/PR stage labels between:
 *   factory:review -> factory:changes-requested (sent back to fresh-context fix pass)
 *   factory:review -> factory:approved (all gates & QA LGTM)
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { emit, runCmd, text } from '../../.shared/contract.ts';
import { postPrComment, setFactoryState } from '../../.shared/github.ts';
import { FACTORY_LABELS } from '../../.shared/labels.ts';
import {
  extractBlockingFindings,
  extractMechanicalFailureSummary,
  extractUxBlockingFindings,
} from '../../.shared/pr-format.ts';

const artifactsDir = process.env.ARTIFACTS_DIR || '/tmp/archon-factory-artifacts';
mkdirSync(artifactsDir, { recursive: true });

const prevRoundRaw =
  text(process.env.INPUTS_PREVIOUS_ROUND) || text(process.env.INPUTS_FALLBACK_PREVIOUS_ROUND);
const prevRound = Number.parseInt(prevRoundRaw, 10);
const round = (Number.isNaN(prevRound) ? 0 : prevRound) + 1;

const repo = text(process.env.INPUTS_REPO);
const issueNumber = Number.parseInt(text(process.env.INPUTS_ISSUE_NUMBER) || '0', 10);
const prNumber = Number.parseInt(text(process.env.INPUTS_PR_NUMBER) || '0', 10);
const reviewMode = text(process.env.INPUTS_REVIEW_MODE) || 'standard';
const runUx = text(process.env.INPUTS_RUN_UX) === 'true';
const effectiveHasUi = text(process.env.INPUTS_EFFECTIVE_HAS_UI) === 'true' || runUx;

const fixBlocked = text(process.env.INPUTS_FIX_BLOCKED) === 'true';
const fixSummary = text(process.env.INPUTS_FIX_SUMMARY);

const mechPassed = text(process.env.INPUTS_MECH_PASSED) === 'true';
const mechSummary = text(process.env.INPUTS_MECH_SUMMARY);
const mechDiffStat = text(process.env.INPUTS_MECH_DIFF_STAT);

const uxPassed = text(process.env.INPUTS_UX_PASSED) === 'true';
const uxSummary = text(process.env.INPUTS_UX_SUMMARY);

const codeLgtm = text(process.env.INPUTS_CODE_LGTM) === 'true';
const codeSummary = text(process.env.INPUTS_CODE_SUMMARY);

function readFullOptional(filePath: string): string {
  if (!existsSync(filePath)) return '';
  return readFileSync(filePath, 'utf8').trim();
}

function extractCleanBullets(markdown: string): string[] {
  if (!markdown.trim()) return [];
  const lines = markdown.split(/\r?\n/);
  const bullets: string[] = [];
  let inClean = false;
  for (const line of lines) {
    if (/^#{1,3}\s+.*(verified clean|examined clean)/i.test(line)) {
      inClean = true;
      continue;
    }
    if (/^#{1,3}\s+/.test(line)) {
      inClean = false;
      continue;
    }
    if (inClean && /^\s*[-*]\s+/.test(line)) {
      bullets.push(line.trim());
    }
  }
  return bullets;
}

const headShaRes = runCmd(['git', 'rev-parse', 'HEAD'], { allowFail: true });
const reviewedSha = headShaRes.code === 0 ? headShaRes.stdout.trim() : '';

const mechRaw = readFullOptional(join(artifactsDir, 'mechanical-gate.md'));
const uxCarriedForward =
  !runUx &&
  effectiveHasUi &&
  /UX Gate Decision:\*\*\s*skipped \(prior round UX PASS/i.test(mechRaw);

const reviewsRan = !fixBlocked && mechPassed;
const uxRaw = reviewsRan && runUx ? readFullOptional(join(artifactsDir, 'evidence', 'ux-report.md')) : '';
const codeRaw = reviewsRan ? readFullOptional(join(artifactsDir, 'review', 'code.md')) : '';

const reviewTitle =
  reviewMode === 'strict'
    ? 'Code, Spec, Standards & Seams Review'
    : 'Code, Spec & Standards Review';
const reviewShortLabel =
  reviewMode === 'strict' ? 'Code+Spec+Standards+Seams' : 'Code+Spec+Standards';

const openHandoffItems: string[] = [];
if (mechPassed && runUx && !uxPassed) {
  const uxBlockers = extractUxBlockingFindings(uxRaw);
  if (uxBlockers) openHandoffItems.push('**UX:**', uxBlockers);
}
if (reviewsRan && !codeLgtm) {
  const codeBlockers = extractBlockingFindings(codeRaw, 4000);
  if (codeBlockers) openHandoffItems.push(`**${reviewTitle}:**`, codeBlockers);
}

const cleanBullets = extractCleanBullets(codeRaw);

function parseReportedTestCases(reportMarkdown: string): Array<{
  id: string;
  status: string;
  note: string;
  isExploratory: boolean;
}> {
  if (!reportMarkdown.trim()) return [];
  const results: Array<{ id: string; status: string; note: string; isExploratory: boolean }> = [];
  for (const line of reportMarkdown.split(/\r?\n/)) {
    const m = line.match(
      /^\s*(?:[-*]|\d+\.)\s+(?:\*\*|`)*(TC-(?:R\d+-)?[A-Z0-9-]+):?(?:\*\*|`)*\s*:?\s*(?:\*\*|`)*(PASS|FAIL|PENDING|UNVERIFIED|SKIP(?:PED)?|N\/A)\b(?:\*\*|`)*(?:\s*(?:—|--|-|:)\s*(.+))?$/i
    );
    if (!m) continue;
    const id = m[1].toUpperCase();
    const status = m[2].toUpperCase();
    const note = (m[3] || '').trim().replace(/\|/g, '\\|');
    results.push({ id, status, note, isExploratory: /^TC-R\d+-/i.test(id) });
  }
  return results;
}

const ledgerRow = /^\|\s*`(TC-[A-Z0-9-]+)`\s*\|\s*((?:\\\||[^|])*)\|\s*`?([^|`]+)`?\s*\|\s*(.*?)\s*\|$/i;

function mergeQaTestCasesLedger() {
  const ledgerPath = join(artifactsDir, 'qa-testcases.md');
  if (!existsSync(ledgerPath)) return [];

  // Only the live verifier can close black-box cases. Code review has its own gate.
  const uxUpdates = new Map<string, { status: string; note: string; isExploratory: boolean }>();
  for (const entry of parseReportedTestCases(uxRaw)) {
    const previous = uxUpdates.get(entry.id);
    if (!previous || entry.status === 'FAIL' || (previous.status !== 'FAIL' && entry.status === 'PASS')) {
      uxUpdates.set(entry.id, entry);
    }
  }

  const ledgerContent = readFileSync(ledgerPath, 'utf8');
  // Freeze only after a round where QA actually ran; otherwise a Round 1 mechanical-gate
  // failure would lock the ledger before Round 2 performs the first real QA pass.
  // Standard-tier ledgers start locked to contract TCs only and never accept TC-R1-* additions.
  const wasFrozen = /^- \*\*Freeze State:\*\*\s*`(?:FROZEN|LOCKED_CONTRACT_ONLY)\b/im.test(ledgerContent);
  let lines = ledgerContent.split(/\r?\n/);
  const existingIds = new Set<string>();

  lines = lines.map((line) => {
    if (reviewsRan && /^- \*\*Freeze State:\*\*/i.test(line)) {
      return '- **Freeze State:** `FROZEN (reuse the baseline cases; do not add new cases)`';
    }
    const rowMatch = line.match(ledgerRow);
    if (!rowMatch) return line;
    const id = rowMatch[1].toUpperCase();
    existingIds.add(id);
    const upd = uxUpdates.get(id);
    const description = rowMatch[2]!.trim();
    if (!upd) {
      // A prior PASS cannot stand in for a required result against this build.
      if (reviewsRan && runUx && /^`?\[(?:UI|API)\]/i.test(description)) {
        return `| \`${id}\` | ${description} | \`UNVERIFIED\` | No live result reported this round. |`;
      }
      return line;
    }
    return `| \`${id}\` | ${description} | \`${upd.status}\` | ${upd.note || rowMatch[4] || '—'} |`;
  });

  // Only black-box QA (ux-verify) may append Round 1 exploratory TCs in strict mode;
  // review-code findings are tracked via Open Blocking Items in round-feedback.md.
  if (reviewsRan && !wasFrozen && reviewMode === 'strict') {
    const newExploratory = [...uxUpdates.entries()].filter(
      ([id, info]) => info.isExploratory && !existingIds.has(id)
    );
    if (newExploratory.length > 0) {
      const headerIdx = lines.findIndex((l) => /^##\s+Round 1 Exploratory Cases/i.test(l));
      const newRows = newExploratory.map(
        ([id, info]) =>
          `| \`${id}\` | [Round 1 Exploratory] ${info.note || 'Diff-bounded defect'} | \`${info.status}\` | Round 1 |`
      );
      if (headerIdx !== -1) {
        const placeholderIdx = lines.findIndex(
          (l, idx) => idx > headerIdx && /_\(None yet/i.test(l)
        );
        if (placeholderIdx !== -1) {
          lines.splice(
            placeholderIdx,
            1,
            '| ID | Case / Expected Outcome | Status | Notes |',
            '| :--- | :--- | :--- | :--- |',
            ...newRows
          );
        } else {
          lines.splice(headerIdx + 1, 0, ...newRows);
        }
      } else {
        lines.push(
          '',
          '## Round 1 Exploratory Cases (Frozen After Round 1)',
          '| ID | Case / Expected Outcome | Status | Notes |',
          '| :--- | :--- | :--- | :--- |',
          ...newRows
        );
      }
    }
  }

  writeFileSync(ledgerPath, lines.join('\n'), 'utf8');
  return lines.flatMap((line) => {
    const row = line.match(ledgerRow);
    return row
      ? [
          {
            id: row[1]!.toUpperCase(),
            description: row[2]!.trim(),
            status: row[3]!.trim().toUpperCase(),
            note: row[4]!,
          },
        ]
      : [];
  });
}

const ledgerPath = join(artifactsDir, 'qa-testcases.md');
const isCodeOnlyLedger =
  existsSync(ledgerPath) && /^- \*\*Ledger Mode:\*\*\s*`CODE_ONLY\b/im.test(readFileSync(ledgerPath, 'utf8'));
const cases = mergeQaTestCasesLedger();
const incompleteCases = cases.filter((item) => item.status !== 'PASS');
const passedExploratoryInvariants = cases
  .filter((item) => item.status === 'PASS' && /^TC-R1-/i.test(item.id))
  .map((item) => {
    const desc = item.description.replace(/^\[Round 1 Exploratory\]\s*/i, '').trim();
    const detail =
      item.note && item.note !== '—' && !/^Round \d+$/i.test(item.note)
        ? `${desc} (${item.note})`
        : desc;
    const clipped = detail.length > 140 ? `${detail.slice(0, 137)}...` : detail;
    return `- \`${item.id}\` (invariant): ${clipped}`;
  });
const priorVerifiedClean = [...cleanBullets, ...passedExploratoryInvariants];
const missingLedger = Boolean(text(process.env.INPUTS_CONTRACT_PATH)) && cases.length === 0 && !isCodeOnlyLedger;
const missingLivePreview = !runUx && !uxCarriedForward && cases.some(({ description }) => /^`?\[(?:UI|API)\]/i.test(description));
if (reviewsRan) {
  if (missingLivePreview) {
    openHandoffItems.push('- [P1] Live preview is required to verify the planned UI/API cases. Configure a preview runner; code review cannot substitute.');
  }
  if (missingLedger) {
    openHandoffItems.push('- [P1] Required QA case ledger is missing or empty. Restore it and report the case results.');
  }
  const existingHandoffText = openHandoffItems.join('\n');
  for (const { id, status, note } of incompleteCases) {
    if (new RegExp(`\\b${id}\\b`, 'i').test(existingHandoffText)) continue;
    openHandoffItems.push(`- [P1] ${id}: ${status}. ${note === '—' ? 'Run the required case and report its result.' : note}`);
  }
}
const caseResults = cases.map(({ id, status }) => `${id}: ${status}`);

let done = false;
let ready = false;
let reason = 'ready';
let summary = '';

if (fixBlocked) {
  done = true;
  ready = false;
  reason = 'implement_blocked';
  summary = `Implementer blocked while fixing Round ${Math.max(1, round - 1)} feedback: ${fixSummary}`;
} else if (!mechPassed) {
  done = false;
  ready = false;
  reason = 'mechanical_gate_failed';
  summary = `Round ${round}: mechanical gate failed (${mechSummary}). Fix findings in $ARTIFACTS_DIR/mechanical-gate.md.`;
} else {
  const uxFailed = runUx && !uxPassed;
  const codeFailed = !codeLgtm;

  if (uxFailed || codeFailed) {
    done = false;
    ready = false;
    const summaryParts: string[] = [];
    if (uxFailed) {
      summaryParts.push(
        `UX black-box verification failed (${uxSummary || 'findings open'}). Fix findings in $ARTIFACTS_DIR/evidence/ux-report.md.`
      );
    }
    if (codeFailed) {
      summaryParts.push(
        `QA review findings open in ${reviewShortLabel} (${codeSummary || 'findings open'}). Read $ARTIFACTS_DIR/review/code.md and resolve all blocking items.`
      );
    }
    if (uxFailed && codeFailed) {
      reason = 'ux_and_review_findings';
    } else if (uxFailed) {
      reason = 'ux_verify_failed';
    } else {
      reason = 'review_findings';
    }
    summary = `Round ${round}: ${summaryParts.join(' ')}`;
  } else if (missingLivePreview) {
    done = true;
    ready = false;
    reason = 'missing_live_preview';
    summary = `Round ${round}: required UI/API QA cases were not run against a live preview (no preview runner configured); escalating without extra fix rounds.`;
  } else if (missingLedger || incompleteCases.length > 0) {
    reason = 'qa_cases_incomplete';
    const detail = missingLedger
      ? 'required QA case ledger is missing or empty.'
      : `required QA cases need a passing result (${incompleteCases.map(({ id, status }) => `${id}: ${status}`).join(', ')}).`;
    summary = `Round ${round}: ${detail}`;
  } else {
    done = true;
    ready = true;
    reason = 'ready';
    const uxNote = runUx
      ? ', UX verified'
      : uxCarriedForward
        ? ', UX carried forward'
        : '';
    summary = `Round ${round} passed: mechanical gate green${uxNote}, QA LGTM (${reviewShortLabel}).`;
  }
}

const uxCheckLine = runUx
  ? `- **UX Check:** ${uxPassed ? 'PASS' : 'FAIL'} — ${uxSummary}`
  : uxCarriedForward
    ? '- **UX Check:** skipped (prior round UX PASS — carried forward)'
    : '- **UX Check:** skipped (non-UI or no preview hook)';

const feedbackMd = [
  `# Round ${round} Verdict`,
  '',
  `- **Ready:** ${ready}`,
  `- **Reason:** \`${reason}\``,
  ...(reviewedSha ? [`- **Reviewed SHA:** \`${reviewedSha}\``] : []),
  `- **Mechanical Gate:** ${mechPassed ? 'PASS' : 'FAIL'} — ${mechSummary}`,
  uxCheckLine,
  `- **${reviewTitle}:** ${reviewsRan ? (codeLgtm ? 'LGTM' : 'CHANGES REQUESTED') : 'SKIPPED'} — ${codeSummary}`,
  '',
  ...(cases.length > 0 ? ['## Test Case Results', ...caseResults.map((item) => `- ${item}`), ''] : []),
  '## Next Action',
  summary,
  '',
  '## Round Handoff Checklist',
  ...(reviewedSha ? [`- **Delta Command:** \`git diff ${reviewedSha}..HEAD\``] : []),
  '',
  '### Open Blocking Items to Verify Fixed',
  ...(openHandoffItems.length > 0 ? openHandoffItems : ['- None.']),
  '',
  '### Prior Verified Clean (Re-audit Only If Touched by Delta)',
  ...(priorVerifiedClean.length > 0 ? priorVerifiedClean : ['- None recorded.']),
].join('\n');

writeFileSync(join(artifactsDir, 'round-feedback.md'), feedbackMd, 'utf8');

const prUrl = repo && prNumber > 0 ? `https://github.com/${repo}/pull/${prNumber}` : null;
const evidenceSource = [
  'round-feedback.md',
  'qa-testcases.md',
  'mechanical-gate.md',
  ...((runUx || uxCarriedForward) && reviewsRan && existsSync(join(artifactsDir, 'evidence'))
    ? readdirSync(join(artifactsDir, 'evidence'), { withFileTypes: true })
        .filter((entry) => entry.isFile() && /\.(?:md|json|png|zip|json\.gz)$/i.test(entry.name))
        .map((entry) => `evidence/${entry.name}`)
    : []),
  ...(reviewsRan ? ['review/code.md'] : []),
].filter((path) => existsSync(join(artifactsDir, path)));
const evidence = evidenceSource.map((file) => {
  const path = `qa-evidence/${reviewedSha || 'unresolved'}/round-${round}/${file}`;
  const destination = join(artifactsDir, path);
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(join(artifactsDir, file), destination);
  return path;
});
const record = { round, reviewed_sha: reviewedSha, ready, reason, summary, cases, evidence, pr_url: prUrl };
const historyPath = join(artifactsDir, 'qa-verdicts.json');
const previous = readFullOptional(historyPath);
const history: Array<typeof record> = previous ? JSON.parse(previous) : [];
const records = history.filter((item) => item.round !== round || item.reviewed_sha !== reviewedSha);
writeFileSync(historyPath, JSON.stringify([...records, record], null, 2) + '\n', 'utf8');

if (prUrl) {
  if (process.env.FACTORY_PUBLISH_QA_STATUS === 'true') {
    if (!/^[0-9a-f]{40}$/.test(reviewedSha)) throw new Error('Factory QA could not resolve the reviewed commit.');
    runCmd([
      'gh', 'api', '--method', 'POST', `repos/${repo}/statuses/${reviewedSha}`,
      '-f', 'context=factory/qa',
      '-f', `state=${ready ? 'success' : 'failure'}`,
      '-f', `description=${ready ? 'Factory QA passed' : 'Factory QA requires changes'} (round ${round})`,
      '-f', `target_url=${prUrl}`,
    ]);
  }
  const commentLines: string[] = [];
  if (ready) {
    const uxBadge = runUx ? ' · UX: PASS' : uxCarriedForward ? ' · UX: PASS (carried)' : '';
    commentLines.push(
      round === 1
        ? `### ✅ Round 1 Approved — Gate: PASS${uxBadge} · QA Review (${reviewShortLabel}): LGTM`
        : `### ✅ Round ${round} Resolved & Approved — Gate: PASS${uxBadge} · QA Review (${reviewShortLabel}): LGTM`
    );
    setFactoryState(repo, { issueNumber, prNumber }, FACTORY_LABELS.approved);
  } else {
    commentLines.push(
      `### 🔁 Round ${round}: Changes Requested (\`${reason}\`)`,
      '',
      fixBlocked
        ? `> **Blocked:** ${summary}`
        : reason === 'missing_live_preview'
          ? `> **Escalating (no live preview runner):** ${summary}`
          : `> Running fresh-context targeted fix pass before Round ${round + 1}.`,
      ''
    );

    if (!mechPassed) {
      const mechFailure = extractMechanicalFailureSummary(mechRaw);
      commentLines.push(
        `#### ❌ Mechanical Gate — ${mechSummary}`,
        mechFailure || '_See `$ARTIFACTS_DIR/mechanical-gate.md`._',
        ''
      );
    }

    if (mechPassed && runUx && !uxPassed) {
      const uxFindings = extractUxBlockingFindings(uxRaw);
      commentLines.push(
        `#### ❌ Black-Box UX — ${uxSummary}`,
        uxFindings || '_See `$ARTIFACTS_DIR/evidence/ux-report.md`._',
        ''
      );
    }

    if (reviewsRan && !codeLgtm) {
      const blockers = extractBlockingFindings(codeRaw);
      commentLines.push(
        `#### ❌ ${reviewTitle} — ${codeSummary}`,
        blockers || '_See `$ARTIFACTS_DIR/review/code.md`._',
        ''
      );
    }

    setFactoryState(repo, { issueNumber, prNumber }, FACTORY_LABELS.changesRequested);
  }

  const headerMeta: string[] = ['', `Reviewed commit \`${reviewedSha}\``];
  if (caseResults.length > 0) {
    headerMeta.push('', '**Test Cases:**', ...caseResults.map((item) => `- ${item}`));
  }
  headerMeta.push('');
  commentLines.splice(1, 0, ...headerMeta);
  postPrComment(repo, prNumber, commentLines.join('\n').trim().slice(0, 55000), artifactsDir);
}

emit({
  round,
  done,
  ready,
  effective_has_ui: effectiveHasUi,
  reason,
  diff_stat: mechDiffStat,
  summary,
});
