import { z } from "zod";

export { z };

/** Raised when untrusted boundary data fails runtime schema validation. */
export class SchemaError extends Error {
  override name = "SchemaError";
}

function formatIssuePath(segments: ReadonlyArray<PropertyKey>): string {
  let out = "";
  for (const segment of segments) {
    if (typeof segment === "number") {
      out += `[${segment}]`;
    } else {
      const key = String(segment);
      out += out ? `.${key}` : key;
    }
  }
  return out;
}

/** Formats Zod validation issues with each offending field path. */
export function formatZodIssues(error: z.ZodError): string {
  const issues = error.issues.slice(0, 3).map((issue) => {
    const pathStr = formatIssuePath(issue.path);
    return pathStr ? `${pathStr}: ${issue.message}` : issue.message;
  });
  return issues.length > 0 ? issues.join("; ") : "validation failed";
}

/** Parses `value` against `schema`, throwing `SchemaError` naming `what` and the failing field. */
export function parse<S extends z.ZodType>(schema: S, value: unknown, what: string): z.infer<S> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new SchemaError(`Invalid ${what}: ${formatZodIssues(result.error)}`, {
    cause: result.error,
  });
}

// ---------------------------------------------------------------------------
// Retention, identity, and rrweb recording envelopes
// ---------------------------------------------------------------------------

export const retentionModeSchema = z.enum(["compact", "compact-pending-cleanup", "debug"]);
export type RetentionMode = z.infer<typeof retentionModeSchema>;

export const identitySchema = z.strictObject({
  head: z.string().nullable(),
  dirty: z.boolean(),
  diffHash: z.string().nullable().optional(),
  note: z.string().optional(),
});
export type Identity = z.infer<typeof identitySchema>;

export function parseIdentity(value: unknown): Identity {
  return parse(identitySchema, value, "identity");
}

export const rrwebEventSchema = z.looseObject({
  type: z.number().int(),
  timestamp: z.number(),
  data: z.unknown().optional(),
});
export type RrwebEvent = z.infer<typeof rrwebEventSchema>;

export const markerDataSchema = z.strictObject({
  tag: z.literal("ui-verify"),
  payload: z.unknown(),
});
export type MarkerData = z.infer<typeof markerDataSchema>;

export const markerKindSchema = z.looseObject({
  kind: z.string(),
});

export const actionPayloadSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("navigation"), url: z.unknown().optional() }),
  z.strictObject({ kind: z.literal("click"), target: z.unknown().optional() }),
  z.strictObject({
    kind: z.literal("input"),
    target: z.unknown().optional(),
    value: z.unknown().optional(),
  }),
  z.strictObject({ kind: z.literal("submit"), target: z.unknown().optional() }),
  z.strictObject({ kind: z.literal("error"), message: z.unknown().optional() }),
  z.strictObject({
    kind: z.literal("http-error"),
    url: z.unknown().optional(),
    status: z.unknown().optional(),
  }),
]);
export type ActionPayload = z.infer<typeof actionPayloadSchema>;

export const statePayloadSchema = z.strictObject({
  kind: z.literal("state"),
  text: z.string(),
  bounded: z.unknown().optional(),
  url: z.string().optional(),
});
export type StatePayload = z.infer<typeof statePayloadSchema>;

export const blobPayloadSchema = z.strictObject({
  kind: z.literal("blob"),
  url: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  type: z.string(),
});
export type BlobPayload = z.infer<typeof blobPayloadSchema>;

export const devicePayloadSchema = z.looseObject({
  kind: z.literal("device"),
});
export type DevicePayload = z.infer<typeof devicePayloadSchema>;

export const endPayloadSchema = z.strictObject({
  kind: z.literal("end"),
});
export type EndPayload = z.infer<typeof endPayloadSchema>;

export const uiVerifyEventPayloadSchema = z.discriminatedUnion("kind", [
  ...actionPayloadSchema.options,
  statePayloadSchema,
  blobPayloadSchema,
  devicePayloadSchema,
  endPayloadSchema,
]);
export type UiVerifyEventPayload = z.infer<typeof uiVerifyEventPayloadSchema>;

export const metaViewportSchema = z.looseObject({
  width: z.number(),
  height: z.number(),
});

export const incrementalSourceSchema = z.looseObject({
  source: z.number(),
});

