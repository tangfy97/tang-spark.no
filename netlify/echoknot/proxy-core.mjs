// Legacy endpoint for app 1.3 and earlier, which build prompts on the device and send no App
// Check token or sign-in, so anyone could use it as a free model. Newer builds use api-v1.mjs.
//
// Open while 1.x is installed (2.0 reached the App Store on 2 December 2026). It spends its own
// daily budget (ECHOKNOT_LEGACY_DAILY_LIMIT, default the same as ECHOKNOT_AI_DAILY_LIMIT), apart
// from API v1's, so traffic here can never use up the current app's AI.
// ECHOKNOT_LEGACY_AI=off closes it: 1.x then shows "Update Echoknot".
import {
  BUSY_MESSAGE,
  busyResponse,
  callQwen,
  checkAppCheck,
  configuredValue,
  errorResponse,
  incrementDailyCount,
  json,
  readSettings,
  takeGlobalBudget,
} from "./shared.mjs";
import { verifyAppCheckToken } from "./identity.mjs";
import { resetJwksCacheForTests } from "./jwt.mjs";

export { BUSY_MESSAGE, busyResponse, incrementDailyCount, resetJwksCacheForTests, verifyAppCheckToken };

const MAX_BODY_BYTES = 32 * 1024;
export const RETIRED_MESSAGE = "This app version can no longer use AI. Update Echoknot.";

export const readLegacySettings = (env, { defaultDailyLimit } = {}) => {
  const parsedLimit = Number.parseInt(configuredValue(env, "ECHOKNOT_LEGACY_DAILY_LIMIT") ?? "", 10);
  return {
    open: configuredValue(env, "ECHOKNOT_LEGACY_AI")?.toLowerCase() !== "off",
    dailyLimit: Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : defaultDailyLimit,
  };
};
const MAX_PROMPT_CHARS = 12000;

export const validateRequestBody = (body) => {
  if (!body || typeof body !== "object") {
    return { ok: false, status: 400, message: "Request body must be a JSON object." };
  }
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt) return { ok: false, status: 400, message: "Missing prompt." };
  if (prompt.length > MAX_PROMPT_CHARS) return { ok: false, status: 413, message: "Prompt is too large." };
  const jsonMode = body.jsonMode === true;
  const rawTemperature = typeof body.temperature === "number" ? body.temperature : 0.4;
  const temperature = Math.min(1.0, Math.max(0, rawTemperature));
  return { ok: true, prompt, jsonMode, temperature };
};

export const createHandler = ({ env, fetchImpl, getCounterStore, now = Date.now, log = () => {} }) => {
  const settings = readSettings(env);
  const legacy = readLegacySettings(env, { defaultDailyLimit: settings.dailyLimit });

  return async (req) => {
    if (req.method !== "POST") return errorResponse(405, "method_not_allowed", "Use POST.");
    // The same answer enforced App Check gives; app 1.3 shows it as is.
    if (!legacy.open) return errorResponse(401, "unauthorized", RETIRED_MESSAGE);

    const declaredLength = Number(req.headers.get("content-length") ?? 0);
    if (declaredLength > MAX_BODY_BYTES) return errorResponse(413, "invalid_request", "Request is too large.");
    const rawBody = await req.text();
    if (Buffer.byteLength(rawBody) > MAX_BODY_BYTES) return errorResponse(413, "invalid_request", "Request is too large.");

    let body;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return errorResponse(400, "invalid_json", "Request body must be valid JSON.");
    }
    const request = validateRequestBody(body);
    if (!request.ok) return errorResponse(request.status, "invalid_request", request.message);

    const nowMs = now();
    const appCheckFailure = await checkAppCheck(req, settings, { fetchImpl, nowMs, log });
    if (appCheckFailure) return appCheckFailure;

    let store;
    try {
      store = await getCounterStore();
    } catch (error) {
      log("breaker_store_error", { message: error instanceof Error ? error.message : String(error) });
    }
    if (store) {
      const breaker = await takeGlobalBudget(store, settings, { nowMs, log, budget: "legacy-calls", dailyLimit: legacy.dailyLimit });
      if (breaker) return breaker;
    }

    const upstream = await callQwen({ env, fetchImpl, ...request, log });
    if (!upstream.ok) {
      if (upstream.busy) return busyResponse();
      if (upstream.status === 500) return errorResponse(500, "misconfigured", "AI is unavailable right now. Try again later.");
      return errorResponse(502, "upstream", "AI is unavailable right now. Try again later.");
    }
    // Only what the app reads: choices[0].message.content.
    return json(200, { choices: [{ message: { content: upstream.content } }] });
  };
};
