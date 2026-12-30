import type { Tool } from '@modelcontextprotocol/sdk/types.js';

export const SDD_TOOL_NAMES = [
  'sdd-init', 'sdd-requirements', 'sdd-design', 'sdd-tasks', 'sdd-implement', 'sdd-status',
  'sdd-approve', 'sdd-review-test-cases', 'sdd-context-load', 'sdd-steering', 'sdd-spec-impl',
  'sdd-review-round', 'sdd-gate', 'sdd-jev-check',
] as const;

export type SDDToolName = (typeof SDD_TOOL_NAMES)[number];
type JsonSchema = Tool['inputSchema'];

const FEATURE_NAME_DESCRIPTION = 'Feature name under .spec/specs';
const featureName = {
  type: 'string' as const,
  pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$',
  description: FEATURE_NAME_DESCRIPTION,
};
const revision = { type: 'integer' as const, minimum: 0 };
const artifactHash = {
  oneOf: [
    { type: 'null' as const },
    { type: 'string' as const, pattern: '^[a-f0-9]{64}$' },
  ],
};
const content = { type: 'string' as const, minLength: 1, maxLength: 1_048_576 };
const phase = { type: 'string' as const, enum: ['requirements', 'design', 'tasks'] };
const featureSchema = (properties: Record<string, unknown> = {}, required: string[] = []): JsonSchema => ({
  type: 'object', properties: { featureName, ...properties }, required: ['featureName', ...required], additionalProperties: false,
});
const submissionSchema = (extra: Record<string, unknown> = {}, extraRequired: string[] = []): JsonSchema =>
  featureSchema({ content, expectedRevision: revision, expectedArtifactSha256: artifactHash, ...extra },
    ['content', 'expectedRevision', 'expectedArtifactSha256', ...extraRequired]);
const evidence = {
  type: 'object',
  properties: {
    command: { type: 'string', minLength: 1, maxLength: 500 },
    exitCode: { type: 'integer' },
    summary: { type: 'string', minLength: 1, maxLength: 2000 },
  },
  required: ['command', 'exitCode', 'summary'],
  additionalProperties: false,
};
const run = {
  type: 'object',
  properties: {
    argv: {
      type: 'array', minItems: 1, maxItems: 64,
      items: { type: 'string', minLength: 1, maxLength: 4096, pattern: '^[^\\u0000\\r\\n]+$' },
    },
  },
  required: ['argv'],
  additionalProperties: false,
};
const affectedArtifacts = {
  type: 'array', maxItems: 100, uniqueItems: true,
  items: { type: 'string', minLength: 1, maxLength: 500, pattern: '^(?![/\\\\])(?![A-Za-z]:)(?!.*(?:^|[/\\\\])\\.\\.(?:[/\\\\]|$))(?!.*\\u0000).+$' },
};

