import type { Recording } from "./types.ts";

export interface ReplayBatchPayload {
  documentId: string;
  url: string;
  ndjson: string;
  count: number;
  firstTs?: number;
  lastTs?: number;
  hasSnapshot?: boolean;
  hasEnd?: boolean;
  final?: boolean;
}

export interface UiVerifyRecorderHandle {
  stop: () => Promise<{
    documentId: string;
    eventCount: number;
    truncated: boolean;
    storageError?: string | null;
    deliveryError: string | null;
  }>;
  mark?: (payload: unknown) => void;
  export?: () => Promise<Recording>;
  download?: () => Promise<void>;
  clear?: () => Promise<void>;
}

export interface FilePlayerInstance {
  $set: (props: { width?: number; height?: number; skipInactive?: boolean }) => void;
  triggerResize: () => void;
  play: () => void;
  getReplayer: () => {
    getMetaData: () => { startTime: number; totalTime: number };
    pause: (timeOffset?: number) => void;
    config: {
      skipInactive?: boolean;
      inactivePeriodThreshold?: number;
    };
  };
}

export interface InlinePlayerInstance {
  getMetaData: () => { startTime: number; totalTime: number };
  pause: (timeOffset?: number) => void;
}

declare global {
  interface Window {
    uiVerifyReplay?: UiVerifyRecorderHandle;
    __uiVerifyReplayBatch?: (
      payload: ReplayBatchPayload,
    ) => Promise<{ truncated: boolean; atMs?: number }>;
    uiVerifyFilePlayer?: {
      readonly recording?: Recording | null;
      readonly player?: FilePlayerInstance | null;
    };
    uiVerifyReplayPlayer?: {
      readonly recording: Recording;
      readonly player?: InlinePlayerInstance | null;
    };
  }
}
