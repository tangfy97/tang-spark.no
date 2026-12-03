import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { beforeEach, test } from "node:test";
import {
  BUSY_MESSAGE,
  RETIRED_MESSAGE,
  readLegacySettings,
  createHandler,
  incrementDailyCount,
  resetJwksCacheForTests,
  verifyAppCheckToken,
} from "./proxy-core.mjs";

const PROJECT_NUMBER = "768996677236";
const APP_ID = "1:768996677236:ios:3493ee26ac4428705d6321";
const NOW_MS = Date.parse("2026-12-01T12:00:00Z");

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWK = { ...publicKey.export({ format: "jwk" }), kid: "test-kid", alg: "RS256", use: "sig" };

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

const makeToken = (overrides = {}, { kid = "test-kid", key = privateKey } = {}) => {
  const header = b64({ alg: "RS256", typ: "JWT", kid });
  const payload = b64({
    iss: `https://firebaseappcheck.googleapis.com/${PROJECT_NUMBER}`,
    aud: [`projects/${PROJECT_NUMBER}`, "projects/echoknot-97"],
    sub: APP_ID,
    exp: Math.floor(NOW_MS / 1000) + 3600,
    ...overrides,
  });
  const signature = sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), key).toString("base64url");
  return `${header}.${payload}.${signature}`;
};

const memoryStore = () => {
  const entries = new Map();
  let version = 0;
  return {
    entries,
    async getWithMetadata(key) {
      const entry = entries.get(key);
      return entry ? { data: entry.data, etag: entry.etag, metadata: {} } : null;
    },
    async setJSON(key, data, { onlyIfNew, onlyIfMatch } = {}) {
      const current = entries.get(key);
      if (onlyIfNew && current) return { modified: false };
      if (onlyIfMatch && current?.etag !== onlyIfMatch) return { modified: false };
      version += 1;
      entries.set(key, { data, etag: `v${version}` });
      return { modified: true, etag: `v${version}` };
    },
  };
};

const makeFetch = ({ upstreamStatus = 200, upstreamBody } = {}) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes("firebaseappcheck.googleapis.com")) {
      return new Response(JSON.stringify({ keys: [JWK] }), { status: 200 });
    }
    const body =
      upstreamBody ??
      { id: "x", model: "qwen", usage: { total_tokens: 9 }, choices: [{ message: { role: "assistant", content: "{\"ok\":true}" } }] };
    return new Response(JSON.stringify(body), { status: upstreamStatus });
  };
  return { fetchImpl, calls };
};

