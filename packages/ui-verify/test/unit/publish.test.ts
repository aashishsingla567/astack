import { test, afterEach } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { writeJSON, readJSON, hash } from "automation-core/runtime";
import { externalNotice } from "../../src/core.ts";
import { commentBody, publish, stableMarker } from "../../src/publish.ts";
import { array, number, object, optional, parse, string } from "automation-core/schema";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

const mockStateSchema = object({
  comments: array(
    object({
      id: number,
      body: string,
      user: object({ login: string }),
      html_url: optional(string),
    }),
  ),
  nextId: number,
  pr: object({
    state: string,
    head: object({ sha: string }),
  }),
});

test("the PR evidence comment states the external-app notice for baseURL runs", () => {
  const notice = externalNotice("https://app.example.test");
  const body = commentBody(
    {
      id: "1700000000000-abcdef12",
      identity: { head: "abc1234", dirty: false, diffHash: null },
      contractHash: "contract-hash",
      executionStatus: "passed",
      evidenceStatus: "not-required",
      planned: 1,
      counts: { passed: 1 },
      cases: [{ id: "CASE-1", outcome: "passed", evidenceStatus: "not-required" }],
      isolation: notice,
    },
    { sha256: "video-hash", bytes: 1000, duration: 2 },
    { state: "open", head: { sha: "abc1234" } },
    "",
    stableMarker,
  );
  assert.ok(body.includes(`${notice}.`));
});

test("one latest video/comment survives repeat and a later run", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-publish-"));
  const prior = {
    PATH: process.env.PATH,
    UI_VERIFY_STATE_DIR: process.env.UI_VERIFY_STATE_DIR,
    UI_VERIFY_MOCK_GH: process.env.UI_VERIFY_MOCK_GH,
  };
  cleanups.push(async () => {
    for (const [k, v] of Object.entries(prior))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    await fs.rm(root, { recursive: true, force: true });
  });
  const state = path.join(root, "gh-state.json");
  const readState = async () => parse(mockStateSchema, await readJSON(state), "mock gh state");
  await writeJSON(state, {
    comments: [
      { id: 10, body: "<!-- ui-verify:staging:orphan -->broken upload", user: { login: "tester" } },
    ],
    nextId: 11,
    pr: { state: "open", head: { sha: "abc123" } },
  });
  const gh = path.join(root, "gh");
  await fs.writeFile(
    gh,
    String.raw`#!/usr/bin/env node
const fs=require('node:fs');const a=process.argv.slice(2);const file=process.env.UI_VERIFY_MOCK_GH;const s=JSON.parse(fs.readFileSync(file));let result;
if(a[0]==='api'&&a[1]==='user')result='tester';
else if(a[0]==='api'&&a[1]==='repos/owner/repo')result='true';
else if(a[0]==='api'&&a[1]==='repos/owner/repo/pulls/1')result=s.pr;
else if(a[0]==='api'&&a[1]==='repos/owner/repo/issues/1/comments')result=[s.comments];
else if(a[0]==='pr'){
 const body=fs.readFileSync(a[a.indexOf('--body-file')+1],'utf8')+'\nhttps://github.com/user-attachments/assets/mock-'+s.nextId;
 const c={id:s.nextId++,body,user:{login:'tester'},html_url:'https://github.com/owner/repo/pull/1#issuecomment-'+(s.nextId-1)};s.comments.push(c);result=c.html_url;
}else if(a[0]==='api'&&a[1].startsWith('repos/owner/repo/issues/comments/')){
 const id=Number(a[1].split('/').at(-1)),c=s.comments.find(x=>x.id===id),method=a[a.indexOf('--method')+1];
 if(method==='PATCH'){c.body=JSON.parse(fs.readFileSync(a[a.indexOf('--input')+1])).body;result=c;}
 else if(method==='DELETE'){s.comments=s.comments.filter(x=>x.id!==id);result='';}
 else result=c;
}else{console.error('Unexpected fake gh request',a);process.exit(1);}
fs.writeFileSync(file,JSON.stringify(s));console.log(typeof result==='string'?result:JSON.stringify(result));
`,
    { mode: 0o755 },
  );
  process.env.PATH = `${root}${prior.PATH ? path.delimiter + prior.PATH : ""}`;
  process.env.UI_VERIFY_STATE_DIR = path.join(root, "locks");
  process.env.UI_VERIFY_MOCK_GH = state;
  async function bundle(id: string) {
    const dir = path.join(root, id);
    await fs.mkdir(dir);
    const video = Buffer.from("synthetic mp4 for upload protocol only");
    await fs.writeFile(path.join(dir, "review.mp4"), video);
    await writeJSON(path.join(dir, "result.json"), {
      id,
      identity: { head: "abc123", dirty: false },
      contractHash: "frozen",
      executionStatus: "passed",
      evidenceStatus: "complete-per-page",
      planned: 1,
      counts: { passed: 1 },
      cases: [
        {
          id: "CASE-1",
          outcome: "passed",
          evidenceStatus: "complete-per-page",
        },
      ],
    });
    await writeJSON(path.join(dir, "review.json"), {
      sha256: hash(video),
      bytes: video.length,
      duration: 3,
    });
    return dir;
  }
  const first = await bundle("run-one");
  const initial = await publish(first, "https://github.com/owner/repo/pull/1");
  const repeated = await publish(first, "https://github.com/owner/repo/pull/1");
  assert.equal(initial.commentId, repeated.commentId);
  assert.ok(
    (await readState()).comments[0]?.body.includes("Scoped capture joined into one video"),
  );
  const drift = await readState();
  drift.pr.head.sha = "new-head";
  await writeJSON(state, drift);
  const candidate = await publish(first, "https://github.com/owner/repo/pull/1", {
    allowCandidate: true,
  });
  assert.equal(candidate.status, "already-published");
  assert.ok((await readState()).comments[0]?.body.includes("Local candidate evidence"));
  drift.pr.head.sha = "abc123";
  drift.comments = (await readState()).comments;
  await writeJSON(state, drift);
  await fs.writeFile(path.join(first, "review.mp4"), "repacked");
  await writeJSON(path.join(first, "review.json"), {
    sha256: hash("repacked"),
    bytes: 8,
    duration: 2,
  });
  const repacked = await publish(first, "https://github.com/owner/repo/pull/1");
  assert.equal(repacked.status, "published", "Changed video must upload again");
  assert.equal(repacked.commentId, initial.commentId);
  const existing = await readState();
  const botCommentTarget = existing.comments[0];
  assert.ok(botCommentTarget);
  botCommentTarget.user.login = "github-actions[bot]";
  await writeJSON(state, existing);
  const second = await bundle("run-two");
  const updated = await publish(second, "https://github.com/owner/repo/pull/1");
  assert.equal(updated.commentId, initial.commentId);
  const final = await readState();
  assert.equal(final.comments.length, 1);
  const finalComment = final.comments[0];
  assert.ok(finalComment);
  assert.ok(finalComment.body.includes("**Review video**"));
  assert.ok(finalComment.body.includes("Verification details"));
  assert.ok(finalComment.body.includes(stableMarker));
  assert.ok(finalComment.body.includes("run-two"));
  assert.equal((finalComment.body.match(/user-attachments\/assets/g) ?? []).length, 1);
});
