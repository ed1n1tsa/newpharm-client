import { timingSafeEqual } from "crypto";
import {
  OTP_TTL_MS,
  OTP_TTL_SECONDS,
  allowOtpMemoryFallback,
  generateOtpCode,
  hashOtp,
  requireOtpPepper,
} from "@/lib/otp-crypto";

export type OtpRecord = {
  phone: string;
  codeHash: string;
  expiresAt: number;
  attempts: number;
  createdAt: number;
};

type RateBucket = {
  lastSentAt: number;
  sentHour: number[];
};

const MAX_ATTEMPTS = 5;
const MIN_RESEND_MS = 60 * 1000;
const MAX_PER_HOUR = 5;
const MAX_PER_IP_HOUR = 20;

type StoreShape = {
  otps: Map<string, OtpRecord>;
  rates: Map<string, RateBucket>;
};

function memoryStore(): StoreShape {
  const g = globalThis as unknown as { __npOtpStore?: StoreShape };
  if (!g.__npOtpStore) {
    g.__npOtpStore = { otps: new Map(), rates: new Map() };
  }
  return g.__npOtpStore;
}

export {
  generateOtpCode,
  hashOtp,
  requireOtpPepper,
  OTP_TTL_SECONDS,
  OTP_TTL_MS,
};

function memoryCheckSendRate(key: string): {
  ok: boolean;
  retryAfterSec?: number;
  error?: string;
} {
  const now = Date.now();
  const rates = memoryStore().rates;
  const bucket = rates.get(key) || { lastSentAt: 0, sentHour: [] };
  bucket.sentHour = bucket.sentHour.filter((t) => now - t < 60 * 60 * 1000);

  if (bucket.lastSentAt && now - bucket.lastSentAt < MIN_RESEND_MS) {
    const retryAfterSec = Math.ceil(
      (MIN_RESEND_MS - (now - bucket.lastSentAt)) / 1000
    );
    return {
      ok: false,
      retryAfterSec,
      error: `Подождите ${retryAfterSec} сек. перед повторной отправкой`,
    };
  }
  const max = key.startsWith("ip:") ? MAX_PER_IP_HOUR : MAX_PER_HOUR;
  if (bucket.sentHour.length >= max) {
    return {
      ok: false,
      retryAfterSec: 3600,
      error: "Слишком много SMS. Попробуйте позже.",
    };
  }
  return { ok: true };
}

export function checkSendRate(phone: string): {
  ok: boolean;
  retryAfterSec?: number;
  error?: string;
} {
  return memoryCheckSendRate(`phone:${phone}`);
}

export function checkIpSendRate(ip: string): {
  ok: boolean;
  retryAfterSec?: number;
  error?: string;
} {
  return memoryCheckSendRate(`ip:${ip || "unknown"}`);
}

export function markSent(phone: string, ip?: string) {
  const now = Date.now();
  const rates = memoryStore().rates;
  for (const key of [`phone:${phone}`, ip ? `ip:${ip}` : null].filter(
    Boolean
  ) as string[]) {
    const bucket = rates.get(key) || { lastSentAt: 0, sentHour: [] };
    bucket.lastSentAt = now;
    bucket.sentHour = bucket.sentHour.filter((t) => now - t < 60 * 60 * 1000);
    bucket.sentHour.push(now);
    rates.set(key, bucket);
  }
}

async function supabaseAdminModule() {
  return import("@/lib/supabase-admin");
}

/** Persistent rate limit (phone + IP). Falls back to memory only when allowed. */
export async function checkPersistentSendRate(
  phone: string,
  ip?: string
): Promise<{ ok: boolean; retryAfterSec?: number; error?: string }> {
  const { isSupabaseAdminConfigured, getSupabaseAdmin } =
    await supabaseAdminModule();

  if (isSupabaseAdminConfigured()) {
    const sb = getSupabaseAdmin();
    // Cooldown via last_sent_at on auth_otp_codes
    const { data: existing } = await sb
      .from("auth_otp_codes")
      .select("last_sent_at, attempts, max_attempts")
      .eq("phone", phone)
      .maybeSingle();
    if (existing?.last_sent_at) {
      const elapsed =
        Date.now() - new Date(existing.last_sent_at).getTime();
      if (elapsed < MIN_RESEND_MS) {
        const retryAfterSec = Math.ceil((MIN_RESEND_MS - elapsed) / 1000);
        return {
          ok: false,
          retryAfterSec,
          error: `Подождите ${retryAfterSec} сек. перед повторной отправкой`,
        };
      }
    }

    const phoneRate = await sb.rpc("check_auth_otp_rate", {
      p_bucket: `phone:${phone}`,
      p_max: MAX_PER_HOUR,
      p_window_seconds: 3600,
    });
    if (!phoneRate.error && phoneRate.data?.ok === false) {
      return {
        ok: false,
        retryAfterSec: phoneRate.data.retry_after_sec || 3600,
        error: "Слишком много SMS на этот номер. Попробуйте позже.",
      };
    }

    if (ip) {
      const ipRate = await sb.rpc("check_auth_otp_rate", {
        p_bucket: `ip:${ip}`,
        p_max: MAX_PER_IP_HOUR,
        p_window_seconds: 3600,
      });
      if (!ipRate.error && ipRate.data?.ok === false) {
        return {
          ok: false,
          retryAfterSec: ipRate.data.retry_after_sec || 3600,
          error: "Слишком много запросов с этого IP. Попробуйте позже.",
        };
      }
    }

    if (!phoneRate.error) return { ok: true };
    if (!allowOtpMemoryFallback()) {
      throw phoneRate.error;
    }
  } else if (!allowOtpMemoryFallback()) {
    throw new Error("OTP persistent store unavailable");
  }

  const phoneCheck = checkSendRate(phone);
  if (!phoneCheck.ok) return phoneCheck;
  if (ip) {
    const ipCheck = checkIpSendRate(ip);
    if (!ipCheck.ok) return ipCheck;
  }
  return { ok: true };
}

