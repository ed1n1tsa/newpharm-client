/**
 * App OTP store against local Supabase. No SMS provider is contacted.
 * Run: node --conditions=react-server --import tsx scripts/test-otp-app.mjs
 */
import { readFileSync } from "node:fs";

function loadEnv(path) {
  const text = readFileSync(path, "utf8");
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const i = trimmed.indexOf("=");
    const key = trimmed.slice(0, i);
    process.env[key] = trimmed.slice(i + 1);
  }
}

loadEnv(new URL("../.env.local", import.meta.url));
process.env.NODE_ENV = "development";
process.env.OTP_ALLOW_MEMORY = "0";
process.env.VERCEL_ENV = "";
if (process.env.NEXT_PUBLIC_SUPABASE_URL !== "http://127.0.0.1:54321") {
  throw new Error("Refusing non-local Supabase");
}
if (process.env.MOBIZON_API_KEY?.trim()) {
  throw new Error("Refusing: Mobizon key is set");
}

const { createClient } = await import("@supabase/supabase-js");
const { saveOtp, verifyOtp, checkPersistentSendRate } = await import(
  "../lib/otp-store.ts"
);

const admin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE,
  { auth: { persistSession: false } }
);
const phone = "+77008880001";

async function backdate() {
  const past = new Date(Date.now() - 2 * 60 * 1000).toISOString();
  const { error } = await admin
    .from("auth_otp_codes")
    .update({ last_sent_at: past })
    .eq("phone", phone);
  if (error) throw error;
}

await admin.from("auth_otp_codes").delete().eq("phone", phone);
await admin.from("auth_otp_rate_limits").delete().like("bucket", `%${phone}%`);

await saveOtp(phone, "1111");
const row = await admin
  .from("auth_otp_codes")
  .select("expires_at")
  .eq("phone", phone)
  .single();
if (row.error) throw row.error;
const ttl = new Date(row.data.expires_at).getTime() - Date.now();
if (ttl < 4 * 60 * 1000 || ttl > 5 * 60 * 1000 + 5000) {
  throw new Error("OTP TTL out of range ms=" + ttl);
}
console.log("PASS: app OTP TTL is 5 minutes");

const again = await verifyOtp(phone, "1111");
if (!again.ok) throw new Error("first verify failed " + again.error);
const second = await verifyOtp(phone, "1111");
if (second.ok) throw new Error("OTP was not one-time");
console.log("PASS: app OTP verify is one-time");

await saveOtp(phone, "2222");
for (let i = 0; i < 5; i++) {
  const bad = await verifyOtp(phone, "0000");
  if (bad.ok) throw new Error("wrong code accepted");
}
const locked = await verifyOtp(phone, "2222");
if (locked.ok) throw new Error("locked code accepted");
await saveOtp(phone, "3333");
const bypass = await verifyOtp(phone, "3333");
if (bypass.ok) throw new Error("resend reset attempts before expiry");
console.log("PASS: resend does not reset attempts before expiry");

await admin
  .from("auth_otp_codes")
  .update({ expires_at: new Date(Date.now() - 1000).toISOString() })
  .eq("phone", phone);
await saveOtp(phone, "4444");
const after = await verifyOtp(phone, "4444");
if (!after.ok) throw new Error("code after expiry rejected: " + after.error);
console.log("PASS: attempts reset after lockout expiry");

await saveOtp(phone, "5555");
const cool = await checkPersistentSendRate(phone, "203.0.113.10");
if (cool.ok) throw new Error("cooldown did not block immediate resend");
await admin.from("auth_otp_rate_limits").delete().like("bucket", `%${phone}%`);
await admin.from("auth_otp_rate_limits").delete().eq("bucket", "ip:203.0.113.10");
let allowed = 0;
for (let i = 0; i < 6; i++) {
  await backdate();
  const rate = await checkPersistentSendRate(phone, "203.0.113.10");
  if (rate.ok) allowed += 1;
  else break;
}
if (allowed !== 5) throw new Error("expected 5 hourly sends, got " + allowed);
console.log("PASS: cooldown and hourly phone cap");

const parallelPhone = "+77008880077";
await admin.from("auth_otp_codes").delete().eq("phone", parallelPhone);
await admin
  .from("auth_otp_rate_limits")
  .delete()
  .like("bucket", `%${parallelPhone}%`);
await admin.from("auth_otp_rate_limits").delete().eq("bucket", "ip:203.0.113.77");
const burst = await Promise.all(
  Array.from({ length: 8 }, () =>
    checkPersistentSendRate(parallelPhone, "203.0.113.77")
  )
);
const parallelOk = burst.filter((r) => r.ok).length;
if (parallelOk !== 1) {
  throw new Error("parallel first send bypassed cooldown: " + parallelOk);
}
console.log("PASS: parallel first send allows one cooldown winner");

const raceBucket = "race-" + Date.now();
const race = await Promise.all(
  Array.from({ length: 10 }, () =>
    admin.rpc("check_auth_otp_rate", {
      p_bucket: raceBucket,
      p_max: 3,
      p_window_seconds: 3600,
    })
  )
);
const raceOk = race.filter((r) => r.data?.ok === true).length;
if (raceOk !== 3) {
  throw new Error(
    "parallel first-key rate limit bypassed: " +
      raceOk +
      " " +
      JSON.stringify(race.map((r) => r.error?.message || r.data))
  );
}
const raceRow = await admin
  .from("auth_otp_rate_limits")
  .select("count")
  .eq("bucket", raceBucket)
  .single();
if (raceRow.data?.count !== 3) {
  throw new Error("rate counter is " + raceRow.data?.count + ", expected 3");
}
console.log("PASS: new bucket caps parallel increments at max");

process.env.NODE_ENV = "production";
process.env.MOBIZON_MOCK = "1";
const { isMobizonMock } = await import("../lib/mobizon.ts");
if (isMobizonMock()) throw new Error("MOBIZON_MOCK allowed when NODE_ENV=production");
process.env.NODE_ENV = "development";
process.env.VERCEL_ENV = "";
if (!isMobizonMock()) throw new Error("MOBIZON_MOCK refused in local development");
console.log("PASS: mock OTP is refused in production runtime");

await admin.from("auth_otp_codes").delete().eq("phone", phone);
await admin.from("auth_otp_codes").delete().eq("phone", parallelPhone);
await admin.from("auth_otp_rate_limits").delete().like("bucket", `%${phone}%`);
await admin
  .from("auth_otp_rate_limits")
  .delete()
  .like("bucket", `%${parallelPhone}%`);
await admin.from("auth_otp_rate_limits").delete().eq("bucket", raceBucket);
await admin.from("auth_otp_rate_limits").delete().eq("bucket", "ip:203.0.113.10");
await admin.from("auth_otp_rate_limits").delete().eq("bucket", "ip:203.0.113.77");
console.log("OTP APP OK");
