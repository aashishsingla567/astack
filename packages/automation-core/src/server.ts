import net from "node:net";
import { errorMessage, isRecord } from "./schema.ts";

export async function reservePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (!address || typeof address === "string") {
    throw new Error("Unable to allocate TCP port");
  }
  return address.port;
}

/** The port a run reports as {PORT}: the explicit port of an external URL, or its scheme default. */
export function urlPort(url: string): number {
  const parsed = new URL(url);
  return Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
}

/** Node's fetch reports only "fetch failed" and keeps the reason, like ECONNREFUSED, in `cause`. */
function failureDetail(error: unknown): string {
  return isRecord(error) && error.cause !== undefined
    ? `${errorMessage(error)}: ${errorMessage(error.cause)}`
    : errorMessage(error);
}

/** Confirms that an external app answers a GET with a status below 500, before any run state exists. */
export async function assertAnswers(url: string, timeoutMs: number): Promise<void> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) }).catch(
    (error: unknown) => {
      const timedOut = isRecord(error) && error.name === "TimeoutError";
      const when = timedOut ? ` within ${timeoutMs} ms` : "";
      throw new Error(`External app at ${url} did not answer${when}: ${failureDetail(error)}`, {
        cause: error,
      });
    },
  );
  await response.body?.cancel();
  if (response.status >= 500) {
    throw new Error(
      `External app at ${url} answered HTTP ${response.status}; a status below 500 is required`,
    );
  }
}