export const replayDocumentSchema = z.strictObject({
  documentId: z.string(),
  pageId: z.string().optional(),
  url: z.string().optional(),
  events: z.array(rrwebEventSchema),
  truncated: z.boolean().optional(),
  storageError: z.string().nullable().optional(),
});
export type ReplayDocument = z.infer<typeof replayDocumentSchema>;

export const recordingSchema = z.strictObject({
  version: z.literal(1),
  provider: z.literal("rrweb"),
  recorderVersion: z.string().optional(),
  testedIdentity: identitySchema.optional(),
  runId: z.string().optional(),
  caseId: z.string().optional(),
  source: z.string().optional(),
  testedCommit: z.string().optional(),
  documents: z.array(replayDocumentSchema),
  truncated: z.boolean().optional(),
  missingPages: z.array(z.string()).optional(),
  captureErrors: z.array(z.string()).optional(),
});
export type Recording = z.infer<typeof recordingSchema>;

export const legacyReplayDocumentSchema = z.strictObject({
  ...replayDocumentSchema.shape,
  url: z.string().default(""),
});

export const legacyRecordingSchema = z.strictObject({
  ...recordingSchema.shape,
  source: z.string().default("manual"),
  documents: z.array(legacyReplayDocumentSchema),
});

// ---------------------------------------------------------------------------
// Bundle metadata and browser batch payload
// ---------------------------------------------------------------------------

export const bundleStatusSchema = z.enum([
  "recording",
  "recorded",
  "partial",
  "unavailable",
  "truncated",
  "error",
]);
export type BundleStatus = z.infer<typeof bundleStatusSchema>;

export const bundleDocumentMetaSchema = z.strictObject({
  n: z.number().int().min(1),
  documentId: z.string(),
  pageId: z.string().optional(),
  url: z.string(),
  startedAt: z.number(),
  events: z.number().int().min(0),
  bytes: z.number().int().min(0),
  sha256: z.string().optional(),
  hasSnapshot: z.boolean().optional(),
  hasEnd: z.boolean().optional(),
  truncated: z.boolean().optional(),
  storageError: z.string().nullable().optional(),
});
export type BundleDocumentMeta = z.infer<typeof bundleDocumentMetaSchema>;

export const bundleMetaSchema = z.strictObject({
  version: z.literal(1),
  case: z.string(),
  testId: z.string().optional(),
  runId: z.string().optional(),
  source: z.enum(["automated", "manual"]),
  testedCommit: z.string().optional(),
  testedIdentity: identitySchema.optional(),
  recorderVersion: z.string().optional(),
  status: bundleStatusSchema,
  atMs: z.number().optional(),
  bypassCSP: z.boolean().optional(),
  documents: z.array(bundleDocumentMetaSchema),
  missingPages: z.array(z.string()).optional(),
  captureErrors: z.array(z.string()).optional(),
  requirement: z.string().optional(),
  expected: z.string().optional(),
  outcome: z.string().optional(),
});
export type BundleMeta = z.infer<typeof bundleMetaSchema>;

export const replayBatchPayloadSchema = z.strictObject({
  documentId: z.string(),
  url: z.string(),
  ndjson: z.string(),
  count: z.number().int().min(0),
  firstTs: z.number().optional(),
  lastTs: z.number().optional(),
  hasSnapshot: z.boolean().optional(),
  hasEnd: z.boolean().optional(),
  final: z.boolean().optional(),
});
export type ReplayBatchPayload = z.infer<typeof replayBatchPayloadSchema>;

export const replayBlobPayloadSchema = z.strictObject({
  dataBase64: z.string(),
  type: z.string(),
});
export type ReplayBlobPayload = z.infer<typeof replayBlobPayloadSchema>;

export const harHeaderSchema = z.looseObject({
  name: z.string(),
  value: z.string(),
});
export type HarHeader = z.infer<typeof harHeaderSchema>;

export const harContentSchema = z.looseObject({
  size: z.number().optional(),
  mimeType: z.string().optional(),
  text: z.string().optional(),
  encoding: z.string().optional(),
  _file: z.string().optional(),
  _sha1: z.string().optional(),
});
export type HarContent = z.infer<typeof harContentSchema>;