export async function saveOtp(phone: string, code: string): Promise<OtpRecord> {
  // Never log the plaintext code.
  const rec: OtpRecord = {
    phone,
    codeHash: hashOtp(phone, code),
    expiresAt: Date.now() + OTP_TTL_MS,
    attempts: 0,
    createdAt: Date.now(),
  };

  const { isSupabaseAdminConfigured, getSupabaseAdmin } =
    await supabaseAdminModule();

  if (isSupabaseAdminConfigured()) {
    const sb = getSupabaseAdmin();
    const { error } = await sb.rpc("upsert_auth_otp", {
      p_phone: phone,
      p_code_hash: rec.codeHash,
      p_expires_at: new Date(rec.expiresAt).toISOString(),
      p_max_attempts: MAX_ATTEMPTS,
    });
    if (error) {
      // Fallback path without RPC
      const { data: prev } = await sb
        .from("auth_otp_codes")
        .select("attempts")
        .eq("phone", phone)
        .maybeSingle();
      const { error: upErr } = await sb.from("auth_otp_codes").upsert(
        {
          phone,
          code_hash: rec.codeHash,
          expires_at: new Date(rec.expiresAt).toISOString(),
          attempts: prev?.attempts ?? 0,
          max_attempts: MAX_ATTEMPTS,
          last_sent_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "phone" }
      );
      if (upErr) {
        if (!allowOtpMemoryFallback()) throw upErr;
        console.warn(
          "auth_otp_codes upsert failed, memory fallback:",
          upErr.message
        );
        memoryStore().otps.set(phone, rec);
      }
    }
    try {
      await sb.rpc("cleanup_expired_auth_otp");
    } catch {
      /* best-effort */
    }
    return rec;
  }

  if (!allowOtpMemoryFallback()) {
    throw new Error("OTP persistent store unavailable (configure Supabase)");
  }
  memoryStore().otps.set(phone, rec);
  return rec;
}

export async function verifyOtp(
  phone: string,
  code: string
): Promise<{ ok: boolean; error?: string }> {
  const codeHash = hashOtp(phone, code.trim());
  const { isSupabaseAdminConfigured, getSupabaseAdmin } =
    await supabaseAdminModule();

  if (isSupabaseAdminConfigured()) {
    const sb = getSupabaseAdmin();
    const { data, error } = await sb.rpc("consume_auth_otp", {
      p_phone: phone,
      p_code_hash: codeHash,
    });
    if (!error && data && typeof data === "object") {
      const row = data as { ok?: boolean; error?: string };
      if (row.ok) return { ok: true };
      return { ok: false, error: row.error || "Неверный код" };
    }

    if (!allowOtpMemoryFallback()) {
      return {
        ok: false,
        error: error?.message || "Код не найден. Запросите новый.",
      };
    }
  } else if (!allowOtpMemoryFallback()) {
    return { ok: false, error: "OTP persistent store unavailable" };
  }

  const rec = memoryStore().otps.get(phone);
  if (!rec) return { ok: false, error: "Код не найден. Запросите новый." };
  if (Date.now() > rec.expiresAt) {
    memoryStore().otps.delete(phone);
    return { ok: false, error: "Код истёк. Запросите новый." };
  }
  if (rec.attempts >= MAX_ATTEMPTS) {
    memoryStore().otps.delete(phone);
    return {
      ok: false,
      error: "Слишком много попыток. Запросите новый код.",
    };
  }
  rec.attempts += 1;
  const expected = Buffer.from(rec.codeHash, "hex");
  const actual = Buffer.from(codeHash, "hex");
  const match =
    expected.length === actual.length && timingSafeEqual(expected, actual);
  if (!match) {
    memoryStore().otps.set(phone, rec);
    return { ok: false, error: "Неверный код" };
  }
  memoryStore().otps.delete(phone);
  return { ok: true };
}
