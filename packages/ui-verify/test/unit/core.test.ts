import { test, afterEach } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import http from "node:http";
import path from "node:path";
import { writeJSON, readJSON, command, hash } from "automation-core/runtime";
import {
  freeze,
  verifyContract,
  inside,
  gitIdentity,
  bindRuntime,
  assertLiteralEnv,
  readAuthState,
  childEnv,
  namedEnv,
  loadProfile,
  parseContract,
  parseProfile,
  externalNotice,
} from "../../src/core.ts";
import { assertAnswers, reservePort } from "automation-core/server";
import { run } from "../../src/run.ts";
import { packageVideo } from "../../src/media.ts";
import { reconcile, type ReconcileContract } from "../../src/reconcile.ts";
import { cleanCompact } from "../../src/cleanup.ts";
import { parsePR } from "../../src/publish.ts";
import { isRecord } from "automation-core/schema";
import type { RawTestReport, TestAttempt } from "../../src/types.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

test("freeze binds spec, imported helper, profile and manifest", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-contract-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, "helper.ts"), "export const value=42;");
  await fs.writeFile(path.join(root, "spec.ts"), "import {value} from './helper';");
  await fs.writeFile(path.join(root, "playwright.config.ts"), "export default {};");
  const profile = path.join(root, "profile.json"),
    manifest = path.join(root, "manifest.json");
  await writeJSON(profile, {
    version: 1,
    approved: true,
    root: ".",
    stateMode: "fixture",
    playwrightConfig: "playwright.config.ts",
    projects: ["chromium"],
    runCommand: ["node", "{OVERLAY}"],
    server: { command: ["node", "server", "{PORT}"], identityHeader: "x-run" },
  });
  await writeJSON(manifest, {
    version: 1,
    cases: [
      {
        id: "CASE-1",
        file: "spec.ts",
        requirement: "Independent rule",
        expected: "42",
        evidence: "page-video",
      },
    ],
  });
  const contract = await freeze(profile, manifest, path.join(root, "contract.json"));
  await verifyContract(contract);
  assert.ok(contract.files["helper.ts"]);
  if (process.platform !== "win32") {
    const modules = path.join(root, "node_modules");
    await fs.mkdir(path.join(modules, "pkg"), { recursive: true });
    await fs.symlink("..", path.join(modules, "pkg", "node_modules"));
    await freeze(profile, manifest, path.join(root, "contract.json"));
    const store = path.join(root, ".0-store");
    await fs.mkdir(path.join(store, "auth"), { recursive: true });
    await fs.copyFile(path.join(root, "helper.ts"), path.join(store, "auth", "user.json"));
    for (const alias of [".ui-verify", "prefix\\.ui-verify", "prefix\\.ui-verify\\."]) {
      await fs.symlink(store, path.join(root, alias));
      await assert.rejects(
        freeze(profile, manifest, path.join(root, "contract.json")),
        /cannot be contract inputs/,
      );
      await fs.unlink(path.join(root, alias));
    }
  }
  await fs.writeFile(path.join(root, "helper.ts"), "export const value=40;");
  await assert.rejects(verifyContract(contract), /Frozen executable input changed/);
  // Removed profile keys fail explicitly instead of silently falling back.
  const original: unknown = JSON.parse(await fs.readFile(profile, "utf8"));
  assert.ok(isRecord(original));
  await writeJSON(profile, { ...original, replay: { enabled: true } });
  await assert.rejects(
    freeze(profile, manifest, path.join(root, "c2.json")),
    /delete.*`replay`|`replay`.*delete/i,
  );
  await writeJSON(profile, { ...original, nativeVideo: true });
  await assert.rejects(
    freeze(profile, manifest, path.join(root, "c3.json")),
    /delete.*`nativeVideo`|`nativeVideo`.*delete/i,
  );
});
test("no assertion, duplicates, missing cases and expected failures cannot pass", async () => {
  const contract: ReconcileContract = {
    root: "/project",
    manifest: {
      cases: ["GOOD", "NOEXPECT", "DUPLICATE", "MISSING", "EXPECTEDFAIL", "SWALLOWED"].map(
        (id) => ({
          id,
          file: "spec.ts",
          evidence: "none",
          evidenceReason: "Non-browser invariant",
        }),
      ),
    },
  };
  const attempt = (id: string): TestAttempt => ({
    id,
    file: "/project/spec.ts",
    status: "passed",
    expectedStatus: "passed",
    assertions: 1,
    attachments: [],
  });
  const raw: RawTestReport = {
    status: "passed",
    tests: [
      attempt("GOOD"),
      { ...attempt("NOEXPECT"), assertions: 0 },
      attempt("DUPLICATE"),
      attempt("DUPLICATE"),
      { ...attempt("EXPECTEDFAIL"), expectedStatus: "failed" },
      { ...attempt("SWALLOWED"), assertionErrors: 1 },
    ],
  };
  const result = await reconcile(contract, raw, "/run");
  assert.deepEqual(
    result.cases.map((c) => c.outcome),
    ["passed", "unverified", "unverified", "blocked", "failed", "unverified"],
  );
  assert.notEqual(result.executionStatus, "passed");
  assert.equal(result.planned, 6);
});
test("cleanup removes only finalized compact bundles and keeps debug/unknown files", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-clean-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  for (const [id, retention] of [
    ["1-aaaaaaaa", "compact"],
    ["2-bbbbbbbb", "compact"],
    ["3-cccccccc", "debug"],
  ] as const) {
    const dir = path.join(root, id);
    await writeJSON(path.join(dir, "result.json"), { id, runDir: dir, retention, finishedAt: id });
  }
  await fs.mkdir(path.join(root, "unknown"));
  const result = await cleanCompact(root, { keep: 1 });
  assert.equal(result.removed.length, 1);
  assert.deepEqual((await fs.readdir(root)).sort(), ["2-bbbbbbbb", "3-cccccccc", "unknown"]);
});
test("paths and PR identities reject boundary escapes", () => {
  assert.throws(() => inside("/project", "../credentials"));
  assert.throws(() => parsePR("https://example.com/owner/repo/pull/1"));
  assert.deepEqual(parsePR("https://github.com/owner/repo/pull/42"), {
    repo: "owner/repo",
    number: 42,
  });
});

