import { createHash } from "node:crypto";
import { Environment, SignedDataVerifier } from "@apple/app-store-server-library";
import { APPLE_ROOT_CA_G3_BASE64 } from "./apple-root-ca.mjs";

export const BUNDLE_ID = "com.tangspark.echoknot.ios";
export const APP_APPLE_ID = 6759283356;
// The Premium subscription group's plans. Must match the app's PremiumProducts.
export const PREMIUM_PRODUCT_IDS = new Set([
  "com.tangspark.echoknot.premium.monthly",
  "com.tangspark.echoknot.premium.yearly",
]);

const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_JWS_LENGTH = 16 * 1024;

const appleRoots = [Buffer.from(APPLE_ROOT_CA_G3_BASE64, "base64")];
const verifiers = [
  new SignedDataVerifier(appleRoots, false, Environment.PRODUCTION, BUNDLE_ID, APP_APPLE_ID),
  new SignedDataVerifier(appleRoots, false, Environment.SANDBOX, BUNDLE_ID),
];

const cache = new Map();

const decodeWith = (method) => async (jws) => {
  let lastError;
  for (const verifier of verifiers) {
    try {
      return await verifier[method](jws);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
};
const decodeTransaction = decodeWith("verifyAndDecodeTransaction");
const decodeRenewal = decodeWith("verifyAndDecodeRenewalInfo");

/**
 * Pure check of a decoded StoreKit 2 transaction against the Premium plans. A subscription
 * past its expiry still counts during Apple's billing grace period, which the decoded renewal
 * info for the same subscription shows.
 */
export const premiumFromTransaction = (transaction, nowMs, renewal = null) => {
  if (!transaction || transaction.bundleId !== BUNDLE_ID) return { premium: false, reason: "bundle" };
  if (!PREMIUM_PRODUCT_IDS.has(transaction.productId)) return { premium: false, reason: "product" };
  if (transaction.revocationDate) return { premium: false, reason: "revoked" };
  if (typeof transaction.expiresDate !== "number") return { premium: false, reason: "expired" };
  if (transaction.expiresDate > nowMs) return { premium: true, expiresAtMs: transaction.expiresDate };
  const grace = renewal?.gracePeriodExpiresDate;
  if (
    renewal &&
    renewal.originalTransactionId === transaction.originalTransactionId &&
    typeof grace === "number" &&
    grace > nowMs
  ) {
    return { premium: true, expiresAtMs: grace, grace: true };
  }
  return { premium: false, reason: "expired" };
};

const cachedDecode = async (jws, nowMs, decode) => {
  const key = createHash("sha256").update(jws).digest("hex");
  const cached = cache.get(key);
  if (cached && nowMs - cached.atMs < CACHE_TTL_MS) return cached.value;
  const value = await decode(jws);
  cache.set(key, { value, atMs: nowMs });
  if (cache.size > 2000) cache.delete(cache.keys().next().value);
  return value;
};

/**
 * Verifies a StoreKit 2 signed transaction (Transaction.jwsRepresentation) offline against
 * Apple's root CA and reports whether it grants Premium right now. `renewalJws`
 * (RenewalInfo.jwsRepresentation) is sent only during a billing grace period.
 */
export const verifyPremiumTransaction = async (jws, nowMs, renewalJws = null) => {
  if (typeof jws !== "string" || jws.length === 0 || jws.length > MAX_JWS_LENGTH) {
    return { premium: false, reason: "missing" };
  }
  let transaction;
  try {
    transaction = await cachedDecode(jws, nowMs, decodeTransaction);
  } catch {
    return { premium: false, reason: "unverified" };
  }
  let renewal = null;
  if (typeof renewalJws === "string" && renewalJws.length > 0 && renewalJws.length <= MAX_JWS_LENGTH) {
    try {
      renewal = await cachedDecode(renewalJws, nowMs, decodeRenewal);
    } catch {
      renewal = null;
    }
  }
  return premiumFromTransaction(transaction, nowMs, renewal);
};
