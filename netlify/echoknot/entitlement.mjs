import { createHash } from "node:crypto";
import { Environment, SignedDataVerifier } from "@apple/app-store-server-library";
import { APPLE_ROOT_CA_G3_BASE64 } from "./apple-root-ca.mjs";

export const BUNDLE_ID = "com.tangspark.echoknot.ios";
export const APP_APPLE_ID = 6759283356;
export const PREMIUM_PRODUCT_ID = "com.tangspark.echoknot.premium.monthly";

const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_JWS_LENGTH = 16 * 1024;

const appleRoots = [Buffer.from(APPLE_ROOT_CA_G3_BASE64, "base64")];
const verifiers = [
  new SignedDataVerifier(appleRoots, false, Environment.PRODUCTION, BUNDLE_ID, APP_APPLE_ID),
  new SignedDataVerifier(appleRoots, false, Environment.SANDBOX, BUNDLE_ID),
];

const cache = new Map();

const decode = async (jws) => {
  let lastError;
  for (const verifier of verifiers) {
    try {
      return await verifier.verifyAndDecodeTransaction(jws);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
};

/** Pure check of a decoded StoreKit 2 transaction against the Premium product. */
export const premiumFromTransaction = (transaction, nowMs) => {
  if (!transaction || transaction.bundleId !== BUNDLE_ID) return { premium: false, reason: "bundle" };
  if (transaction.productId !== PREMIUM_PRODUCT_ID) return { premium: false, reason: "product" };
  if (transaction.revocationDate) return { premium: false, reason: "revoked" };
  if (typeof transaction.expiresDate !== "number" || transaction.expiresDate <= nowMs) {
    return { premium: false, reason: "expired" };
  }
  return { premium: true, expiresAtMs: transaction.expiresDate };
};

/**
 * Verifies a StoreKit 2 signed transaction (Transaction.jwsRepresentation) offline against
 * Apple's root CA and reports whether it grants Premium right now.
 */
export const verifyPremiumTransaction = async (jws, nowMs) => {
  if (typeof jws !== "string" || jws.length === 0 || jws.length > MAX_JWS_LENGTH) {
    return { premium: false, reason: "missing" };
  }
  const key = createHash("sha256").update(jws).digest("hex");
  const cached = cache.get(key);
  let transaction;
  if (cached && nowMs - cached.atMs < CACHE_TTL_MS) {
    transaction = cached.transaction;
  } else {
    try {
      transaction = await decode(jws);
    } catch {
      return { premium: false, reason: "unverified" };
    }
    cache.set(key, { transaction, atMs: nowMs });
    if (cache.size > 2000) cache.delete(cache.keys().next().value);
  }
  return premiumFromTransaction(transaction, nowMs);
};