export const harEntrySchema = z.looseObject({
  request: z.looseObject({
    method: z.string(),
    url: z.string(),
    headers: z.array(harHeaderSchema).optional(),
    postData: harContentSchema.optional(),
  }),
  response: z.looseObject({
    status: z.number().int(),
    statusText: z.string().optional(),
    headers: z.array(harHeaderSchema).optional(),
    content: harContentSchema.optional(),
    redirectURL: z.string().optional(),
  }),
});
export type HarEntry = z.infer<typeof harEntrySchema>;

export const harArchiveSchema = z.looseObject({
  log: z.looseObject({
    version: z.string(),
    entries: z.array(harEntrySchema),
  }),
});
export type HarArchive = z.infer<typeof harArchiveSchema>;

// ---------------------------------------------------------------------------
// Project configuration (`ui-verify.json`)
// ---------------------------------------------------------------------------

export const projectConfigSchema = z.strictObject({
  serve: z
    .union([
      z.string().refine((s) => s.trim().length > 0, "serve string must not be empty"),
      z.array(z.string().min(1)).min(1),
    ])
    .optional(),
  readyUrl: z
    .string()
    .min(1)
    .refine(
      (s) => s.startsWith("/") || s.startsWith("http://") || s.startsWith("https://"),
      "readyUrl must start with '/', 'http://', or 'https://'",
    )
    .default("/"),
  identityHeader: z
    .string()
    .refine(
      (s) => s.trim().length === 0 || /^[a-z0-9-]+$/i.test(s.trim()),
      "identityHeader must be a valid HTTP header name",
    )
    .optional(),
  testsDir: z
    .string()
    .refine((s) => s.trim().length > 0, "testsDir must be a relative path")
    .default("tests"),
  playwrightConfig: z
    .string()
    .refine((s) => s.trim().length > 0, "playwrightConfig must be a relative path")
    .optional(),
  playwrightProject: z
    .string()
    .refine((s) => s.trim().length > 0, "playwrightProject must be a non-empty string")
    .optional(),
  serverTimeoutMs: z.number().int().min(100).default(60_000),
  caseTimeoutMs: z.number().int().min(100).default(45_000),
  artifactsDir: z
    .string()
    .refine((s) => s.trim().length > 0, "artifactsDir must be a relative path")
    .default(".ui-verify/runs"),
});
export type ProjectConfig = z.infer<typeof projectConfigSchema>;

// ---------------------------------------------------------------------------
// Replay summaries, review.json, render.json, and steps.json
// ---------------------------------------------------------------------------

export const replayFilesSchema = z.strictObject({
  bundle: z.string().optional(),
  player: z.string().optional(),
  events: z.string().optional(),
  timeline: z.string().optional(),
});
export type ReplayFiles = z.infer<typeof replayFilesSchema>;

export const replaySummarySchema = z.strictObject({
  provider: z.literal("rrweb").optional(),
  status: z.string().optional(),
  atMs: z.number().optional(),
  reason: z.string().optional(),
  documents: z.number().optional(),
  events: z.number().optional(),
  bytes: z.number().optional(),
  files: replayFilesSchema.optional(),
  sha256: replayFilesSchema.optional(),
});
export type ReplaySummary = z.infer<typeof replaySummarySchema>;

export const caseCardMappingSchema = z.strictObject({
  kind: z.literal("case-card"),
  caseId: z.string(),
  reviewStart: z.number(),
  reviewEnd: z.number(),
});

export const replayRenderMappingSchema = z.strictObject({
  kind: z.literal("replay-render"),
  caseId: z.string(),
  source: z.string(),
  sourceSha256: z.string().optional(),
  documentIndex: z.number().int().min(0),
  replayStart: z.number(),
  replayEnd: z.number(),
  skippedSeconds: z.number(),
  frames: z.number().int().min(0),
  reviewStart: z.number(),
  reviewEnd: z.number(),
});

export const reviewMappingEntrySchema = z.discriminatedUnion("kind", [
  caseCardMappingSchema,
  replayRenderMappingSchema,
]);
export type ReviewMappingEntry = z.infer<typeof reviewMappingEntrySchema>;

export const reviewCardFrameSchema = z.strictObject({
  frame: z.number().int().min(0),
  kind: z.literal("case-card"),
  caseId: z.string(),
});

