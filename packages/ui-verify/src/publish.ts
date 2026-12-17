import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { command, readJSON, writeJSON, hash } from "./proc.ts";
import { gitIdentity } from "./project.ts";
import { stableMarker, composeEvidenceComment } from "./evidence-comment.ts";
import {
  array,
  dictionary,
  isRecord,
  number,
  object,
  optional,
  parse,
  string,
  type Infer,
} from "./schema.ts";
import { identitySchema, replaySummarySchema } from "./types.ts";

export { stableMarker } from "./evidence-comment.ts";

const publishCaseSchema = object({
  id: string,
  outcome: string,
  evidenceStatus: string,
  replay: optional(replaySummarySchema),
});
export type PublishCase = Infer<typeof publishCaseSchema>;

const publishResultSchema = object({
  id: string,
  identity: identitySchema,
  contractHash: optional(string),
  executionStatus: string,
  evidenceStatus: string,
  planned: number,
  counts: dictionary(number),
  cases: array(publishCaseSchema),
  retention: optional(string),
  publicationStatus: optional(string),
});
export type PublishResult = Infer<typeof publishResultSchema>;

const publishReviewSchema = object({
  sha256: string,
  bytes: number,
  duration: number,
  source: optional(string),
  editing: optional(string),
  retention: optional(string),
});
export type PublishReview = Infer<typeof publishReviewSchema>;

const githubPullSchema = object({
  state: string,
  head: object({ sha: string }),
});
export type GithubPull = Infer<typeof githubPullSchema>;

const githubCommentSchema = object({
  id: number,
  body: string,
  user: object({ login: string }),
  html_url: optional(string),
});
type GithubComment = Infer<typeof githubCommentSchema>;

export function replayComment(cases: PublishCase[]): string {
  if (!cases.some((c) => c.replay)) return "";
  return (
    "\n\nSelf-contained rrweb evidence retained with this run (publish the replay files in the PR check artifact):\n\n| Case | Replay |\n|---|---|\n" +
    cases
      .map(
        (c) =>
          `| ${c.id} | ${c.replay?.status ?? "not-configured"}; ${c.replay?.documents ?? 0} documents; ${c.replay?.bytes ?? 0} compressed bytes |`,
      )
      .join("\n") +
    "\n\nEach recorded case has a standalone HTML player, .json.gz events and a bounded .txt timeline for LLMs. Replay status is separate from assertions and MP4 coverage."
  );
}

export function parsePR(url: string): { repo: string; number: number } {
  const match = url.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/);
  if (!match || !match[1] || !match[2]) {
    throw new Error("Use the explicit full https://github.com/OWNER/REPO/pull/NUMBER URL");
  }
  return { repo: match[1], number: Number(match[2]) };
}

export function commentBody(
  result: PublishResult,
  review: PublishReview,
  pr: GithubPull,
  videoReference: string,
  marker: string,
): string {
  const candidate = result.identity.dirty || result.identity.head !== pr.head.sha;
  const contractPart = result.contractHash ? `; contract: \`${result.contractHash}\`` : "";
  return `${marker}\n<!-- ui-verify:run:${result.id} -->\n<!-- ui-verify:video:${review.sha256} -->\nUI verification: **${result.executionStatus}**; evidence: **${result.evidenceStatus}**.\n\n${candidate ? "**Local candidate evidence; this does not verify the PR head.**\n\n" : ""}Tested commit: \`${result.identity.head ?? "outside-git"}\`; PR head at publication: \`${pr.head.sha}\`.${result.identity.dirty ? ` Working diff: \`${result.identity.diffHash}\`.` : ""}\n\nRun: \`${result.id}\`${contractPart}.\n\n${result.planned} planned: ${Object.entries(
    result.counts,
  )
    .map(([k, v]) => `${v} ${k}`)
    .join(
      ", ",
    )}.\n\n| Case | Outcome | Evidence |\n|---|---|---|\n${result.cases.map((c) => `| ${c.id} | ${c.outcome} | ${c.evidenceStatus} |`).join("\n")}${replayComment(result.cases)}\n\n${videoReference}\n\nReview: ${(review.bytes / 1_000_000).toFixed(2)} MB; ${review.duration.toFixed(1)} seconds. ${review.source === "rrweb-replay" ? `${review.editing}.` : "Scoped capture joined into one video; no idle scan or content trimming."} Setup outside capture and between-case time are excluded; multiple pages are presented separately.\n\nLocal retention: ${review.retention ?? "debug"}. ${review.retention === "compact" ? "Temporary source recordings and reports were removed after final video verification." : "Debug evidence remains local."} Remote archive is not configured.\n`;
}

