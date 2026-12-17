import {
  array,
  boolean,
  dictionary,
  integer,
  isRecord,
  isStringArray,
  isStringRecord,
  literal,
  nullable,
  number,
  object,
  optional,
  parse,
  string,
  union,
  unknownValue,
  type Infer,
} from "./schema.ts";

export { isRecord, isStringArray, isStringRecord };

export const captureModeSchema = literal("scoped");
export type CaptureMode = Infer<typeof captureModeSchema>;

export const retentionModeSchema = literal("compact", "compact-pending-cleanup", "debug");
export type RetentionMode = Infer<typeof retentionModeSchema>;

export const identitySchema = object({
  head: nullable(string),
  dirty: boolean,
  diffHash: optional(nullable(string)),
  note: optional(string),
});
export type Identity = Infer<typeof identitySchema>;

export function parseIdentity(value: unknown): Identity {
  return parse(identitySchema, value, "identity");
}

export const replayOptionsSchema = object({
  provider: string,
  maxBytes: optional(number),
  projectUrl: optional(unknownValue),
});
export type ReplayOptions = Infer<typeof replayOptionsSchema>;

export interface ReplayConfig {
  provider: "rrweb";
  maxBytes: number;
}

export const viewportSchema = object({ width: number, height: number });
export type Viewport = Infer<typeof viewportSchema>;

export const profileEnvSchema = object({
  server: optional(array(string)),
  serverSecrets: optional(array(string)),
  runner: optional(array(string)),
  runnerSecrets: optional(array(string)),
});
export type ProfileEnv = Infer<typeof profileEnvSchema>;

export const envTargetSchema = literal("server", "runner");
export type EnvTarget = Infer<typeof envTargetSchema>;

export const envReceiptEntrySchema = object({
  name: string,
  target: envTargetSchema,
  secret: boolean,
});
export type EnvReceiptEntry = Infer<typeof envReceiptEntrySchema>;

export const authStateCookieSchema = object({
  name: optional(string),
  domain: optional(string),
  expires: optional(number),
});
export type AuthStateCookie = Infer<typeof authStateCookieSchema>;

export const authStateSchema = object({
  cookies: optional(array(authStateCookieSchema)),
});
export type AuthState = Infer<typeof authStateSchema>;

export interface AuthStateCookieReceipt {
  name?: string;
  domain?: string;
}

export interface AuthStateReceipt {
  file: string;
  sha256: string;
  cookies: AuthStateCookieReceipt[];
  earliestExpiry: number | null;
}

export interface AuthStateBinding {
  path: string;
  receipt: AuthStateReceipt;
}

export interface EnvReceipt {
  env: EnvReceiptEntry[];
  auth: AuthStateReceipt | null;
}

export const profileSchema = object({
  version: number,
  approved: boolean,
  root: optional(string),
  stateMode: string,
  captureMode: optional(captureModeSchema),
  debugArtifacts: optional(boolean),
  playwrightConfig: string,
  projects: array(string),
  runCommand: array(string),
  runEnv: optional(dictionary(string)),
  env: optional(profileEnvSchema),
  authState: optional(string),
  server: object({
    command: array(string),
    readyPath: optional(string),
    timeoutMs: optional(number),
    identityHeader: optional(string),
    env: optional(dictionary(string)),
  }),
  viewport: optional(viewportSchema),
  showReportCommand: optional(array(string)),
  timeoutMs: optional(number),
  caseTimeoutMs: optional(number),
  artifacts: optional(string),
  replay: optional(replayOptionsSchema),
});
export type Profile = Infer<typeof profileSchema>;

export const manifestCaseSchema = object({
  id: string,
  file: string,
  requirement: string,
  expected: string,
  evidence: literal("page-video", "none"),
  evidenceReason: optional(string),
  minimumAssertions: optional(number),
  minimumVideos: optional(number),
});
export type ManifestCase = Infer<typeof manifestCaseSchema>;

export const manifestSchema = object({
  version: number,
  helpers: optional(array(string)),
  cases: array(manifestCaseSchema),
  exclusions: optional(array(string)),
});
export type Manifest = Infer<typeof manifestSchema>;

export const contractSchema = object({
  version: number,
  createdAt: string,
  root: string,
  profile: profileSchema,
  profileFile: string,
  manifestFile: string,
  profileHash: string,
  manifestHash: string,
  manifest: manifestSchema,
  files: dictionary(string),
  hash: string,
});
export type Contract = Infer<typeof contractSchema>;

export const rrwebEventSchema = object({
  type: integer,
  timestamp: number,
  data: optional(unknownValue),
});
export type RrwebEvent = Infer<typeof rrwebEventSchema>;

export const replayDocumentSchema = object({
  documentId: string,
  pageId: optional(string),
  url: optional(string),
  events: array(rrwebEventSchema),
  truncated: optional(boolean),
  storageError: optional(nullable(string)),
});
export type ReplayDocument = Infer<typeof replayDocumentSchema>;

export const recordingSchema = object({
  version: literal(1),
  provider: literal("rrweb"),
  recorderVersion: optional(string),
  testedIdentity: optional(identitySchema),
  runId: optional(string),
  caseId: optional(string),
  source: optional(string),
  testedCommit: optional(string),
  documents: array(replayDocumentSchema),
  truncated: optional(boolean),
  missingPages: optional(array(string)),
  captureErrors: optional(array(string)),
});
export type Recording = Infer<typeof recordingSchema>;

export const recorderOptionsSchema = object({
  recorderVersion: string,
  persist: optional(boolean),
  source: literal("automated", "manual"),
  testedIdentity: optional(identitySchema),
  runId: optional(string),
  caseId: optional(string),
  testedCommit: optional(string),
});
export type RecorderOptions = Infer<typeof recorderOptionsSchema>;