const projectRelativePath = {
  type: 'string' as const, minLength: 1, maxLength: 500,
  pattern: affectedArtifacts.items.pattern,
};
const shortText = (maxLength: number) => ({ type: 'string' as const, minLength: 1, maxLength });
/** A list whose entries `ReviewRoundService` checks against its own strict schema; the one-line form keeps tools/list small. */
const entriesOf = (form: string, maxItems: number) => ({ type: 'array' as const, description: form, maxItems, items: { type: 'object' as const } });
const jevCase = {
  type: 'object' as const,
  properties: {
    taskId: { type: 'string' as const, maxLength: 50, pattern: '^\\d+(?:\\.\\d+)*$' },
    kind: { type: 'string' as const, enum: ['behavior', 'boundary', 'error', 'transition', 'security'] },
    given: { type: 'string' as const, minLength: 1, maxLength: 500 },
    when: { type: 'string' as const, minLength: 1, maxLength: 500 },
    then: { type: 'string' as const, minLength: 1, maxLength: 500 },
    covers: { type: 'string' as const, minLength: 1, maxLength: 200 },
  },
  required: ['taskId', 'kind', 'given', 'when', 'then', 'covers'],
  additionalProperties: false,
};
const jevFinding = {
  type: 'object' as const,
  properties: {
    id: { type: 'string' as const, pattern: '^[A-Za-z0-9._-]{1,40}$' },
    path: projectRelativePath,
    line: { type: 'integer' as const, minimum: 1 },
    title: { type: 'string' as const, minLength: 1, maxLength: 300 },
    severity: { type: 'string' as const, enum: ['critical', 'high', 'medium', 'low', 'important', 'minor'] },
    description: { type: 'string' as const, maxLength: 2000 },
    preconditions: { type: 'string' as const, maxLength: 1000 },
    remediation: { type: 'string' as const, maxLength: 1000 },
  },
  required: ['id', 'path', 'line', 'title', 'severity'],
  additionalProperties: false,
};
const jevUnit = {
  type: 'object' as const,
  properties: {
    id: { type: 'string' as const, pattern: '^[A-Za-z0-9._-]{1,40}$' },
    path: projectRelativePath,
    line: { type: 'integer' as const, minimum: 1 },
    summary: { type: 'string' as const, minLength: 1, maxLength: 500 },
  },
  required: ['id', 'path', 'line', 'summary'],
  additionalProperties: false,
};
const requiredWhenCheck = (checks: string[], required: string[]) => ({
  if: { properties: { check: { enum: checks } }, required: ['check'] },
  then: { required },
});

/**
 * Single source for every tool. `inputSchema` holds the strict rules that the server enforces;
 * the advertised schema below is derived from it, so the two cannot drift. Because conditional
 * rules are not advertised, `description` states them.
 */