test("nested project identity sees untracked monorepo sources", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-git-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  await command(["git", "init", root]);
  await command(
    [
      "git",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "init",
    ],
    { cwd: root },
  );
  const nested = path.join(root, "apps", "web");
  await fs.mkdir(nested, { recursive: true });
  await fs.writeFile(path.join(nested, "new\nfile.ts"), "version1");
  const first = await gitIdentity(nested);
  assert.equal(first.dirty, true);
  await fs.writeFile(path.join(nested, "new\nfile.ts"), "version2");
  assert.notEqual((await gitIdentity(nested)).diffHash, first.diffHash);
});

test("declared env names resolve without storing values", () => {
  const secret = "super-secret-value";
  const profile = {
    env: { server: ["FIXTURE_FLAG"], runnerSecrets: ["TEST_USER_PASSWORD"] },
    server: { command: ["node"] },
  };
  assert.throws(() => bindRuntime(profile, {}), /Missing env FIXTURE_FLAG/);
  const receipt = bindRuntime(profile, { FIXTURE_FLAG: "1", TEST_USER_PASSWORD: secret });
  const job = JSON.stringify({ profile, env: receipt });
  assert.equal(job.includes(secret), false);
  assert.deepEqual(receipt, [
    { name: "FIXTURE_FLAG", target: "server", secret: false },
    { name: "TEST_USER_PASSWORD", target: "runner", secret: true },
  ]);
  assert.throws(
    () =>
      assertLiteralEnv({
        server: { command: ["node"], env: { FIXTURE_PASSWORD: "x" } },
      }),
    /looks like a secret/,
  );
  assert.throws(
    () =>
      assertLiteralEnv({
        server: { command: ["node"] },
        runEnv: { AUTHORIZATION: "Bearer hunter2" },
      }),
    /looks like a secret/,
  );
  assert.throws(
    () =>
      assertLiteralEnv({
        server: { command: ["node"], env: { DATABASE_URL: "postgres://user:pass@localhost/db" } },
      }),
    /looks like a secret/,
  );
  assert.doesNotThrow(() =>
    assertLiteralEnv({
      server: { command: ["node"], env: { MAX_TOKENS: "8" } },
    }),
  );
  assert.throws(
    () =>
      bindRuntime(
        {
          env: { serverSecret: ["TEST_USER_PASSWORD"] },
          server: { command: ["node"] },
        },
        {},
      ),
    /Unknown env list: serverSecret/,
  );
  assert.throws(
    () =>
      assertLiteralEnv({
        env: { server: ["DUP_NAME"], runner: ["DUP_NAME"] },
      }),
    /Duplicate env name: DUP_NAME/,
  );
  assert.throws(
    () =>
      assertLiteralEnv({
        env: { server: ["123_BAD"] },
      }),
    /Invalid env name: 123_BAD/,
  );
  const source = {
    PATH: "/bin",
    NPM_TOKEN: "undeclared-token",
    FIXTURE_FLAG: "1",
    TEST_USER_PASSWORD: secret,
  };
  const server = childEnv(source, { ...namedEnv(source, ["FIXTURE_FLAG"]), PORT: "9" });
  const runner = childEnv(source, namedEnv(source, ["TEST_USER_PASSWORD"]));
  assert.equal("NPM_TOKEN" in server, false);
  assert.equal("TEST_USER_PASSWORD" in server, false);
  assert.equal(server.FIXTURE_FLAG, "1");
  assert.equal("FIXTURE_FLAG" in runner, false);
  assert.equal(runner.TEST_USER_PASSWORD, secret);
  assert.equal("NPM_TOKEN" in runner, false);
});

