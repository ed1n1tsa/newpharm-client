/**
 * Edge-compatible CMS session verification for middleware (Web Crypto).
 * Must stay in sync with lib/cms-auth.ts HMAC format: user.exp.sigHex
 */

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function cmsEdgeSecret(): string | null {
  const secret =
    process.env.CMS_SESSION_SECRET?.trim() ||
    process.env.CMS_ADMIN_PASSWORD?.trim() ||
    "";
  return secret || null;
}

export async function verifyCmsSessionEdge(
  token: string | undefined | null
): Promise<boolean> {
  if (!token) return false;
  const secret = cmsEdgeSecret();
  if (!secret) return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [user, expStr, sig] = parts;
  const exp = Number(expStr);
  if (!user || !exp || Date.now() > exp) return false;
  const payload = `${user}.${exp}`;
  const expected = await hmacSha256Hex(secret, payload);
  return timingSafeEqualHex(sig, expected);
}
