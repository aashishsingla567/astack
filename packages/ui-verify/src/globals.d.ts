import type { ReplayBatchPayload } from "./schemas.ts";

export interface UiVerifyRecorderHandle {
  stop: () => Promise<{
    documentId: string;
    eventCount: number;
    truncated: boolean;
    deliveryError: string | null;
  }>;
  mark: (payload: unknown) => void;
}

declare global {
  interface Window {
    uiVerifyReplay?: UiVerifyRecorderHandle;
    __uiVerifyReplayBatch?: (
      payload: ReplayBatchPayload,
    ) => Promise<{ truncated: boolean; atMs?: number }>;
  }
}