export const verdictStatusSchema = literal(
  "passed",
  "failed",
  "timedOut",
  "skipped",
  "interrupted",
);
export type VerdictStatus = Infer<typeof verdictStatusSchema>;

export const verdictTestRecordSchema = object({
  kind: literal("test"),
  caseId: string,
  testId: string,
  titlePath: array(string),
  title: string,
  status: verdictStatusSchema,
  expectedStatus: verdictStatusSchema,
  durationMs: number,
  error: optional(string),
  bundlePath: optional(string),
});
export type VerdictTestRecord = Infer<typeof verdictTestRecordSchema>;

export const verdictErrorRecordSchema = object({
  kind: literal("error"),
  message: string,
});
export type VerdictErrorRecord = Infer<typeof verdictErrorRecordSchema>;

export const verdictRecordSchema = union(verdictTestRecordSchema, verdictErrorRecordSchema);
export type VerdictRecord = Infer<typeof verdictRecordSchema>;

export type ReplayFiles = {
  bundle?: string;
  player?: string;
  events?: string;
  timeline: string;
};

export const replayFilesSchema = object({
  bundle: optional(string),
  player: optional(string),
  events: optional(string),
  timeline: optional(string),
});

/** The replay summary that reconcile stores on each case of result.json. */
export const replaySummarySchema = object({
  provider: optional(string),
  status: optional(string),
  atMs: optional(number),
  reason: optional(string),
  documents: optional(number),
  events: optional(number),
  bytes: optional(number),
  files: optional(replayFilesSchema),
  sha256: optional(replayFilesSchema),
});
export type ReplaySummary = Infer<typeof replaySummarySchema>;

export const testAttachmentSchema = object({
  name: string,
  contentType: string,
  path: string,
});
export type TestAttachment = Infer<typeof testAttachmentSchema>;

export const testAttemptSchema = object({
  id: nullable(string),
  title: optional(string),
  file: string,
  project: optional(string),
  status: string,
  expectedStatus: string,
  retry: optional(number),
  startTime: optional(string),
  duration: optional(number),
  assertions: number,
  assertionErrors: optional(number),
  errors: optional(array(object({ message: optional(string) }))),
  attachments: optional(array(testAttachmentSchema)),
});
export type TestAttempt = Infer<typeof testAttemptSchema>;

export const rawTestReportSchema = object({
  status: string,
  playwrightVersion: optional(string),
  discovered: optional(array(object({ title: string, file: string }))),
  tests: optional(array(testAttemptSchema)),
  errors: optional(array(object({ message: optional(string) }))),
});
export type RawTestReport = Infer<typeof rawTestReportSchema>;

export const caseOutcomeSchema = literal(
  "passed",
  "failed",
  "blocked",
  "skipped",
  "cancelled",
  "unverified",
);
export type CaseOutcome = Infer<typeof caseOutcomeSchema>;

export const evidenceStatusSchema = literal("not-required", "complete-per-page", "incomplete");
export type EvidenceStatus = Infer<typeof evidenceStatusSchema>;

export const caseCardMappingSchema = object({
  kind: literal("case-card"),
  caseId: string,
  reviewStart: number,
  reviewEnd: number,
});

export const replayRenderMappingSchema = object({
  kind: literal("replay-render"),
  caseId: string,
  source: string,
  sourceSha256: optional(string),
  documentIndex: number,
  replayStart: number,
  replayEnd: number,
  skippedSeconds: number,
  frames: number,
  reviewStart: number,
  reviewEnd: number,
});

export const reviewMappingEntrySchema = union(
  caseCardMappingSchema,
  replayRenderMappingSchema,
);
export type ReviewMappingEntry = Infer<typeof reviewMappingEntrySchema>;

export const reviewMetadataSchema = object({
  path: optional(string),
  bytes: optional(number),
  duration: number,
  sha256: string,
  maxBytes: optional(number),
  source: optional(string),
  encoding: optional(string),
  processing: optional(string),
  editing: optional(string),
  renderSeconds: optional(number),
  retention: optional(retentionModeSchema),
  mapping: optional(array(reviewMappingEntrySchema)),
});
export type ReviewMetadata = Infer<typeof reviewMetadataSchema>;

export interface PackagedReviewMetadata extends ReviewMetadata {
  path: string;
  bytes: number;
  source: string;
  encoding: string;
  processing: string;
  editing: string;
  retention: RetentionMode;
  mapping: ReviewMappingEntry[];
}

export const supervisorJobValuesSchema = object({
  ROOT: string,
  OVERLAY: string,
  URL: string,
  PORT: number,
  RUN_DIR: string,
  RUN_ID: string,
});
export type SupervisorJobValues = Infer<typeof supervisorJobValuesSchema>;

export const supervisorJobSchema = object({
  profile: profileSchema,
  root: string,
  state: string,
  lockFile: optional(string),
  log: string,
  captureModule: string,
  testedHead: optional(nullable(string)),
  testedIdentity: optional(identitySchema),
  values: supervisorJobValuesSchema,
});
export type SupervisorJob = Infer<typeof supervisorJobSchema>;

export const processStateSchema = object({
  code: optional(number),
  startedAt: optional(string),
  cleanup: string,
  serverPid: optional(number),
  readyAt: optional(string),
  runnerPid: optional(number),
  error: optional(string),
  signal: optional(nullable(string)),
  interrupted: optional(boolean),
  finishedAt: optional(string),
});
export type ProcessState = Infer<typeof processStateSchema>;