const STRICT_TOOL_DEFINITIONS: ReadonlyArray<Tool & { name: SDDToolName }> = [
  {
    name: 'sdd-init', description: 'Initialize a governed SDD feature. clarificationAnswers maps each question id to its answer text.',
    inputSchema: {
      type: 'object',
      properties: {
        featureName, description: { type: 'string', minLength: 1, maxLength: 20_000 },
        language: { type: 'string', enum: ['en', 'ja', 'zh-TW'] },
        clarificationAnswers: { type: 'object', additionalProperties: { type: 'string' } },
      },
      required: ['featureName', 'description'], additionalProperties: false,
    },
  },
  { name: 'sdd-requirements', description: 'Submit requirements artifact', inputSchema: submissionSchema() },
  { name: 'sdd-design', description: 'Submit design artifact', inputSchema: submissionSchema() },
  {
    name: 'sdd-tasks', description: 'Submit implementation tasks artifact',
    inputSchema: submissionSchema({ reviewTestCases: { type: 'boolean' } }, ['reviewTestCases']),
  },
  { name: 'sdd-implement', description: 'Begin implementation of approved tasks', inputSchema: featureSchema() },
  { name: 'sdd-status', description: 'Get one feature status or list all features', inputSchema: { type: 'object', properties: { featureName }, additionalProperties: false } },
  { name: 'sdd-approve', description: 'Approve an exact validated phase revision', inputSchema: featureSchema({ phase, expectedRevision: revision, expectedArtifactSha256: { type: 'string', pattern: '^[a-f0-9]{64}$' }, approvedBy: { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,39}$', description: 'Delegated approval only: reviewer name allowed by approval.reviewers' }, reviewSidecar: { type: 'string', pattern: '^review/[a-z0-9._-]{1,120}\\.json$', description: 'Delegated approval only: review/<reviewer>-<phase>-r<revision>.json' } }, ['phase', 'expectedRevision', 'expectedArtifactSha256']) },
  { name: 'sdd-review-test-cases', description: 'Record review for an exact tasks revision', inputSchema: featureSchema({ expectedTasksRevision: revision, expectedArtifactSha256: { type: 'string', pattern: '^[a-f0-9]{64}$' } }, ['expectedTasksRevision', 'expectedArtifactSha256']) },
  {
    name: 'sdd-context-load',
    description: 'Load phase-aware governed context. includeUnapproved requires mode full.',
    inputSchema: {
      ...featureSchema({
        mode: { type: 'string', enum: ['compact', 'standard', 'full'] },
        phase: { type: 'string', enum: ['requirements', 'design', 'tasks', 'implementation'] },
        maxEstimatedTokens: { type: 'integer', minimum: 1 },
        ifNoneMatch: { type: 'string' },
        includeUnapproved: { type: 'boolean' },
      }),
      allOf: [{
        if: {
          properties: { includeUnapproved: { const: true } },
          required: ['includeUnapproved'],
        },
        then: {
          properties: { mode: { const: 'full' } },
          required: ['mode'],
        },
      }],
    },
  },
  { name: 'sdd-steering', description: 'Create or update project steering documents', inputSchema: { type: 'object', properties: { updateMode: { type: 'string', enum: ['create', 'update'] } }, additionalProperties: false } },
  {
    name: 'sdd-spec-impl', description: 'Record governed task progress. record-red and record-green need run.argv (verified mode: the server runs it and records the exit code) or evidence (self-reported mode). complete needs affectedArtifacts and may omit run when a verify command is configured. record-e2e needs run or evidence: the regression command, alone or with mapped test files of the task. defer-e2e needs cases and reason, after a clear yes from the human. block needs blocker.',
    inputSchema: {
      type: 'object',
      properties: {
        featureName, taskNumber: { type: 'string', minLength: 1, maxLength: 50, pattern: '^\\d+(?:\\.\\d+)*$' },
        action: { type: 'string', enum: ['start', 'record-red', 'record-green', 'complete', 'block', 'record-e2e', 'defer-e2e'] },
        expectedRevision: revision, evidence, run, affectedArtifacts,
        blocker: { type: 'string', minLength: 1, maxLength: 2000 },
        cases: { type: 'array', maxItems: 50, items: { type: 'string', pattern: '^E2E-\\d+$' } }, reason: shortText(500),
      },
      required: ['featureName', 'taskNumber', 'action', 'expectedRevision'], additionalProperties: false,
      allOf: [
        { if: { properties: { action: { enum: ['record-red', 'record-green', 'record-e2e'] } }, required: ['action'] }, then: { anyOf: [{ required: ['evidence'] }, { required: ['run'] }] } },
        { if: { properties: { action: { const: 'complete' } }, required: ['action'] }, then: { required: ['affectedArtifacts'] } },
        { if: { properties: { action: { const: 'block' } }, required: ['action'] }, then: { required: ['blocker'] } },
        { if: { properties: { action: { const: 'defer-e2e' } }, required: ['action'] }, then: { required: ['cases', 'reason'] } },
      ],
    },
  },
  {
    name: 'sdd-review-round', description: 'Run the review rounds of a gated feature. Follow the guide of the last result for the fields of each action. Pass the final message of a reviewer unchanged as verdict.',
    inputSchema: featureSchema({
      type: { type: 'string', enum: ['requirements', 'design', 'tasks', 'code'] },
      action: { type: 'string', enum: ['open', 'record', 'choose', 'stop', 'decide', 'follow-up', 'respond', 'confirm', 'advise-open', 'advise-record', 'start-cycle', 'summary'] },
      expectedGateRevision: revision,
      authors: entriesOf('{model,source: session|orchestrator|configured|human}', 20),
      reviewers: entriesOf('{name,provider,model}', 20),
      fallback: { type: 'object', description: '{name,provider,model}' },
      timeLimitMinutes: { type: 'integer', minimum: 10, maximum: 180 },
      responses: entriesOf('{finding,response: fixed|disputed|applied|declined|listed,reason,cites}', 5_000),
      verdicts: entriesOf('{reviewer,verdict or unavailable+reason: provider-refused|run-failed|time-limit|no-verdict}', 20),
      choice: { type: 'string', enum: ['continue', 'decide'] },
      entries: entriesOf('{reviewer,action: keep|replace|drop,replacement}', 20),
      decisions: entriesOf('{finding,decision: overruled|must-change, for code must-fix|accept-risk|false-positive, for follow-up accepted,reason}', 1_000),
      directed: { type: 'array', maxItems: 5_000, items: { type: 'string', maxLength: 20_000 } },
      humanReview: { type: 'boolean' },
      confirm: { ...shortText(100), description: 'changeIdentity that the human confirms' },
      instruction: shortText(1_000),
    }, ['type', 'action']),
  },
  {
    name: 'sdd-gate', description: 'Check, set, or run the regression command, record fix evidence for review findings, or finish a feature. set-command and resume need a clear yes from the human. Only check-command needs no expectedGateRevision.',
    inputSchema: featureSchema({
      action: { type: 'string', enum: ['check-command', 'set-command', 'regression', 'fix-red', 'fix-green', 'fix-check', 'finish'] },
      expectedGateRevision: revision,
      command: run.properties.argv,
      findings: { type: 'array', minItems: 1, maxItems: 1_000, uniqueItems: true, items: shortText(40) },
      reason: shortText(500),
      evidence,
      resume: { type: 'boolean' },
    }, ['action']),
  },
  {
    name: 'sdd-jev-check', description: 'Run an opt-in advisory JEV check. requirements, design, testcases, and red need featureName; red also needs taskNumber and testName; security needs findings; principles needs units.',
    inputSchema: {
      type: 'object',
      properties: {
        check: { type: 'string', enum: ['requirements', 'design', 'testcases', 'red', 'security', 'principles', 'commit'] },
        featureName,
        cases: { type: 'array', maxItems: 300, items: jevCase },
        taskNumber: { type: 'string', minLength: 1, maxLength: 50, pattern: '^\\d+(?:\\.\\d+)*$' },
        testName: { type: 'string', minLength: 1, maxLength: 300 },
        evidence,
        findings: { type: 'array', maxItems: 50, items: jevFinding },
        units: { type: 'array', maxItems: 30, items: jevUnit },
        baseRef: { type: 'string', minLength: 1, maxLength: 256 },
      },
      required: ['check'], additionalProperties: false,
      allOf: [
        requiredWhenCheck(['requirements', 'design', 'testcases', 'red'], ['featureName']),
        requiredWhenCheck(['red'], ['taskNumber', 'testName']),
        requiredWhenCheck(['security'], ['findings']),
        requiredWhenCheck(['principles'], ['units']),
      ],
    },
  },
];

/** Keywords the server enforces but does not advertise, to keep tools/list small. */
const VALIDATION_ONLY_KEYWORDS: ReadonlySet<string> = new Set([
  'pattern', 'minLength', 'maxLength', 'minItems', 'maxItems', 'uniqueItems', 'minimum',
  'additionalProperties', 'allOf', 'if', 'then',
]);

type SchemaNode = Record<string, unknown>;

/** Schema-aware walk: keys under `properties` are field names, never keywords. */
function advertise(node: SchemaNode): SchemaNode {
  const slim: SchemaNode = {};
  for (const [keyword, value] of Object.entries(node)) {
    if (VALIDATION_ONLY_KEYWORDS.has(keyword) || value === FEATURE_NAME_DESCRIPTION) continue;
    if (keyword === 'properties') {
      slim[keyword] = Object.fromEntries(
        Object.entries(value as Record<string, SchemaNode>).map(([field, schema]) => [field, advertise(schema)]),
      );
    } else if (keyword === 'items') {
      slim[keyword] = advertise(value as SchemaNode);
    } else if (keyword === 'oneOf') {
      slim[keyword] = (value as SchemaNode[]).map(advertise);
    } else {
      slim[keyword] = value;
    }
  }
  return slim;
}

/** Slim definitions published by tools/list. */
export const SDD_TOOL_DEFINITIONS: ReadonlyArray<Tool & { name: SDDToolName }> = STRICT_TOOL_DEFINITIONS.map(
  (tool) => ({ ...tool, inputSchema: advertise(tool.inputSchema) as JsonSchema }),
);

/** Strict schemas that the server applies to every call before a handler runs. */
export const SDD_TOOL_VALIDATION_SCHEMAS = Object.fromEntries(
  STRICT_TOOL_DEFINITIONS.map(({ name, inputSchema }) => [name, inputSchema]),
) as Readonly<Record<SDDToolName, JsonSchema>>;