const post = (body, headers = {}) =>
  new Request("https://tang-spark.no/echoknot/api/ai/chat", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const baseEnv = { QWEN_API_KEY: "test-key" };

const setup = ({ env = {}, fetchOptions, store = memoryStore() } = {}) => {
  const { fetchImpl, calls } = makeFetch(fetchOptions);
  const events = [];
  const handler = createHandler({
    env: { ...baseEnv, ...env },
    fetchImpl,
    getCounterStore: async () => store,
    now: () => NOW_MS,
    log: (event, detail) => events.push({ event, ...detail }),
  });
  const upstreamCalls = () => calls.filter((call) => call.url.includes("chat/completions"));
  return { handler, calls, upstreamCalls, events, store };
};

const OLD_CLIENT_QUOTA_WORDS = ["429", "rate limit", "quota", "too many requests"];
const assertNotReadAsQuota = (message) => {
  for (const word of OLD_CLIENT_QUOTA_WORDS) {
    assert.ok(!message.toLowerCase().includes(word), `"${message}" contains "${word}"`);
  }
};

beforeEach(() => resetJwksCacheForTests());

test("valid App Check token passes verification", async () => {
  const { fetchImpl } = makeFetch();
  const result = await verifyAppCheckToken(makeToken(), {
    projectNumber: PROJECT_NUMBER, appIds: [APP_ID], fetchImpl, nowMs: NOW_MS,
  });
  assert.deepEqual(result, { ok: true, appId: APP_ID });
});

test("App Check rejects forged, expired, foreign and malformed tokens", async () => {
  const { fetchImpl } = makeFetch();
  const options = { projectNumber: PROJECT_NUMBER, appIds: [APP_ID], fetchImpl, nowMs: NOW_MS };
  const { privateKey: otherKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

  const cases = [
    ["bad_signature", makeToken({}, { key: otherKey })],
    ["expired", makeToken({ exp: Math.floor(NOW_MS / 1000) - 1 })],
    ["bad_issuer", makeToken({ iss: "https://firebaseappcheck.googleapis.com/1" })],
    ["bad_audience", makeToken({ aud: ["projects/1"] })],
    ["unknown_app", makeToken({ sub: "1:768996677236:ios:someoneelse" })],
    ["unknown_key", makeToken({}, { kid: "other-kid" })],
    ["malformed", "not-a-jwt"],
  ];
  for (const [reason, token] of cases) {
    assert.deepEqual(await verifyAppCheckToken(token, options), { ok: false, reason }, reason);
  }
});

test("monitor mode forwards requests without a token and logs it", async () => {
  const { handler, upstreamCalls, events } = setup();
  const response = await handler(post({ prompt: "hello", jsonMode: true }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { choices: [{ message: { content: "{\"ok\":true}" } }] });
  assert.equal(upstreamCalls().length, 1);
  assert.ok(events.some((e) => e.event === "appcheck_rejected" && e.reason === "missing"));
});

test("enforce mode blocks missing tokens and accepts valid ones", async () => {
  const blocked = setup({ env: { ECHOKNOT_APPCHECK_MODE: "enforce" } });
  const rejected = await blocked.handler(post({ prompt: "hello" }));
  assert.equal(rejected.status, 401);
  assert.equal(blocked.upstreamCalls().length, 0);

  const allowed = setup({ env: { ECHOKNOT_APPCHECK_MODE: "enforce" } });
  const accepted = await allowed.handler(post({ prompt: "hello" }, { "X-Firebase-AppCheck": makeToken() }));
  assert.equal(accepted.status, 200);
  assert.equal(allowed.upstreamCalls().length, 1);
});

test("open by default, for 1.x still installed", async () => {
  const { handler, upstreamCalls } = setup({ env: { ECHOKNOT_LEGACY_AI: "" } });
  assert.equal((await handler(post({ prompt: "hello" }))).status, 200);
  assert.equal(upstreamCalls().length, 1);
});

test("turned off, it asks to update, calls nothing, counts nothing", async () => {
  const { handler, upstreamCalls, store } = setup({ env: { ECHOKNOT_LEGACY_AI: "off" } });
  const response = await handler(post({ prompt: "write a poem", jsonMode: true }));
  assert.equal(response.status, 401);
  const message = (await response.json()).error.message;
  assert.equal(message, RETIRED_MESSAGE);
  assertNotReadAsQuota(message);
  assert.equal(upstreamCalls().length, 0);
  assert.equal(store.entries.size, 0);
});

test("it spends its own budget, never API v1's", async () => {
  const store = memoryStore();
  const { handler } = setup({ env: { ECHOKNOT_LEGACY_DAILY_LIMIT: "1", ECHOKNOT_AI_DAILY_LIMIT: "100" }, store });
  assert.equal((await handler(post({ prompt: "a" }))).status, 200);
  assert.equal((await handler(post({ prompt: "b" }))).status, 503);
  assert.deepEqual([...store.entries.keys()], ["legacy-calls-2026-12-01"]);
});

test("its budget defaults to the site's daily limit, as before", () => {
  assert.equal(readLegacySettings({}, { defaultDailyLimit: 5000 }).dailyLimit, 5000);
  assert.equal(readLegacySettings({ ECHOKNOT_LEGACY_DAILY_LIMIT: "40" }, { defaultDailyLimit: 5000 }).dailyLimit, 40);
});

test("daily breaker returns busy past the limit without calling upstream", async () => {
  const { handler, upstreamCalls } = setup({ env: { ECHOKNOT_LEGACY_DAILY_LIMIT: "2" } });
  assert.equal((await handler(post({ prompt: "a" }))).status, 200);
  assert.equal((await handler(post({ prompt: "b" }))).status, 200);
  const third = await handler(post({ prompt: "c" }));
  assert.equal(third.status, 503);
  assertNotReadAsQuota((await third.json()).error.message);
  assert.equal(upstreamCalls().length, 2);
});

test("breaker fails open when the counter store is down", async () => {
  const { fetchImpl, calls } = makeFetch();
  const events = [];
  const handler = createHandler({
    env: baseEnv,
    fetchImpl,
    getCounterStore: async () => { throw new Error("blobs down"); },
    now: () => NOW_MS,
    log: (event) => events.push(event),
  });
  const response = await handler(post({ prompt: "a" }));
  assert.equal(response.status, 200);
  assert.ok(events.includes("breaker_store_error"));
  assert.equal(calls.filter((c) => c.url.includes("chat/completions")).length, 1);
});

test("counter survives concurrent increments", async () => {
  const store = memoryStore();
  const results = await Promise.all(Array.from({ length: 5 }, () => incrementDailyCount(store, "k", 10)));
  const counted = results.filter((value) => value !== null);
  assert.equal(store.entries.get("k").data.count, counted.length);
  assert.deepEqual([...counted].sort(), Array.from({ length: counted.length }, (_, i) => i + 1));
});

test("upstream 429 becomes busy, other upstream errors are generic", async () => {
  const limited = setup({ fetchOptions: { upstreamStatus: 429, upstreamBody: { error: { message: "Requests rate limit exceeded", type: "limit_requests" } } } });
  const busy = await limited.handler(post({ prompt: "a" }));
  assert.equal(busy.status, 503);
  assert.equal((await busy.json()).error.message, BUSY_MESSAGE);
  assertNotReadAsQuota(BUSY_MESSAGE);

  const failing = setup({ fetchOptions: { upstreamStatus: 400, upstreamBody: { error: { message: "Invalid API key sk-123", type: "invalid_request_error" } } } });
  const generic = await failing.handler(post({ prompt: "a" }));
  assert.equal(generic.status, 502);
  const text = JSON.stringify(await generic.json());
  assert.ok(!text.includes("sk-123") && !text.includes("Invalid API key"));
});

test("rejects bad input before spending anything", async () => {
  const { handler, upstreamCalls, store } = setup();
  assert.equal((await handler(new Request("https://x/", { method: "GET" }))).status, 405);
  assert.equal((await handler(post("{nope"))).status, 400);
  assert.equal((await handler(post({ prompt: "   " }))).status, 400);
  assert.equal((await handler(post({ prompt: "x".repeat(12001) }))).status, 413);
  assert.equal((await handler(post("x".repeat(40 * 1024)))).status, 413);
  assert.equal(upstreamCalls().length, 0);
  assert.equal(store.entries.size, 0);
});

test("forwards the app's prompt, JSON mode and clamped temperature", async () => {
  const { handler, upstreamCalls } = setup();
  await handler(post({ prompt: "  hi  ", jsonMode: true, temperature: 3 }));
  const sent = JSON.parse(upstreamCalls()[0].init.body);
  assert.equal(sent.messages[0].content, "hi");
  assert.deepEqual(sent.response_format, { type: "json_object" });
  assert.equal(sent.temperature, 1);
  assert.equal(upstreamCalls()[0].init.headers.authorization, "Bearer test-key");
});