export async function publish(
  runDir: string,
  prURL: string,
  options: { maxUploadBytes?: number; allowIncomplete?: boolean; allowCandidate?: boolean } = {},
) {
  runDir = path.resolve(runDir);
  const { repo, number } = parsePR(prURL);
  const rawResult = await readJSON(path.join(runDir, "result.json"));
  const result = parse(publishResultSchema, rawResult, "result.json");
  const review = parse(publishReviewSchema, await readJSON(path.join(runDir, "review.json")), "review.json");
  const video = path.join(runDir, "review.mp4");
  if (hash(await fs.readFile(video)) !== review.sha256) {
    throw new Error("Review video changed after packaging");
  }
  if (review.bytes > (options.maxUploadBytes ?? 10_000_000)) {
    throw new Error("Review video exceeds the explicit GitHub upload budget");
  }
  if (result.evidenceStatus === "incomplete" && !options.allowIncomplete) {
    throw new Error(
      "Evidence is incomplete; use --allow-incomplete only to publish an explicitly incomplete result",
    );
  }
  const gh = (...args: string[]) => command(["gh", ...args]);
  const username = (await gh("api", "user", "--jq", ".login")).stdout.trim();
  const permission = (await gh("api", `repos/${repo}`, "--jq", ".permissions.push")).stdout.trim();
  if (permission !== "true") throw new Error("GitHub media attachments require push access");
  const prRaw: unknown = JSON.parse((await gh("api", `repos/${repo}/pulls/${number}`)).stdout);
  const pr = parse(githubPullSchema, prRaw, "GitHub pull request");
  if (pr.state !== "open") throw new Error("The target PR is not open");
  const currentIdentity = await gitIdentity(runDir);
  const currentMismatch =
    currentIdentity.head !== null &&
    (currentIdentity.dirty || currentIdentity.head !== pr.head.sha);
  if (
    (result.identity.dirty || result.identity.head !== pr.head.sha || currentMismatch) &&
    !options.allowCandidate
  ) {
    throw new Error(
      "Run is not a clean verification of the current PR head; rerun it or use --allow-candidate for clearly labelled local candidate evidence",
    );
  }
  const lockRoot = path.join(
    process.env.UI_VERIFY_STATE_DIR ?? path.join(os.homedir(), ".cache", "ui-verify"),
    "publish-locks",
  );
  await fs.mkdir(lockRoot, { recursive: true, mode: 0o700 });
  const lockPath = path.join(lockRoot, `${repo.toLowerCase().replace("/", "_")}-${number}.lock`);
  let lock: Awaited<ReturnType<typeof fs.open>>;
  try {
    lock = await fs.open(lockPath, "wx", 0o600);
  } catch {
    throw new Error(`Publication already running or interrupted: inspect ${lockPath}`);
  }
  const ledgerPath = path.join(runDir, "publication.json");
  const stageMarker = `<!-- ui-verify:staging:${result.id} -->`;
  const comments = async (): Promise<GithubComment[]> => {
    const pages: unknown = JSON.parse(
      (await gh("api", `repos/${repo}/issues/${number}/comments`, "--paginate", "--slurp")).stdout,
    );
    const flat = Array.isArray(pages) ? pages.flat() : pages;
    return parse(array(githubCommentSchema), flat, "GitHub issue comments");
  };
  const patchComment = async (id: number, body: string): Promise<GithubComment> => {
    const input = path.join(runDir, "comment-update.json");
    await writeJSON(input, { body });
    const patched: unknown = JSON.parse(
      (
        await gh(
          "api",
          `repos/${repo}/issues/comments/${id}`,
          "--method",
          "PATCH",
          "--input",
          input,
        )
      ).stdout,
    );
    return parse(githubCommentSchema, patched, "patched GitHub comment");
  };
  const markResultPublished = async () => {
    const updated = isRecord(rawResult) ? { ...rawResult, publicationStatus: "published" } : { ...result, publicationStatus: "published" };
    await writeJSON(path.join(runDir, "result.json"), updated);
  };
  try {
    await lock.writeFile(JSON.stringify({ pid: process.pid, runId: result.id, runDir, prURL }));
    let all = await comments();
    const stable = all.filter(
      (c) =>
        [username, "github-actions[bot]"].includes(c.user.login) && c.body.startsWith(stableMarker),
    );
    if (stable.length > 1) {
      throw new Error("Latest-result comment is ambiguous; reconcile the marked comments");
    }
    let latest = stable[0];
    const renderLatest = (pull: GithubPull, videoReference: string) =>
      composeEvidenceComment(result.identity.head, result.identity.dirty ? "" : (latest?.body ?? ""), {
        video: commentBody(result, review, pull, videoReference, stableMarker),
      });
    const assetURL = (body: string) =>
      body.match(/https:\/\/github\.com\/user-attachments\/assets\/[a-zA-Z0-9-]+/)?.[0];
    const videoMarker = `<!-- ui-verify:video:${review.sha256} -->`;
    const existingAsset = latest ? assetURL(latest.body) : undefined;
    if (
      latest &&
      latest.body.includes(`<!-- ui-verify:run:${result.id} -->`) &&
      latest.body.includes(videoMarker) &&
      existingAsset
    ) {
      latest = await patchComment(latest.id, renderLatest(pr, existingAsset));
      const receipt = {
        version: 1,
        status: "already-published",
        runId: result.id,
        prURL,
        commentId: latest.id,
        commentURL: latest.html_url,
        reviewSha256: review.sha256,
      };
      await writeJSON(ledgerPath, receipt);
      for (const c of all.filter(
        (item) => item.user.login === username && item.body.startsWith("<!-- ui-verify:staging:"),
      )) {
        await gh("api", `repos/${repo}/issues/comments/${c.id}`, "--method", "DELETE");
      }
      await markResultPublished();
      for (const name of ["comment.md", "comment-update.json"]) {
        await fs.rm(path.join(runDir, name), { force: true });
      }
      return receipt;
    }
    for (const c of all.filter(
      (item) =>
        item.user.login === username &&
        item.body.startsWith("<!-- ui-verify:staging:") &&
        (!item.body.startsWith(stageMarker) ||
          !item.body.includes(videoMarker) ||
          !assetURL(item.body) ||
          item.body.includes(runDir) ||
          item.body.includes(os.homedir())),
    )) {
      await gh("api", `repos/${repo}/issues/comments/${c.id}`, "--method", "DELETE");
      all = all.filter((x) => x.id !== c.id);
    }
    const stagingMatches = all.filter(
      (c) => c.user.login === username && c.body.startsWith(stageMarker),
    );
    if (stagingMatches.length > 1) {
      throw new Error("Multiple staging comments for this run; reconcile manually");
    }
    let staged = stagingMatches[0];
    if (!staged) {
      const bodyFile = path.join(runDir, "comment.md");
      await fs.writeFile(bodyFile, commentBody(result, review, pr, "", stageMarker), {
        mode: 0o600,
      });
      await gh(
        "pr",
        "comment",
        String(number),
        "--repo",
        repo,
        "--body-file",
        bodyFile,
        "--attach",
        video,
      );
      all = await comments();
      staged = all.find((c) => c.user.login === username && c.body.startsWith(stageMarker));
      if (!staged) {
        throw new Error(
          "Upload result not found; rerun publish to reconcile before uploading again",
        );
      }
    }
    await writeJSON(ledgerPath, {
      version: 1,
      status: "uploaded",
      prURL,
      runId: result.id,
      stageId: staged.id,
      reviewSha256: review.sha256,
    });
    const uploadedURL = assetURL(staged.body);
    if (
      !uploadedURL ||
      !staged.body.includes(videoMarker) ||
      staged.body.includes(runDir) ||
      staged.body.includes(os.homedir())
    ) {
      await gh("api", `repos/${repo}/issues/comments/${staged.id}`, "--method", "DELETE");
      throw new Error(
        "GitHub did not provide the expected attachment; invalid staging comment removed",
      );
    }
    const afterRaw: unknown = JSON.parse((await gh("api", `repos/${repo}/pulls/${number}`)).stdout);
    const after = parse(githubPullSchema, afterRaw, "GitHub pull request");
    if (after.state !== "open") throw new Error("PR closed during upload");
    if (after.head.sha !== pr.head.sha && !options.allowCandidate) {
      throw new Error(
        "PR head changed during upload; rerun or explicitly publish candidate evidence",
      );
    }
    const body = renderLatest(after, uploadedURL);
    if (body.includes(runDir) || body.includes(os.homedir())) {
      throw new Error("Local path leaked into final comment");
    }
    if (latest) {
      latest = await patchComment(latest.id, body);
      await gh("api", `repos/${repo}/issues/comments/${staged.id}`, "--method", "DELETE");
    } else {
      latest = await patchComment(staged.id, body);
    }
    const verifyRaw: unknown = JSON.parse(
      (await gh("api", `repos/${repo}/issues/comments/${latest.id}`)).stdout,
    );
    const verify = parse(githubCommentSchema, verifyRaw, "published GitHub comment");
    if (
      !verify.body.includes(stableMarker) ||
      !verify.body.includes(`<!-- ui-verify:run:${result.id} -->`) ||
      !verify.body.includes(`<!-- ui-verify:video:${review.sha256} -->`) ||
      !verify.body.includes(uploadedURL)
    ) {
      throw new Error("Published comment identity failed readback");
    }
    const receipt = {
      version: 1,
      status: "published",
      prURL,
      runId: result.id,
      commentId: verify.id,
      commentURL: verify.html_url,
      reviewSha256: review.sha256,
    };
    await writeJSON(ledgerPath, receipt);
    await markResultPublished();
    for (const name of ["comment.md", "comment-update.json"]) {
      await fs.rm(path.join(runDir, name), { force: true });
    }
    return receipt;
  } finally {
    await lock.close();
    await fs.rm(lockPath, { force: true });
  }
}
