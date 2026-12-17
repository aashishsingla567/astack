import type { Recording, RrwebEvent } from "./types.ts";

export interface UiVerifyRecorderHandle {
  stop: () => Promise<{
    documentId: string;
    eventCount: number;
    truncated: boolean;
    storageError: string | null;
  }>;
  export: () => Promise<Recording>;
  download: () => Promise<void>;
  clear: () => Promise<void>;
}

export interface FilePlayerInstance {
  $set: (props: { width?: number; height?: number; skipInactive?: boolean }) => void;
  triggerResize: () => void;
  play: () => void;
  getReplayer: () => {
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
    __uiVerifyReplayEvent?: (payload: {
      documentId: string;
      event: RrwebEvent;
      url: string;
    }) => Promise<void>;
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
