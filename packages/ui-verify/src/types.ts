import {
  array,
  boolean,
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
  source: literal("automated", "manual"),
  testedIdentity: optional(identitySchema),
  runId: optional(string),
  caseId: optional(string),
  testedCommit: optional(string),
});
export type RecorderOptions = Infer<typeof recorderOptionsSchema>;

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
