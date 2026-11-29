import { NextRequest, NextResponse } from "next/server";
import { authorizeOnecSync } from "@/lib/onec-sync-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Dev-only OpenAI smoke check. Lazy client — never init at import. */
export async function GET(req: NextRequest) {
  const auth = await authorizeOnecSync(req);
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: auth.error },
      { status: auth.status }
    );
  }

  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    return NextResponse.json(
      { ok: false, error: "OPENAI_API_KEY не задан" },
      { status: 503 }
    );
  }

  try {
    const { default: OpenAI } = await import("openai");
    const openai = new OpenAI({ apiKey });
    const model = process.env.OPENAI_MODEL?.trim() || "gpt-4o-mini";
    const res = await openai.chat.completions.create({
      model,
      messages: [
        {
          role: "system",
          content:
            "Ты помощник витрины интернет-аптеки. Без дозировок и медицинских советов.",
        },
        {
          role: "user",
          content: "Короткое витринное описание: Витамин C, 100 таблеток.",
        },
      ],
      max_tokens: 60,
    });

    return NextResponse.json({
      ok: true,
      message: res.choices[0]?.message?.content ?? null,
    });
  } catch (error: any) {
    return NextResponse.json(
      { ok: false, error: error?.message || String(error) },
      { status: 500 }
    );
  }
}
