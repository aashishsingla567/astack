// Types only: a scenario imports these with `import type`, which is erased, so the project
// does not need this package installed at runtime.
import type { expect, Page } from "@playwright/test";
import type { Walk } from "./fixture.ts";

export type { Walk };

/** A scenario is a module whose default export drives the page while the walkthrough records. */
export type Scenario = (args: { page: Page; walk: Walk; expect: typeof expect }) => Promise<void>;
