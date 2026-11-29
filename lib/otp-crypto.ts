import { createHash, randomInt } from "crypto";

export const OTP_TTL_MS = 5 * 60 * 1000;

export function isProductionRuntime(): boolean {
  const vercel = process.env.VERCEL_ENV?.trim().toLowerCase();
  if (vercel === "production") return true;
  return process.env.NODE_ENV === "production";
}

/**
 * Memory OTP store is forbidden in Production (VERCEL_ENV/NODE_ENV).
 * Allowed only for local/unit tests via OTP_ALLOW_MEMORY=1 when not production.
 */
export function allowOtpMemoryFallback(): boolean {
  if (isProductionRuntime()) return false;
  const v = process.env.OTP_ALLOW_MEMORY?.trim().toLowerCase();
  return (
    v === "1" ||
    v === "true" ||
    v === "yes" ||
    process.env.NODE_ENV === "test"
  );
}

export function requireOtpPepper(): string {
  const pepper = process.env.OTP_PEPPER?.trim();
  if (!pepper) {
    if (allowOtpMemoryFallback()) return "newpharm-otp-dev";
    throw new Error("OTP_PEPPER is required outside local test memory mode");
  }
  return pepper;
}

export function hashOtp(phone: string, code: string): string {
  return createHash("sha256")
    .update(`${phone}|${code}|${requireOtpPepper()}`)
    .digest("hex");
}

export function generateOtpCode(): string {
  return String(randomInt(0, 10000)).padStart(4, "0");
}

export const OTP_TTL_SECONDS = Math.floor(OTP_TTL_MS / 1000);
