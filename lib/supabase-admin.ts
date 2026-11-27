import "server-only";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

/**
 * Lazy server-only Supabase admin client.
 * - Importing this module must never throw during Next.js build.
 * - Creating/using the client without env must fail at call time (no silent mocks).
 */

export function isSupabaseAdminConfigured(): boolean {
  return Boolean(
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() &&
      process.env.SUPABASE_SERVICE_ROLE?.trim()
  );
}

let cached: SupabaseClient | null = null;

export function getSupabaseAdmin(): SupabaseClient {
  if (!isSupabaseAdminConfigured()) {
    throw new Error(
      "Supabase admin is not configured (NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE)"
    );
  }
  if (!cached) {
    cached = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE!,
      { auth: { persistSession: false } }
    );
  }
  return cached;
}

/**
 * Back-compat export. Property access lazily resolves the real client
 * and throws if credentials are missing (safe for route handlers that
 * already guard with isSupabaseAdminConfigured).
 */
export const supabaseAdmin: SupabaseClient = new Proxy({} as SupabaseClient, {
  get(_target, prop, _receiver) {
    const client = getSupabaseAdmin() as unknown as Record<string | symbol, unknown>;
    const value = client[prop];
    return typeof value === "function" ? value.bind(client) : value;
  },
});

export const sbAdmin = supabaseAdmin;