test("auth state rejects expired cookies, loose modes, malformed schemas, and contract hashing", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-auth-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const relative = ".ui-verify/auth/user.json";
  const secret = "cookie-secret-value";
  const body = {
    cookies: [
      {
        name: "sid",
        value: secret,
        domain: "127.0.0.1",
        path: "/",
        expires: 0,
        httpOnly: true,
        secure: false,
        sameSite: "Lax",
      },
    ],
    origins: [],
  };
  const absolute = path.join(root, relative);
  await fs.mkdir(path.dirname(absolute), { recursive: true });
  await fs.writeFile(absolute, JSON.stringify(body));
  await fs.chmod(absolute, 0o600);
  await assert.rejects(readAuthState(root, relative), /Auth cookie expired: sid/);
  const firstCookie = body.cookies[0];
  assert.ok(firstCookie);
  firstCookie.expires = Math.floor(Date.now() / 1000) + 3600;
  body.cookies.push({
    name: "session",
    value: secret,
    domain: "127.0.0.1",
    path: "/",
    expires: -1,
    httpOnly: true,
    secure: false,
    sameSite: "Lax",
  });
  await fs.writeFile(absolute, JSON.stringify(body));
  if (process.platform !== "win32") {
    await fs.chmod(absolute, 0o644);
    await assert.rejects(readAuthState(root, relative), /owner-only/);
  }
  await fs.chmod(absolute, 0o600);
  const auth = await readAuthState(root, relative);
  const packed = JSON.stringify(auth);
  assert.equal(packed.includes(secret), false);
  assert.equal(auth?.receipt.sha256, hash(JSON.stringify(body)));
  assert.deepEqual(auth?.receipt.cookies, [
    { name: "sid", domain: "127.0.0.1" },
    { name: "session", domain: "127.0.0.1" },
  ]);

  // Malformed authState paths and JSON payloads are rejected cleanly.
  await assert.rejects(readAuthState(root, ".ui-verify/auth/nested/user.json"), /single file/);
  await assert.rejects(readAuthState(root, ".ui-verify/auth/.."), /single file/);
  const badAuthRelative = ".ui-verify/auth/bad.json";
  const badAuthAbsolute = path.join(root, badAuthRelative);
  await fs.writeFile(badAuthAbsolute, "{not json", { mode: 0o600 });
  await assert.rejects(readAuthState(root, badAuthRelative), /Auth state is not JSON/);
  await fs.writeFile(badAuthAbsolute, JSON.stringify({ cookies: "bad" }), { mode: 0o600 });
  await assert.rejects(readAuthState(root, badAuthRelative), /Invalid auth state/);
  await fs.writeFile(badAuthAbsolute, JSON.stringify({ cookies: [{ expires: "soon" }] }), {
    mode: 0o600,
  });
  await assert.rejects(readAuthState(root, badAuthRelative), /Invalid auth state/);
  await fs.writeFile(badAuthAbsolute, JSON.stringify({ cookies: [{ expires: 0 }] }), {
    mode: 0o600,
  });
  await assert.rejects(readAuthState(root, badAuthRelative), /Auth cookie expired: \(unnamed\)/);
  await fs.rm(badAuthAbsolute, { force: true });

  await fs.writeFile(path.join(root, "helper.ts"), "export const value=42;");
  await fs.writeFile(path.join(root, "spec.ts"), "import {value} from './helper';");
  await fs.writeFile(path.join(root, "playwright.config.ts"), "export default {};");
  const profile = path.join(root, "profile.json");
  const manifest = path.join(root, "manifest.json");
  await writeJSON(profile, {
    version: 1,
    approved: true,
    root: ".",
    stateMode: "fixture",
    playwrightConfig: "playwright.config.ts",
    projects: ["chromium"],
    runCommand: ["node", "{OVERLAY}"],
    server: { command: ["node", "server", "{PORT}"], identityHeader: "x-run" },
    env: { runnerSecrets: ["TEST_USER_PASSWORD"] },
    authState: relative,
  });
  const loaded = await loadProfile(profile);
  assert.deepEqual(loaded.profile.env, { runnerSecrets: ["TEST_USER_PASSWORD"] });
  assert.equal(loaded.profile.authState, relative);
  await writeJSON(manifest, {
    version: 1,
    helpers: [".ui-verify/./auth/user.json"],
    cases: [
      {
        id: "CASE-1",
        file: "spec.ts",
        requirement: "Independent rule",
        expected: "42",
        evidence: "page-video",
      },
    ],
  });
  await assert.rejects(
    freeze(profile, manifest, path.join(root, "contract.json")),
    /cannot be contract inputs/,
  );
  await fs.mkdir(path.join(root, "e2e"));
  const cases = [
    {
      id: "CASE-1",
      file: "spec.ts",
      requirement: "Independent rule",
      expected: "42",
      evidence: "page-video",
    },
  ];
  // Valid contract with authState and env round-trips through parseContract + verifyContract.
  await writeJSON(manifest, { version: 1, cases });
  const contractFile = path.join(root, "valid-contract.json");
  await freeze(profile, manifest, contractFile);
  const parsedContract = parseContract(JSON.parse(await fs.readFile(contractFile, "utf8")));
  await verifyContract(parsedContract);
  assert.deepEqual(parsedContract.profile.env, { runnerSecrets: ["TEST_USER_PASSWORD"] });
  assert.equal(parsedContract.profile.authState, relative);

  if (process.platform !== "win32") {
    await fs.symlink(absolute, path.join(root, "e2e", "storage.json"));
    await writeJSON(manifest, { version: 1, helpers: ["e2e/storage.json"], cases });
    await assert.rejects(
      freeze(profile, manifest, path.join(root, "contract.json")),
      /cannot be contract inputs/,
    );
  }
  await fs.link(absolute, path.join(root, "e2e", "hard.json"));
  await writeJSON(manifest, { version: 1, helpers: ["e2e/hard.json"], cases });
  await assert.rejects(
    freeze(profile, manifest, path.join(root, "contract.json")),
    /cannot be contract inputs/,
  );
  await fs.copyFile(absolute, path.join(root, "e2e", "copied.json"));
  await writeJSON(manifest, { version: 1, helpers: ["e2e/copied.json"], cases });
  await assert.rejects(
    freeze(profile, manifest, path.join(root, "contract.json")),
    /cannot be contract inputs/,
  );
  if (process.platform !== "win32") {
    const kept = path.join(root, "e2e", "kept.json");
    await fs.writeFile(kept, JSON.stringify(body));
    await fs.chmod(kept, 0o600);
    await fs.rm(absolute);
    await fs.symlink(kept, absolute);
    await writeJSON(manifest, { version: 1, helpers: ["e2e/kept.json"], cases });
    await assert.rejects(
      freeze(profile, manifest, path.join(root, "contract.json")),
      /cannot be contract inputs/,
    );
  }
  const envFile = path.join(root, ".env");
  await fs.writeFile(envFile, "TOKEN=copied\n");
  await fs.link(envFile, path.join(root, "e2e", "env-hard.json"));
  await writeJSON(manifest, { version: 1, helpers: ["e2e/env-hard.json"], cases });
  await assert.rejects(
    freeze(profile, manifest, path.join(root, "contract.json")),
    /cannot be contract inputs/,
  );
  if (process.platform !== "win32") {
    await fs.rm(path.join(root, ".ui-verify"), { recursive: true, force: true });
    await fs.mkdir(path.join(root, "store", "auth"), { recursive: true });
    await fs.writeFile(path.join(root, "store", "auth", "user.json"), JSON.stringify(body));
    await fs.symlink(path.join(root, "store"), path.join(root, ".ui-verify"));
    await writeJSON(manifest, { version: 1, helpers: ["store/auth/user.json"], cases });
    await assert.rejects(
      freeze(profile, manifest, path.join(root, "contract.json")),
      /cannot be contract inputs/,
    );
  }
  if (process.platform !== "win32") {
    const outside = path.join(os.tmpdir(), `ui-verify-outside-${Date.now()}.json`);
    await fs.writeFile(outside, JSON.stringify(body));
    cleanups.push(() => fs.rm(outside, { force: true }));
    await fs.rm(path.join(root, ".ui-verify"), { recursive: true, force: true });
    await fs.mkdir(path.join(root, ".ui-verify", "auth"), { recursive: true });
    await fs.symlink(outside, path.join(root, ".ui-verify", "auth", "user.json"));
    await fs.copyFile(outside, path.join(root, "e2e", "outside-copy.json"));
    await writeJSON(manifest, { version: 1, helpers: ["e2e/outside-copy.json"], cases });
    await assert.rejects(
      freeze(profile, manifest, path.join(root, "contract.json")),
      /cannot be contract inputs/,
    );
    const outsideRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-outside-root-"));
    cleanups.push(() => fs.rm(outsideRoot, { recursive: true, force: true }));
    await fs.mkdir(path.join(outsideRoot, ".ui-verify", "auth"), { recursive: true });
    const outsideAuth = path.join(outsideRoot, ".ui-verify", "auth", "user.json");
    await fs.writeFile(outsideAuth, JSON.stringify(body));
    await fs.symlink(outsideAuth, path.join(root, "e2e", "alias.json"));
    await fs.copyFile(outsideAuth, path.join(root, "e2e", "helper.json"));
    await writeJSON(manifest, { version: 1, helpers: ["e2e/helper.json"], cases });
    await assert.rejects(
      freeze(profile, manifest, path.join(root, "contract.json")),
      /cannot be contract inputs/,
    );
  }
  await fs.mkdir(path.join(root, "node_modules"), { recursive: true });
  const nestedEnv = path.join(root, "node_modules", ".env");
  await fs.writeFile(nestedEnv, "TOKEN=only-in-node-modules\n");
  await fs.link(nestedEnv, path.join(root, "e2e", "nm-env.txt"));
  await writeJSON(manifest, { version: 1, helpers: ["e2e/nm-env.txt"], cases });
  await assert.rejects(
    freeze(profile, manifest, path.join(root, "contract.json")),
    /cannot be contract inputs/,
  );
  const hidden = path.join(root, ".ui-verify", "auth");
  await fs.rm(hidden, { recursive: true, force: true });
  await fs.mkdir(hidden, { recursive: true });
  const hiddenFile = path.join(hidden, "user.json");
  await fs.writeFile(hiddenFile, JSON.stringify(body));
  await fs.link(hiddenFile, path.join(root, "e2e", "unlisted.json"));
  await writeJSON(manifest, { version: 1, helpers: ["e2e/unlisted.json"], cases });
  await fs.chmod(hidden, 0o000);
  try {
    await assert.rejects(freeze(profile, manifest, path.join(root, "contract.json")));
  } finally {
    await fs.chmod(hidden, 0o700);
  }
});

