/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS is intentional for Node's built-in test runner. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const ROOT = path.resolve(__dirname, "..");

function loadTs(relativeFile, mocks = {}) {
  const filename = path.join(ROOT, relativeFile);
  const source = fs.readFileSync(filename, "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: filename,
  }).outputText;
  const moduleUnderTest = { exports: {} };
  const localRequire = (id) => {
    if (Object.prototype.hasOwnProperty.call(mocks, id)) return mocks[id];
    if (id.startsWith(".")) {
      const tsFile = `${path.resolve(path.dirname(filename), id)}.ts`;
      if (fs.existsSync(tsFile)) {
        return loadTs(path.relative(ROOT, tsFile), mocks);
      }
    }
    return require(id);
  };
  const evaluate = new Function(
    "require",
    "module",
    "exports",
    "__filename",
    "__dirname",
    output,
  );
  evaluate(
    localRequire,
    moduleUnderTest,
    moduleUnderTest.exports,
    filename,
    path.dirname(filename),
  );
  return moduleUnderTest.exports;
}

function unavailableSelect() {
  return {
    select() { return this; },
    eq() { return this; },
    async maybeSingle() {
      return { data: null, error: { message: "temporary database outage" } };
    },
    async upsert() {
      return { error: null };
    },
  };
}

test("loadSavedState rejects a database read error instead of returning null", async () => {
  const { loadSavedState } = loadTs("src/story/progress.ts");
  await assert.rejects(
    loadSavedState({ from: unavailableSelect }, "user-1"),
    /progress/i,
  );
});

test("makeChoice never overwrites progress after a failed read", async () => {
  let upserts = 0;
  let saves = 0;
  const supabase = {
    auth: {
      async getUser() { return { data: { user: { id: "user-1" } } }; },
    },
    from() {
      return {
        ...unavailableSelect(),
        async upsert() { upserts += 1; return { error: null }; },
      };
    },
  };
  const mocks = {
    "@/lib/supabase/server": { createClient: async () => supabase },
    "./gating": {
      filterStoryForDay: (story) => story,
      getUnlockedDay: () => 5,
      maxStoryDay: () => 5,
    },
  };
  const progress = loadTs("src/story/progress.ts", mocks);
  const originalSave = progress.saveState;
  mocks["./progress"] = {
    ...progress,
    async saveState(...args) { saves += 1; return originalSave(...args); },
  };
  const actions = loadTs("src/story/actions.ts", mocks);

  await assert.rejects(actions.makeChoice(0), /progress/i);
  assert.equal(upserts, 0, "database UPSERT must not run");
  assert.equal(saves, 0, "saveState must not run");
});

test("server cookie adapter tolerates a Server Component cookie-write rejection", async () => {
  let adapter;
  const cookieStore = {
    getAll: () => [{ name: "sb-test", value: "old" }],
    set: () => { throw new Error("Cookies can only be modified in a Server Action"); },
  };
  const mocks = {
    "next/headers": { cookies: async () => cookieStore },
    "@supabase/ssr": {
      createServerClient: (_url, _key, options) => {
        adapter = options.cookies;
        return { auth: {} };
      },
    },
  };
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  const { createClient } = loadTs("src/lib/supabase/server.ts", mocks);
  await createClient();
  assert.deepEqual(adapter.getAll(), [{ name: "sb-test", value: "old" }]);
  assert.doesNotThrow(() => adapter.setAll([
    { name: "sb-test", value: "new", options: { path: "/" } },
  ]));
});

test("proxy refreshes claims and forwards refreshed cookies and cache headers", async () => {
  let getClaimsCalls = 0;
  let adapter;
  const responseCookies = [];
  const requestCookies = new Map([["sb-test", "old"]]);
  const request = {
    cookies: {
      getAll: () => [...requestCookies].map(([name, value]) => ({ name, value })),
      set: (name, value) => requestCookies.set(name, value),
    },
  };
  const mocks = {
    "next/server": {
      NextResponse: {
        next: ({ request: passedRequest } = {}) => ({
          request: passedRequest,
          headers: new Headers(),
          cookies: {
            set: (...args) => responseCookies.push(args),
          },
        }),
      },
    },
    "@supabase/ssr": {
      createServerClient: (_url, _key, options) => {
        adapter = options.cookies;
        return {
          auth: {
            async getClaims() {
              getClaimsCalls += 1;
              await adapter.setAll([
                { name: "sb-test", value: "new", options: { path: "/" } },
              ], { "cache-control": "private, no-store" });
              return { data: { claims: { sub: "user-1" } } };
            },
          },
        };
      },
    },
  };
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  const { updateSession } = loadTs("src/lib/supabase/proxy.ts", mocks);
  const response = await updateSession(request);

  assert.equal(getClaimsCalls, 1);
  assert.equal(requestCookies.get("sb-test"), "new");
  assert.deepEqual(responseCookies, [["sb-test", "new", { path: "/" }]]);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.request, request);
});

test("Next proxy entrypoint delegates to the Supabase session refresh", async () => {
  const request = { id: "request-1" };
  const expectedResponse = { id: "response-1" };
  let receivedRequest;
  const { proxy, config } = loadTs("src/proxy.ts", {
    "./lib/supabase/proxy": {
      updateSession: async (value) => {
        receivedRequest = value;
        return expectedResponse;
      },
    },
  });

  assert.equal(await proxy(request), expectedResponse);
  assert.equal(receivedRequest, request);
  assert.ok(config.matcher.length > 0, "static assets should be excluded");
});