export const reviewReplayFrameSchema = z.strictObject({
  frame: z.number().int().min(0),
  kind: z.literal("replay"),
  caseId: z.string(),
  doc: z.number().int().min(0),
  replayMs: z.number().min(0),
  skippedBadge: z.string().optional(),
});

export const reviewFrameSchema = z.discriminatedUnion("kind", [
  reviewCardFrameSchema,
  reviewReplayFrameSchema,
]);
export type ReviewFrame = z.infer<typeof reviewFrameSchema>;

export const reviewMetadataSchema = z.strictObject({
  path: z.string().optional(),
  bytes: z.number().int().min(0).optional(),
  duration: z.number(),
  sha256: z.string(),
  maxBytes: z.number().int().min(0).optional(),
  source: z.string().optional(),
  encoding: z.string().optional(),
  processing: z.string().optional(),
  editing: z.string().optional(),
  renderSeconds: z.number().optional(),
  retention: retentionModeSchema.optional(),
  fps: z.number().int().min(1).max(60).optional(),
  timing: z.enum(["skip-idle", "real"]).optional(),
  mapping: z.array(reviewMappingEntrySchema).optional(),
  frames: z.array(reviewFrameSchema).optional(),
});
export type ReviewMetadata = z.infer<typeof reviewMetadataSchema>;

export const packagedReviewMetadataSchema = reviewMetadataSchema.required({
  path: true,
  bytes: true,
  source: true,
  encoding: true,
  processing: true,
  editing: true,
  retention: true,
  mapping: true,
});
export type PackagedReviewMetadata = z.infer<typeof packagedReviewMetadataSchema>;

export const renderUnsettledSchema = z.strictObject({
  frame: z.number().int().min(0),
  reason: z.string(),
});

export const stepUnsettledSchema = z.strictObject({
  stepId: z.string(),
  phase: z.enum(["before", "after"]),
  reason: z.string(),
});
export type StepUnsettledItem = z.infer<typeof stepUnsettledSchema>;

export const renderReportSchema = z.strictObject({
  version: z.literal(1),
  runId: z.string().optional(),
  fps: z.number().int().min(24).max(60),
  frames: z.number().int().min(0),
  assetMisses: z.array(z.string()),
  unsettled: z.array(renderUnsettledSchema),
});
export type RenderReport = z.infer<typeof renderReportSchema>;

export const stateCheckpointSchema = z.strictObject({
  timestamp: z.number(),
  text: z.string(),
  bounded: z.boolean(),
});

export const stepFrameSchema = z.strictObject({
  timestamp: z.number(),
  checkpoint: stateCheckpointSchema.nullable(),
  available: z.boolean(),
  reason: z.string().optional(),
  image: z
    .strictObject({
      path: z.string(),
      sha256: z.string(),
      bytes: z.number().int().min(0),
    })
    .optional(),
  viewport: z.strictObject({ width: z.number(), height: z.number() }).optional(),
  renderedText: z.string().optional(),
});
export type StepFrame = z.infer<typeof stepFrameSchema>;

export const replayStepSchema = z.strictObject({
  id: z.string(),
  documentIndex: z.number().int().min(0),
  documentId: z.string(),
  pageId: z.string().nullable(),
  url: z.string(),
  eventIndex: z.number().int().min(0),
  timestamp: z.number(),
  action: actionPayloadSchema,
  description: z.string(),
  before: stepFrameSchema,
  after: stepFrameSchema,
  limitations: z.array(z.string()),
});
export type ReplayStep = z.infer<typeof replayStepSchema>;

export const replayStepPlanSchema = z.strictObject({
  version: z.number().int(),
  source: z.string(),
  runId: z.string().optional(),
  caseId: z.string().optional(),
  testedCommit: z.string(),
  screenshotSource: z.string(),
  selection: z.string(),
  limitations: z.array(z.string()),
  totalMarkers: z.number().int().min(0),
  steps: z.array(replayStepSchema),
  context: z.record(z.string(), z.unknown()).optional(),
  recordingSha256: z.string().optional(),
});
export type ReplayStepPlan = z.infer<typeof replayStepPlanSchema>;

export const stepsReportSchema = replayStepPlanSchema.partial().required({
  steps: true,
  limitations: true,
});

// ---------------------------------------------------------------------------
// Verdicts (`verdicts.jsonl`) and run results (`result.json`)
// ---------------------------------------------------------------------------