test("run writes env-receipt.json, injects authState into overlay, and isolates child env", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-run-env-")));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const authRel = ".ui-verify/auth/user.json";
  const cookieSecret = "super-cookie-token";
  const serverSecret = "server-secret-value";
  const runnerSecret = "runner-secret-value";
  const undeclaredSecret = "undeclared-host-secret";
  await fs.mkdir(path.join(root, ".ui-verify", "auth"), { recursive: true });
  const authPath = path.join(root, authRel);
  await fs.writeFile(
    authPath,
    JSON.stringify({
      cookies: [
        {
          name: "sid",
          value: cookieSecret,
          domain: "127.0.0.1",
          path: "/",
          expires: Math.floor(Date.now() / 1000) + 3600,
        },
      ],
      origins: [],
    }),
    { mode: 0o600 },
  );
  await fs.writeFile(path.join(root, "playwright.config.ts"), "export default { projects: [] };");
  await fs.writeFile(path.join(root, "spec.ts"), "// stub spec");
  await fs.writeFile(
    path.join(root, "server.mjs"),
    `import http from "node:http";
import assert from "node:assert/strict";
assert.equal(process.env.UV_SERVER_FLAG, "srv-flag");
assert.equal(process.env.UV_SERVER_SECRET, ${JSON.stringify(serverSecret)});
assert.equal("UV_RUNNER_FLAG" in process.env, false);
assert.equal("UV_RUNNER_SECRET" in process.env, false);
assert.equal("UV_UNDECLARED_SECRET" in process.env, false);
const s = http.createServer((_req, res) => {
  res.writeHead(200, { "x-run": process.env.UI_VERIFY_RUN_ID ?? "" });
  res.end("ok");
});
s.listen(Number(process.env.PORT), "127.0.0.1");
`,
  );
  await fs.writeFile(
    path.join(root, "runner.mjs"),
    `import fs from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
assert.equal(process.env.UV_RUNNER_FLAG, "run-flag");
assert.equal(process.env.UV_RUNNER_SECRET, ${JSON.stringify(runnerSecret)});
assert.equal("UV_SERVER_FLAG" in process.env, false);
assert.equal("UV_SERVER_SECRET" in process.env, false);
assert.equal("UV_UNDECLARED_SECRET" in process.env, false);
const overlayText = await fs.readFile(process.argv[2], "utf8");
assert.ok(overlayText.includes(${JSON.stringify(authPath)}));
assert.equal(overlayText.includes(${JSON.stringify(cookieSecret)}), false);
await fs.writeFile(
  path.join(process.env.UI_VERIFY_RUN_DIR, "attempts.json"),
  JSON.stringify({
    status: "passed",
    tests: [
      {
        id: "CASE-1",
        file: ${JSON.stringify(path.join(root, "spec.ts"))},
        status: "passed",
        expectedStatus: "passed",
        assertions: 1,
        attachments: [],
      },
    ],
  }),
);
`,
  );
  const profileFile = path.join(root, "profile.json");
  const manifestFile = path.join(root, "manifest.json");
  const contractFile = path.join(root, ".ui-verify", "contract.json");
  await writeJSON(profileFile, {
    version: 1,
    approved: true,
    root: ".",
    stateMode: "fixture",
    playwrightConfig: "playwright.config.ts",
    projects: ["chromium"],
    runCommand: [process.execPath, "runner.mjs", "{OVERLAY}"],
    server: {
      command: [process.execPath, "server.mjs", "{PORT}"],
      readyPath: "/",
      identityHeader: "x-run",
    },
    env: {
      server: ["UV_SERVER_FLAG"],
      serverSecrets: ["UV_SERVER_SECRET"],
      runner: ["UV_RUNNER_FLAG"],
      runnerSecrets: ["UV_RUNNER_SECRET"],
    },
    authState: authRel,
  });
  await writeJSON(manifestFile, {
    version: 1,
    helpers: ["server.mjs", "runner.mjs"],
    cases: [
      {
        id: "CASE-1",
        file: "spec.ts",
        requirement: "Verify env binding and authState receipt",
        expected: "Passes with isolated env and env-receipt.json",
        evidence: "none",
        evidenceReason: "Tests process env and overlay generation directly",
      },
    ],
  });
  await freeze(profileFile, manifestFile, contractFile);

  const envKeys = [
    "UV_SERVER_FLAG",
    "UV_SERVER_SECRET",
    "UV_RUNNER_FLAG",
    "UV_RUNNER_SECRET",
    "UV_UNDECLARED_SECRET",
  ] as const;
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  cleanups.push(() => {
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  // Missing env var fails before lock/server startup.
  delete process.env.UV_SERVER_FLAG;
  await assert.rejects(run(contractFile), /Missing env UV_SERVER_FLAG/);

  process.env.UV_SERVER_FLAG = "srv-flag";
  process.env.UV_SERVER_SECRET = serverSecret;
  process.env.UV_RUNNER_FLAG = "run-flag";
  process.env.UV_RUNNER_SECRET = runnerSecret;
  process.env.UV_UNDECLARED_SECRET = undeclaredSecret;

  const result = await run(contractFile);
  assert.equal(result.executionStatus, "passed");

  const receiptRaw = await fs.readFile(path.join(result.runDir, "env-receipt.json"), "utf8");
  assert.equal(receiptRaw.includes(serverSecret), false);
  assert.equal(receiptRaw.includes(runnerSecret), false);
  assert.equal(receiptRaw.includes(cookieSecret), false);
  assert.equal(receiptRaw.includes(undeclaredSecret), false);
  const receipt: unknown = JSON.parse(receiptRaw);
  assert.ok(isRecord(receipt));
  assert.deepEqual(receipt.env, [
    { name: "UV_SERVER_FLAG", target: "server", secret: false },
    { name: "UV_SERVER_SECRET", target: "server", secret: true },
    { name: "UV_RUNNER_FLAG", target: "runner", secret: false },
    { name: "UV_RUNNER_SECRET", target: "runner", secret: true },
  ]);
  assert.ok(isRecord(receipt.auth));
  assert.equal(receipt.auth.file, authRel);
  assert.deepEqual(receipt.auth.cookies, [{ name: "sid", domain: "127.0.0.1" }]);
});

test("profile needs exactly one of server (fixture) or baseURL (external), matched to stateMode", () => {
  const base = {
    version: 1,
    approved: true,
    playwrightConfig: "playwright.config.ts",
    projects: ["chromium"],
    runCommand: ["node", "{OVERLAY}"],
  };
  const server = { command: ["node", "server.mjs", "{PORT}"], identityHeader: "x-run" };
  const accepts = (extra: Record<string, unknown>) => parseProfile({ ...base, ...extra }, "/project");
  const rejects = (extra: Record<string, unknown>, message: RegExp) =>
    assert.throws(() => parseProfile({ ...base, ...extra }, "/project"), message);

  assert.equal(accepts({ stateMode: "fixture", server }).server?.identityHeader, "x-run");
  assert.equal(
    accepts({ stateMode: "external", baseURL: "https://app.example.test" }).baseURL,
    "https://app.example.test",
  );
  rejects({ stateMode: "fixture" }, /exactly one/);
  rejects({ stateMode: "external" }, /exactly one/);
  rejects({ stateMode: "fixture", server, baseURL: "http://127.0.0.1:3000" }, /exactly one/);
  rejects({ stateMode: "external", server, baseURL: "http://127.0.0.1:3000" }, /exactly one/);
  rejects({ stateMode: "fixture", baseURL: "http://127.0.0.1:3000" }, /baseURL requires stateMode "external"/);
  rejects({ stateMode: "external", server }, /server requires stateMode "fixture"/);
  rejects({ stateMode: "shared", server }, /stateMode must be/);
  rejects({ stateMode: "external", baseURL: "ftp://app.example.test" }, /http or https/);
  rejects({ stateMode: "external", baseURL: "https://user:secret@app.example.test" }, /credentials/);
});

test("external profile rejects env.server lists, which need an owned server", () => {
  const external = {
    version: 1,
    approved: true,
    stateMode: "external",
    baseURL: "https://app.example.test",
    playwrightConfig: "playwright.config.ts",
    projects: ["chromium"],
    runCommand: ["node", "{OVERLAY}"],
  };
  const message = /env\.server lists need an owned server \(fixture mode\)/;
  assert.throws(
    () => parseProfile({ ...external, env: { serverSecrets: ["DB_PASSWORD"] } }, "/project"),
    message,
  );
  assert.throws(() => parseProfile({ ...external, env: { server: ["NODE_ENV"] } }, "/project"), message);
});

async function writeExternalProject(root: string, baseURL: string, runner: string): Promise<string> {
  await fs.writeFile(path.join(root, "playwright.config.ts"), "export default { projects: [] };");
  await fs.writeFile(path.join(root, "spec.ts"), "// stub spec");
  await fs.writeFile(path.join(root, "runner.mjs"), runner);
  const profileFile = path.join(root, "profile.json");
  const manifestFile = path.join(root, "manifest.json");
  const contractFile = path.join(root, ".ui-verify", "contract.json");
  await writeJSON(profileFile, {
    version: 1,
    approved: true,
    root: ".",
    stateMode: "external",
    baseURL,
    playwrightConfig: "playwright.config.ts",
    projects: ["chromium"],
    runCommand: [process.execPath, "runner.mjs", "{OVERLAY}", "{URL}"],
  });
  await writeJSON(manifestFile, {
    version: 1,
    helpers: ["runner.mjs"],
    cases: [
      {
        id: "CASE-1",
        file: "spec.ts",
        requirement: "The external app is reachable",
        expected: "The run reaches the given URL",
        evidence: "none",
        evidenceReason: "Checks run wiring, not UI behaviour",
      },
    ],
  });
  await freeze(profileFile, manifestFile, contractFile);
  return contractFile;
}

test("external baseURL runs without an owned server and records the notice in result and review metadata", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-external-")));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const app = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain", connection: "close" });
    res.end("ok");
  });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => app.close(() => resolve())));
  const address = app.address();
  if (!address || typeof address === "string") throw new Error("test app has no port");
  const baseURL = `http://127.0.0.1:${address.port}`;
  const contractFile = await writeExternalProject(
    root,
    baseURL,
    `import fs from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
assert.equal(process.env.UI_VERIFY_BASE_URL, ${JSON.stringify(baseURL)});
assert.equal(process.argv[3], ${JSON.stringify(baseURL)});
const overlayText = await fs.readFile(process.argv[2], "utf8");
assert.ok(overlayText.includes(${JSON.stringify(baseURL)}));
await fs.writeFile(
  path.join(process.env.UI_VERIFY_RUN_DIR, "attempts.json"),
  JSON.stringify({
    status: "passed",
    tests: [
      {
        id: "CASE-1",
        file: ${JSON.stringify(path.join(root, "spec.ts"))},
        status: "passed",
        expectedStatus: "passed",
        assertions: 1,
        attachments: [],
      },
    ],
  }),
);
`,
  );
  const frozen = parseContract(await readJSON(contractFile));
  assert.equal(frozen.profile.stateMode, "external");
  assert.equal(frozen.profile.baseURL, baseURL);

  const result = await run(contractFile);
  assert.equal(result.executionStatus, "passed");
  assert.equal(result.app.url, baseURL);
  assert.equal(result.app.serverPid, undefined);
  assert.equal(result.isolation, externalNotice(baseURL));
  assert.equal(result.isolation, `External app at ${baseURL}: not isolated, nothing masked`);

  const review = await packageVideo(result.runDir);
  assert.equal(review.isolation, externalNotice(baseURL));
});

