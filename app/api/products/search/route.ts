import { NextRequest, NextResponse } from "next/server";
import {
  getSupabaseAdmin,
  isSupabaseAdminConfigured,
} from "@/lib/supabase-admin";
import { brandOf } from "@/lib/product-brand";

export const dynamic = "force-dynamic";

function normalize(q: string) {
  return q.trim().replace(/\s+/g, " ");
}

export async function GET(req: NextRequest) {
  const q = normalize(req.nextUrl.searchParams.get("q") || "");
  const limit = Math.min(
    20,
    Math.max(1, Number(req.nextUrl.searchParams.get("limit") || 5))
  );

  if (q.length < 2) {
    return NextResponse.json({ q, total: 0, items: [] });
  }

  if (!isSupabaseAdminConfigured()) {
    return NextResponse.json({
      q,
      total: 0,
      items: [],
      unavailable: true,
    });
  }

  try {
    const { data, error, count } = await getSupabaseAdmin()
      .from("products")
      .select("id, name, price, image_url, category, short_desc", {
        count: "exact",
      })
      .eq("is_active", true)
      .ilike("name", `%${q}%`)
      .order("name", { ascending: true })
      .limit(limit);

    if (error) throw error;

    return NextResponse.json({
      q,
      total: count ?? data?.length ?? 0,
      items: (data || []).map((p) => ({
        id: String(p.id),
        name: p.name,
        brand: brandOf(p.name, p.category),
        price: Number(p.price) || 0,
        image_url: p.image_url || null,
      })),
    });
  } catch (err: any) {
    console.error("products/search:", err?.message || err);
    return NextResponse.json(
      { q, total: 0, items: [], error: "search_unavailable" },
      { status: 503 }
    );
  }
}
