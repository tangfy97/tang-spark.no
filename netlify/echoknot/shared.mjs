import { FIREBASE_PROJECT_NUMBER, IOS_APP_ID, verifyAppCheckToken } from "./identity.mjs";

// Shipped app builds (1.3 and earlier) treat any error message containing "429", "rate limit",
// "quota" or "too many requests" as a quota error and pause AI. Every "try again later"
// response uses BUSY_MESSAGE, which avoids those words.
export const BUSY_MESSAGE = "AI is busy right now. Try again in a minute.";

const DEFAULT_DAILY_LIMIT = 5000;
// Natural-voice readings that weren't cached, across all users: at most a few dollars a day.
const DEFAULT_SPEECH_DAILY_LIMIT = 1000;
const UPSTREAM_TIMEOUT_MS = 50_000;
const DEFAULT_QWEN_ENDPOINT =
  "https://ws-55tuc4alo2zjtslm.eu-central-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions";

export const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

/** `type` is what app 1.3 reads; `code` is what the v1 client reads. */
export const errorResponse = (status, code, message, extra = {}) =>
  json(status, { error: { type: code, code, message }, ...extra });

export const busyResponse = () => errorResponse(503, "busy", BUSY_MESSAGE);

export const configuredValue = (env, ...keys) => {
  for (const key of keys) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  return undefined;
};

const validatedHTTPURL = (raw) => {
  try {
    const url = new URL(raw);
    if (!["https:", "http:"].includes(url.protocol) || !url.host) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
};

export const resolveQwenEndpoint = (env) => {
  const fullOverride = configuredValue(env, "QWEN_CHAT_COMPLETIONS_URL");
  if (fullOverride) return validatedHTTPURL(fullOverride);
  const baseURL = configuredValue(env, "QWEN_BASE_URL");
  if (!baseURL) return DEFAULT_QWEN_ENDPOINT;
  const normalizedBase = baseURL.endsWith("/") ? baseURL.slice(0, -1) : baseURL;
  const endpoint = normalizedBase.endsWith("/chat/completions") ? normalizedBase : `${normalizedBase}/chat/completions`;
  return validatedHTTPURL(endpoint);
};

export const readSettings = (env) => {
  const parsedLimit = Number.parseInt(configuredValue(env, "ECHOKNOT_AI_DAILY_LIMIT") ?? "", 10);
  const parsedSpeechLimit = Number.parseInt(configuredValue(env, "ECHOKNOT_SPEECH_DAILY_LIMIT") ?? "", 10);
  return {
    appCheckMode: (configuredValue(env, "ECHOKNOT_APPCHECK_MODE") ?? "monitor").toLowerCase(),
    projectNumber: configuredValue(env, "ECHOKNOT_FIREBASE_PROJECT_NUMBER") ?? FIREBASE_PROJECT_NUMBER,
    appIds: (configuredValue(env, "ECHOKNOT_APPCHECK_APP_IDS") ?? IOS_APP_ID)
      .split(",").map((id) => id.trim()).filter(Boolean),
    dailyLimit: Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : DEFAULT_DAILY_LIMIT,
    speechDailyLimit: Number.isFinite(parsedSpeechLimit) && parsedSpeechLimit > 0 ? parsedSpeechLimit : DEFAULT_SPEECH_DAILY_LIMIT,
  };
};

/** Returns a Response to send back when the request must stop here, otherwise null. */
export const checkAppCheck = async (req, settings, { fetchImpl, nowMs, log }) => {
  if (settings.appCheckMode === "off") return null;
  const token = req.headers.get("x-firebase-appcheck");
  let result;
  try {
    result = token
      ? await verifyAppCheckToken(token, { projectNumber: settings.projectNumber, appIds: settings.appIds, fetchImpl, nowMs })
      : { ok: false, reason: "missing" };
  } catch (error) {
    result = { ok: false, reason: "verify_error" };
    log("appcheck_verify_error", { message: error instanceof Error ? error.message : String(error) });
  }
  if (result.ok) return null;
  log("appcheck_rejected", { reason: result.reason, mode: settings.appCheckMode });
  if (settings.appCheckMode === "enforce") {
    return errorResponse(401, "unauthorized", "This app version can no longer use AI. Update Echoknot.");
  }
  return null;
};

/**
 * Adds one to today's global call count with compare-and-swap writes.
 * Returns the new count, or null when the write kept losing to concurrent writers.
 */
export const incrementDailyCount = async (store, key, attempts = 5) => {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const existing = await store.getWithMetadata(key, { type: "json", consistency: "strong" });
    if (!existing) {
      const created = await store.setJSON(key, { count: 1 }, { onlyIfNew: true });
      if (created.modified) return 1;
      continue;
    }
    const next = (Number(existing.data?.count) || 0) + 1;
    const updated = await store.setJSON(key, { count: next }, { onlyIfMatch: existing.etag });
    if (updated.modified) return next;
  }
  return null;
};

/**
 * Global daily breaker across all users. Returns a busy Response when open, otherwise null.
 * `budget` names a separate count with its own limit, so one caller can't spend another's.
 */
export const takeGlobalBudget = async (store, settings, { nowMs, log, budget = "calls", dailyLimit = settings.dailyLimit }) => {
  try {
    const count = await incrementDailyCount(store, `${budget}-${new Date(nowMs).toISOString().slice(0, 10)}`);
    if (count === null) {
      log("breaker_contention");
      return busyResponse();
    }
    if (count > dailyLimit) {
      log("breaker_open", { budget, count, dailyLimit });
      return busyResponse();
    }
  } catch (error) {
    // Counter storage being down should not take the app's AI down with it.
    log("breaker_store_error", { message: error instanceof Error ? error.message : String(error) });
  }
  return null;
};

/**
 * One chat completion. Returns { ok: true, content } or { ok: false, busy, status }.
 */
export const callQwen = async ({ env, fetchImpl, prompt, jsonMode, temperature, log }) => {
  const apiKey = configuredValue(env, "QWEN_API_KEY", "DASHSCOPE_API_KEY");
  const endpoint = resolveQwenEndpoint(env);
  if (!apiKey || !endpoint) {
    log("misconfigured", { hasKey: Boolean(apiKey), hasEndpoint: Boolean(endpoint) });
    return { ok: false, busy: false, status: 500 };
  }

  let upstream;
  try {
    upstream = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: configuredValue(env, "QWEN_MODEL") ?? "qwen3.5-plus",
        messages: [{ role: "user", content: prompt }],
        temperature,
        response_format: jsonMode ? { type: "json_object" } : undefined,
        enable_thinking: false,
      }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (error) {
    log("upstream_fetch_failed", { message: error instanceof Error ? error.message : String(error) });
    return { ok: false, busy: false, status: 502 };
  }

  const body = await upstream.text();
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    payload = undefined;
  }

  if (!upstream.ok) {
    log("upstream_error", { status: upstream.status, type: payload?.error?.type ?? payload?.code });
    return { ok: false, busy: upstream.status === 429, status: 502 };
  }
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== "string") {
    log("upstream_unexpected_shape", { status: upstream.status });
    return { ok: false, busy: false, status: 502 };
  }
  return { ok: true, content };
};