test("external baseURL that does not answer fails before any run state exists", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-unreachable-")));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const baseURL = `http://127.0.0.1:${await reservePort()}`;
  const contractFile = await writeExternalProject(root, baseURL, "process.exit(0);\n");
  await assert.rejects(
    run(contractFile),
    (error: unknown) => error instanceof Error && error.message.includes(baseURL),
  );
  await assert.rejects(fs.access(path.join(root, ".ui-verify", "run.lock")));
});

test("an external app that refuses connections is named refused, not timed out, and keeps its cause", async () => {
  const baseURL = `http://127.0.0.1:${await reservePort()}`;
  await assert.rejects(assertAnswers(baseURL, 5000), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(
      error.message,
      /^External app at \S+ did not answer: .*(refused|Unable to connect)/i,
    );
    assert.doesNotMatch(error.message, /within/);
    assert.notEqual(error.cause, undefined);
    return true;
  });
});

test("reconcile verifies native video and trace attachments and package retains traces/<CASE-ID>.zip", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-trace-pkg-")));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const runDir = path.join(root, "1700000000000-abcdef12");
  const artifactsDir = path.join(runDir, "artifacts", "case-1");
  await fs.mkdir(artifactsDir, { recursive: true });
  const videoPath = path.join(artifactsDir, "video.webm");
  await command([
    "ffmpeg",
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=320x240:d=0.3",
    "-c:v",
    "libvpx",
    videoPath,
  ]);
  const tracePath = path.join(artifactsDir, "trace-1.zip");
  const traceBytes = Buffer.from("PK\x03\x04synthetic-trace");
  await fs.writeFile(tracePath, traceBytes);

  const contract: ReconcileContract = {
    root,
    manifest: {
      cases: [{ id: "CASE-1", file: "spec.ts", evidence: "page-video", minimumVideos: 1 }],
    },
  };
  const missingTrace = await reconcile(
    contract,
    {
      status: "passed",
      tests: [
        {
          id: "CASE-1",
          file: path.join(root, "spec.ts"),
          status: "passed",
          expectedStatus: "passed",
          assertions: 1,
          attachments: [{ name: "video", contentType: "video/webm", path: videoPath }],
        },
      ],
    },
    runDir,
  );
  assert.equal(missingTrace.cases[0]?.evidenceStatus, "incomplete");
  assert.equal(missingTrace.evidenceStatus, "incomplete");

  const reconciled = await reconcile(
    contract,
    {
      status: "passed",
      tests: [
        {
          id: "CASE-1",
          file: path.join(root, "spec.ts"),
          status: "passed",
          expectedStatus: "passed",
          assertions: 1,
          attachments: [
            { name: "video", contentType: "video/webm", path: videoPath },
            { name: "trace", contentType: "application/zip", path: tracePath },
          ],
        },
      ],
    },
    runDir,
  );
  assert.equal(reconciled.cases[0]?.evidenceStatus, "complete-per-page");
  assert.equal(reconciled.cases[0]?.traces.length, 1);
  assert.equal(reconciled.cases[0]?.traces[0]?.sha256, hash(traceBytes));

  await writeJSON(path.join(runDir, "contract.json"), {
    root,
    profile: { viewport: { width: 320, height: 240 } },
  });
  await writeJSON(path.join(runDir, "result.json"), {
    id: path.basename(runDir),
    runDir,
    cases: reconciled.cases,
  });

  const debugReview = await packageVideo(runDir, 8_000_000, { keepDebug: true });
  assert.equal(debugReview.source, "native-video");
  const packagedTrace = path.join(runDir, "traces", "CASE-1.zip");
  assert.deepEqual(await fs.readFile(packagedTrace), traceBytes);
  const debugResult = await readJSON(path.join(runDir, "result.json"));
  assert.ok(isRecord(debugResult) && Array.isArray(debugResult.cases));
  const firstDebugCase = debugResult.cases[0];
  assert.ok(isRecord(firstDebugCase));
  assert.deepEqual(firstDebugCase.traces, [
    { path: "traces/CASE-1.zip", sha256: hash(traceBytes) },
  ]);

  await fs.writeFile(packagedTrace, "tampered");
  await fs.rm(path.join(runDir, "review.mp4"));
  await assert.rejects(packageVideo(runDir), /Trace changed/);

  await fs.writeFile(packagedTrace, traceBytes);
  const review = await packageVideo(runDir);
  assert.equal(review.source, "native-video");
  assert.deepEqual((await fs.readdir(runDir)).sort(), [
    "contract.json",
    "result.json",
    "review.json",
    "review.mp4",
    "traces",
  ]);
  assert.deepEqual(await fs.readFile(packagedTrace), traceBytes);
});
