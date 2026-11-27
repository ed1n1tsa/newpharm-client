import { NextRequest, NextResponse } from "next/server";
import {
  getSupabaseAdmin,
  isSupabaseAdminConfigured,
} from "@/lib/supabase-admin";
import { authorizeOnecSync } from "@/lib/onec-sync-auth";
import { detectCategory, fetchOnecCatalog } from "@/lib/onec-catalog";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Optional AI descriptions for NEW products only.
 * Catalog insert itself does not depend on OpenAI.
 */
async function maybeGenerateDescriptions(name: string): Promise<{
  short_desc: string | null;
  full_desc: string | null;
  ai: boolean;
}> {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    return { short_desc: null, full_desc: null, ai: false };
  }

  try {
    const { default: OpenAI } = await import("openai");
    const openai = new OpenAI({ apiKey });
    const model = process.env.OPENAI_MODEL?.trim() || "gpt-4o-mini";
    const prompt = `Ты — копирайтер интернет-аптеки. Напиши короткое маркетинговое описание товара "${name}" на русском. Не указывай дозировки, противопоказания, лечебные обещания и медицинские инструкции. Только общее описание товара для витрины.`;

    const ai = await openai.chat.completions.create({
      model,
      messages: [{ role: "user", content: prompt }],
      max_tokens: 120,
    });

    const text = ai.choices[0]?.message?.content?.trim() || "";
    if (!text) return { short_desc: null, full_desc: null, ai: false };
    const [short] = text.split(". ");
    return {
      short_desc: short ? `${short.replace(/\.$/, "")}.` : null,
      full_desc: text,
      ai: true,
    };
  } catch (err: any) {
    console.warn(
      "pull-catalog: OpenAI skipped:",
      err?.message ? String(err.message).slice(0, 200) : "error"
    );
    return { short_desc: null, full_desc: null, ai: false };
  }
}

export async function GET(req: NextRequest) {
  const auth = await authorizeOnecSync(req);
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: auth.error },
      { status: auth.status }
    );
  }

  if (!isSupabaseAdminConfigured()) {
    return NextResponse.json(
      { ok: false, error: "Supabase admin не настроен" },
      { status: 503 }
    );
  }

  const sb = getSupabaseAdmin();

  try {
    const { products: allProducts } = await fetchOnecCatalog();
    const batchSize = 1000;

    const { data: processedRows, error: existingErr } = await sb
      .from("products")
      .select("external_id_1c");
    if (existingErr) throw existingErr;

    const processedSet = new Set(
      (processedRows || [])
        .map((p) => p.external_id_1c)
        .filter(Boolean)
        .map(String)
    );

    const remaining = allProducts.filter(
      (it) => !processedSet.has(it.externalId)
    );
    const batch = remaining.slice(0, batchSize);

    const products = [];
    let aiGenerated = 0;

    for (const it of batch) {
      const name = it.name || "Без названия";
      const desc = await maybeGenerateDescriptions(name);
      if (desc.ai) aiGenerated += 1;

      products.push({
        external_id_1c: it.externalId,
        name,
        category: detectCategory(name),
        price: it.price,
        stock: it.stock,
        image_url: "/images/product.png",
        updated_at: new Date().toISOString(),
        is_active: true,
        ...(desc.short_desc ? { short_desc: desc.short_desc } : {}),
        ...(desc.full_desc ? { full_desc: desc.full_desc } : {}),
      });
    }

    if (products.length) {
      const { error } = await sb
        .from("products")
        .upsert(products, {
          onConflict: "external_id_1c",
          ignoreDuplicates: true,
        });
      if (error) throw error;
    }

    await sb.from("integration_1c_queue").insert({
      direction: "in",
      kind: "catalog",
      status: "imported",
      payload_json: {
        imported_now: products.length,
        remaining: remaining.length - products.length,
        ai_generated: aiGenerated,
        openai_optional: true,
      },
    });

    return NextResponse.json({
      ok: true,
      imported_now: products.length,
      remaining: Math.max(0, remaining.length - products.length),
      ai_generated: aiGenerated,
    });
  } catch (err: any) {
    const message = err?.message || String(err);
    console.error("pull-catalog:", message);
    try {
      await sb.from("integration_1c_queue").insert({
        direction: "in",
        kind: "catalog",
        status: "error",
        last_error: message,
        payload_json: { error: message },
      });
    } catch {
      /* ignore */
    }
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