export const verdictStatusSchema = z.enum([
  "passed",
  "failed",
  "timedOut",
  "skipped",
  "interrupted",
]);
export type VerdictStatus = z.infer<typeof verdictStatusSchema>;

export const verdictTestRecordSchema = z.strictObject({
  kind: z.literal("test"),
  caseId: z.string(),
  testId: z.string(),
  titlePath: z.array(z.string()),
  title: z.string(),
  file: z.string().optional(),
  status: verdictStatusSchema,
  expectedStatus: verdictStatusSchema,
  durationMs: z.number(),
  error: z.string().optional(),
  bundlePath: z.string().optional(),
});
export type VerdictTestRecord = z.infer<typeof verdictTestRecordSchema>;

export const verdictErrorRecordSchema = z.strictObject({
  kind: z.literal("error"),
  message: z.string(),
});
export type VerdictErrorRecord = z.infer<typeof verdictErrorRecordSchema>;

export const verdictRecordSchema = z.discriminatedUnion("kind", [
  verdictTestRecordSchema,
  verdictErrorRecordSchema,
]);
export type VerdictRecord = z.infer<typeof verdictRecordSchema>;

export const resultReplaySummarySchema = z.strictObject({
  ...replaySummarySchema.shape,
  provider: z.literal("rrweb"),
});

export const resultCaseSchema = z.strictObject({
  id: z.string(),
  title: z.string(),
  outcome: z.string(),
  evidenceStatus: z.string(),
  requirement: z.string().optional(),
  expected: z.string().optional(),
  replay: resultReplaySummarySchema.optional(),
});
export type ResultCaseEntry = z.infer<typeof resultCaseSchema>;

const legacyResultCaseSchema = z.strictObject({
  ...resultCaseSchema.shape,
  title: z.string().optional(),
  evidenceStatus: z.string().optional(),
  replay: replaySummarySchema.optional(),
});

export const resultRuntimeSchema = z.strictObject({
  toolkit: z.string(),
  node: z.string(),
  playwright: z.string(),
  rrweb: z.string(),
  browser: z.string(),
});

export const executionStatusSchema = z.enum(["passed", "incomplete-or-failed", "unverified"]);
export type ExecutionStatus = z.infer<typeof executionStatusSchema>;

export const evidenceStatusSchema = z.enum(["complete-per-page", "incomplete"]);
export type EvidenceStatus = z.infer<typeof evidenceStatusSchema>;

export const resultReviewSummarySchema = z.strictObject({
  path: z.string(),
  bytes: z.number().int().min(0).optional(),
  sha256: z.string(),
});

export const resultSchema = z.strictObject({
  version: z.literal(1),
  id: z.string(),
  runDir: z.string(),
  root: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
  identity: identitySchema,
  contractHash: z.string().optional(),
  testFiles: z.record(z.string(), z.string()),
  runtime: resultRuntimeSchema,
  executionStatus: executionStatusSchema,
  evidenceStatus: evidenceStatusSchema,
  planned: z.number().int().min(0),
  counts: z.record(z.string(), z.number().int().min(0)),
  cases: z.array(resultCaseSchema),
  publicationStatus: z.enum(["not-published", "published"]),
  retention: retentionModeSchema.optional(),
  review: resultReviewSummarySchema.optional(),
});
export type ResultJson = z.infer<typeof resultSchema>;

const legacyResultBase = resultSchema.partial().extend({
  cases: z.array(legacyResultCaseSchema),
});

export const packageResultSchema = legacyResultBase.required({
  id: true,
  runDir: true,
  cases: true,
});
export type PackageResult = z.infer<typeof packageResultSchema>;

export const publishResultSchema = resultSchema.partial().required({
  id: true,
  identity: true,
  executionStatus: true,
  evidenceStatus: true,
  planned: true,
  counts: true,
  cases: true,
});
export type PublishResult = z.infer<typeof publishResultSchema>;

export const stageResultSchema = legacyResultBase.required({
  id: true,
  identity: true,
  cases: true,
});

export const candidateResultSchema = legacyResultBase.required({
  finishedAt: true,
  identity: true,
  cases: true,
});
export type CandidateResult = z.infer<typeof candidateResultSchema>;

export const renderResultSchema = legacyResultBase.required({
  cases: true,
});

