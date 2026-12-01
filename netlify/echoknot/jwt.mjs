import { createPublicKey, verify as verifySignature } from "node:crypto";

const JWKS_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const jwksCache = new Map();

export const resetJwksCacheForTests = () => jwksCache.clear();

const decodeSegment = (segment) => JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));

const loadJwks = async (url, fetchImpl, nowMs, { force = false } = {}) => {
  const cached = jwksCache.get(url);
  if (!force && cached && nowMs - cached.fetchedAtMs < JWKS_MAX_AGE_MS) return cached.keys;
  const response = await fetchImpl(url);
  if (!response.ok) throw new Error(`JWKS fetch failed (${response.status})`);
  const body = await response.json();
  if (!Array.isArray(body?.keys)) throw new Error("JWKS response has no keys");
  jwksCache.set(url, { keys: body.keys, fetchedAtMs: nowMs });
  return body.keys;
};

/**
 * Verifies an RS256 JWT against a JWKS URL and returns its payload.
 * Claim checks are the caller's job.
 * @returns {Promise<{ ok: true, payload: object } | { ok: false, reason: string }>}
 */
export const verifyRs256Jwt = async (token, { jwksUrl, fetchImpl, nowMs }) => {
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 3) return { ok: false, reason: "malformed" };

  let header;
  let payload;
  try {
    header = decodeSegment(parts[0]);
    payload = decodeSegment(parts[1]);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (header.alg !== "RS256" || !header.kid) return { ok: false, reason: "bad_header" };

  let keys = await loadJwks(jwksUrl, fetchImpl, nowMs);
  let jwk = keys.find((key) => key.kid === header.kid);
  if (!jwk) {
    keys = await loadJwks(jwksUrl, fetchImpl, nowMs, { force: true });
    jwk = keys.find((key) => key.kid === header.kid);
  }
  if (!jwk) return { ok: false, reason: "unknown_key" };

  const signatureValid = verifySignature(
    "RSA-SHA256",
    Buffer.from(`${parts[0]}.${parts[1]}`),
    createPublicKey({ key: jwk, format: "jwk" }),
    Buffer.from(parts[2], "base64url"),
  );
  if (!signatureValid) return { ok: false, reason: "bad_signature" };
  if (typeof payload.exp !== "number" || payload.exp * 1000 <= nowMs) return { ok: false, reason: "expired" };

  return { ok: true, payload };
};
