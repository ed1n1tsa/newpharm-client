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

export function checkSendRate(phone: string): {
  ok: boolean;
  retryAfterSec?: number;
  error?: string;
} {
  const now = Date.now();
  const rates = memoryStore().rates;
  const bucket = rates.get(phone) || { lastSentAt: 0, sentHour: [] };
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
  if (bucket.sentHour.length >= MAX_PER_HOUR) {
    return {
      ok: false,
      retryAfterSec: 3600,
      error: "Слишком много SMS на этот номер. Попробуйте позже.",
    };
  }
  return { ok: true };
}

export function markSent(phone: string) {
  const now = Date.now();
  const rates = memoryStore().rates;
  const bucket = rates.get(phone) || { lastSentAt: 0, sentHour: [] };
  bucket.lastSentAt = now;
  bucket.sentHour = bucket.sentHour.filter((t) => now - t < 60 * 60 * 1000);
  bucket.sentHour.push(now);
  rates.set(phone, bucket);
}

async function supabaseAdminModule() {
  return import("@/lib/supabase-admin");
}

export async function saveOtp(phone: string, code: string): Promise<OtpRecord> {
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
    const { error } = await sb.from("auth_otp_codes").upsert(
      {
        phone,
        code_hash: rec.codeHash,
        expires_at: new Date(rec.expiresAt).toISOString(),
        attempts: 0,
        created_at: new Date(rec.createdAt).toISOString(),
        consumed_at: null,
      },
      { onConflict: "phone" }
    );
    if (error) {
      if (!allowOtpMemoryFallback()) throw error;
      console.warn(
        "auth_otp_codes upsert failed, memory fallback:",
        error.message
      );
      memoryStore().otps.set(phone, rec);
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
      p_max_attempts: MAX_ATTEMPTS,
    });
    if (!error && data && typeof data === "object") {
      const row = data as { ok?: boolean; error?: string };
      if (row.ok) return { ok: true };
      return { ok: false, error: row.error || "Неверный код" };
    }

    const { data: row, error: selErr } = await sb
      .from("auth_otp_codes")
      .select("code_hash, expires_at, attempts, consumed_at")
      .eq("phone", phone)
      .maybeSingle();

    if (!selErr && row && !row.consumed_at) {
      if (Date.now() > new Date(row.expires_at).getTime()) {
        return { ok: false, error: "Код истёк. Запросите новый." };
      }
      if ((row.attempts ?? 0) >= MAX_ATTEMPTS) {
        return {
          ok: false,
          error: "Слишком много попыток. Запросите новый код.",
        };
      }
      const expected = Buffer.from(String(row.code_hash), "hex");
      const actual = Buffer.from(codeHash, "hex");
      const match =
        expected.length === actual.length &&
        timingSafeEqual(expected, actual);
      if (!match) {
        await sb
          .from("auth_otp_codes")
          .update({ attempts: (row.attempts ?? 0) + 1 })
          .eq("phone", phone);
        return { ok: false, error: "Неверный код" };
      }
      await sb
        .from("auth_otp_codes")
        .update({
          consumed_at: new Date().toISOString(),
          attempts: (row.attempts ?? 0) + 1,
        })
        .eq("phone", phone)
        .is("consumed_at", null);
      return { ok: true };
    }

    if (!allowOtpMemoryFallback()) {
      return { ok: false, error: "Код не найден. Запросите новый." };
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
