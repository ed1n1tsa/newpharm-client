import { cookies } from "next/headers";
import crypto from "crypto";

export const CMS_COOKIE = "np_cms_admin";

function requireSecret(): string {
  const secret =
    process.env.CMS_ADMIN_PASSWORD?.trim() ||
    process.env.CMS_SESSION_SECRET?.trim() ||
    "";
  if (!secret) {
    throw new Error(
      "CMS secrets missing: set CMS_ADMIN_PASSWORD (and optionally CMS_SESSION_SECRET)"
    );
  }
  return secret;
}

export function cmsCredentials(): { user: string; password: string } {
  const user = process.env.CMS_ADMIN_USER?.trim();
  const password = process.env.CMS_ADMIN_PASSWORD?.trim();
  if (!user || !password) {
    throw new Error(
      "CMS credentials missing: set CMS_ADMIN_USER and CMS_ADMIN_PASSWORD"
    );
  }
  return { user, password };
}

export function signCmsSession(user: string) {
  const secret = requireSecret();
  const exp = Date.now() + 7 * 24 * 60 * 60 * 1000;
  const payload = `${user}.${exp}`;
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("hex");
  return `${payload}.${sig}`;
}

export function verifyCmsSession(token: string | undefined | null): boolean {
  if (!token) return false;
  let secret: string;
  try {
    secret = requireSecret();
  } catch {
    return false;
  }
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [user, expStr, sig] = parts;
  const exp = Number(expStr);
  if (!user || !exp || Date.now() > exp) return false;
  const payload = `${user}.${exp}`;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(payload)
    .digest("hex");
  try {
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  } catch {
    return false;
  }
}

export async function requireCmsAdmin() {
  const jar = await cookies();
  return verifyCmsSession(jar.get(CMS_COOKIE)?.value);
}