// ---------------------------------------------------------------------------
// Publish, external tool JSON, and DOM look outputs
// ---------------------------------------------------------------------------

export const publishReviewSchema = reviewMetadataSchema.required({
  bytes: true,
});
export type PublishReview = z.infer<typeof publishReviewSchema>;

export const publicationReceiptSchema = z.strictObject({
  version: z.literal(1),
  status: z.enum(["already-published", "uploaded", "published"]),
  runId: z.string(),
  prURL: z.string(),
  commentId: z.number().int().optional(),
  commentURL: z.string().optional(),
  stageId: z.number().int().optional(),
  reviewSha256: z.string(),
});
export type PublicationReceipt = z.infer<typeof publicationReceiptSchema>;

export const githubPullSchema = z.object({
  state: z.string(),
  head: z.object({ sha: z.string() }),
});
export type GithubPull = z.infer<typeof githubPullSchema>;

export const githubCommentSchema = z.object({
  id: z.number(),
  body: z.string(),
  user: z.object({ login: z.string() }),
  html_url: z.string().optional(),
});
export type GithubComment = z.infer<typeof githubCommentSchema>;

export const packageVersionSchema = z.object({
  version: z.string(),
});

export const ffprobeFormatSchema = z.object({
  format: z.object({
    duration: z.union([z.string(), z.number()]),
  }),
});

export const ffprobeVideoSchema = z.object({
  format: z.object({
    duration: z.union([z.string(), z.number()]),
  }),
  streams: z
    .array(
      z.object({
        codec_name: z.string().optional(),
        nb_frames: z.union([z.string(), z.number()]).optional(),
      }),
    )
    .min(1),
});

export const legacyContractSchema = z.object({
  root: z.string().optional(),
  profile: z
    .object({
      viewport: z.object({ width: z.number(), height: z.number() }).optional(),
    })
    .optional(),
});

export const lookGridSchema = z.strictObject({
  name: z.string(),
  rows: z.string().nullable(),
  columns: z.array(z.string()),
});
export const lookGridListSchema = z.array(lookGridSchema);
export type LookGrid = z.infer<typeof lookGridSchema>;

// ---------------------------------------------------------------------------
// CLI `--json` output contracts
// ---------------------------------------------------------------------------

export const binaryStatusSchema = z.strictObject({
  available: z.boolean(),
  version: z.string().nullable(),
  detail: z.string().optional(),
});

export const doctorCheckSchema = z.strictObject({
  name: z.string(),
  ok: z.boolean(),
  detail: z.string(),
});

export const doctorJsonSchema = z.strictObject({
  status: z.enum(["ok", "error"]),
  exitCode: z.union([z.literal(0), z.literal(2)]),
  target: z.enum(["check", "video", "publish", "walkthrough"]),
  root: z.string(),
  runtime: z.strictObject({
    active: z.enum(["bun", "node"]),
    node: binaryStatusSchema,
    bun: z.string().optional(),
  }),
  checks: z.array(doctorCheckSchema),
});

export const initJsonSchema = z.strictObject({
  exitCode: z.literal(0),
  configPath: z.string(),
  config: projectConfigSchema,
});

export const lookJsonSchema = z.strictObject({
  exitCode: z.literal(0),
  url: z.string(),
  grids: lookGridListSchema,
  snapshotLines: z.array(z.string()),
  truncatedCount: z.number().int().min(0),
});

export const checkJsonSchema = z.strictObject({
  exitCode: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  runId: z.string(),
  runDir: z.string(),
  counts: z.strictObject({
    passed: z.number().int().min(0),
    failed: z.number().int().min(0),
    skipped: z.number().int().min(0),
  }),
  identity: identitySchema,
  verdicts: z.array(verdictRecordSchema),
});

export const recordJsonSchema = z.strictObject({
  exitCode: z.union([z.literal(0), z.literal(2)]),
  runId: z.string(),
  runDir: z.string().optional(),
  bundleDir: z.string(),
  url: z.string(),
  events: z.number().int().min(0),
  documents: z.number().int().min(0),
  status: z.string(),
});

export const videoJsonSchema = z.strictObject({
  exitCode: z.union([z.literal(0), z.literal(2)]),
  runDir: z.string(),
  ...packagedReviewMetadataSchema.shape,
  render: renderReportSchema.optional(),
});

