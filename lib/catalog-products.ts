import { isSupabaseAdminConfigured, getSupabaseAdmin } from "@/lib/supabase-admin";

export type CatalogProduct = {
  id: string;
  name: string;
  price: number;
  image_url?: string | null;
  category?: string | null;
  short_desc?: string | null;
  full_desc?: string | null;
  stock?: number | null;
  is_active?: boolean | null;
};

/**
 * Guest + client pharmacy listings.
 * Without Supabase config returns empty catalog (not mock-as-real).
 */
export async function loadCatalogProducts(): Promise<{
  categories: { id: string; name: string }[];
  products: CatalogProduct[];
  unavailable?: boolean;
}> {
  try {
    if (!isSupabaseAdminConfigured()) {
      return { categories: [], products: [], unavailable: true };
    }

    const sb = getSupabaseAdmin();
    const { data: products, error } = await sb
      .from("products")
      .select(
        "id, name, price, image_url, category, short_desc, full_desc, stock, is_active"
      )
      .eq("is_active", true)
      .order("name", { ascending: true })
      .limit(10000);

    if (error) throw error;

    if (!products?.length) {
      return { categories: [], products: [] };
    }

    const categories = Array.from(
      new Set(products.map((p) => p.category).filter(Boolean))
    ).map((name) => ({
      id: String(name).toLowerCase().replace(/\s+/g, "-"),
      name: String(name),
    }));

    return { categories, products: products as CatalogProduct[] };
  } catch (err: any) {
    console.error("loadCatalogProducts:", err?.message || err);
    return { categories: [], products: [], unavailable: true };
  }
}