export const openJsonSchema = z.strictObject({
  exitCode: z.literal(0),
  file: z.string(),
  opened: z.boolean(),
});

export const renderedFrameItemSchema = z.strictObject({
  index: z.number().int().min(0),
  offsetMs: z.number().min(0),
  doc: z.number().int().min(0),
  path: z.string(),
  sha256: z.string(),
  bytes: z.number().int().min(0),
});
export type RenderedFrameItem = z.infer<typeof renderedFrameItemSchema>;

export const framesJsonSchema = z.strictObject({
  exitCode: z.union([z.literal(0), z.literal(2)]),
  caseId: z.string(),
  doc: z.number().int().min(0),
  dpr: z.number().positive(),
  outDir: z.string(),
  frames: z.array(renderedFrameItemSchema),
  assetMisses: z.array(z.string()),
  unsettled: z.array(renderUnsettledSchema),
});

export const stepsJsonSchema = z.strictObject({
  exitCode: z.union([z.literal(0), z.literal(2)]),
  outDir: z.string(),
  stepsJson: z.string(),
  stepsMd: z.string(),
  steps: z.number().int().min(0),
  totalMarkers: z.number().int().min(0),
  recordingSha256: z.string(),
  assetMisses: z.array(z.string()),
  unsettled: z.array(stepUnsettledSchema),
  plan: replayStepPlanSchema,
});

export const publishJsonSchema = z.strictObject({
  exitCode: z.literal(0),
  ...publicationReceiptSchema.shape,
});

export const cleanJsonSchema = z.strictObject({
  exitCode: z.literal(0),
  bundles: z.boolean(),
  removed: z.array(z.string()),
});

export const schemaJsonSchema = z.strictObject({
  exitCode: z.literal(0),
  name: z.string(),
  schema: z.record(z.string(), z.unknown()),
});

export const cliErrorJsonSchema = z.strictObject({
  exitCode: z.literal(2),
  error: z.string(),
});

// ---------------------------------------------------------------------------
// Named schema registry for `ui-verify schema <name>` and `./schemas`
// ---------------------------------------------------------------------------

export const NAMED_SCHEMAS = {
  meta: bundleMetaSchema,
  result: resultSchema,
  review: packagedReviewMetadataSchema,
  render: renderReportSchema,
  stepPlan: replayStepPlanSchema,
  verdict: verdictRecordSchema,
  config: projectConfigSchema,
  recording: recordingSchema,
  event: rrwebEventSchema,
  identity: identitySchema,
  doctor: doctorJsonSchema,
  init: initJsonSchema,
  look: lookJsonSchema,
  check: checkJsonSchema,
  record: recordJsonSchema,
  video: videoJsonSchema,
  frames: framesJsonSchema,
  steps: stepsJsonSchema,
  open: openJsonSchema,
  publish: publishJsonSchema,
  clean: cleanJsonSchema,
  schema: schemaJsonSchema,
  error: cliErrorJsonSchema,
} as const satisfies Record<string, z.ZodType>;

export type SchemaName = keyof typeof NAMED_SCHEMAS;

const SCHEMA_ALIASES: Record<string, SchemaName> = {
  "meta.json": "meta",
  "result.json": "result",
  "review.json": "review",
  "render.json": "render",
  "steps.json": "stepPlan",
  "verdicts.jsonl": "verdict",
  "ui-verify.json": "config",
};

function isSchemaName(key: string): key is SchemaName {
  return Object.hasOwn(NAMED_SCHEMAS, key);
}

/** Returns every canonical schema name accepted by `ui-verify schema <name>`. */
export function schemaNames(): SchemaName[] {
  return Object.keys(NAMED_SCHEMAS).filter(isSchemaName);
}

/** Resolves a canonical schema name or file alias (such as `result.json`) to its canonical key. */
export function resolveSchemaName(raw: string): SchemaName | null {
  if (isSchemaName(raw)) return raw;
  return Object.hasOwn(SCHEMA_ALIASES, raw) ? (SCHEMA_ALIASES[raw] ?? null) : null;
}

/** Generates a JSON Schema document for the named schema using Zod 4 `z.toJSONSchema`. */
export function jsonSchemaFor(name: SchemaName): Record<string, unknown> {
  return z.toJSONSchema(NAMED_SCHEMAS[name], { io: name === "config" ? "input" : "output" });
}
