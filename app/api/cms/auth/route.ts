import { NextResponse } from "next/server";
import { CMS_COOKIE, cmsCredentials, signCmsSession } from "@/lib/cms-auth";

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => ({}));
    const { user, password } = cmsCredentials();
    if (body.user !== user || body.password !== password) {
      return NextResponse.json(
        { error: "Неверный логин или пароль" },
        { status: 401 }
      );
    }
    const token = signCmsSession(user);
    const res = NextResponse.json({ ok: true, user });
    res.cookies.set(CMS_COOKIE, token, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: 7 * 24 * 60 * 60,
    });
    return res;
  } catch (err: any) {
    return NextResponse.json(
      {
        error:
          err?.message ||
          "CMS не настроен: задайте CMS_ADMIN_USER и CMS_ADMIN_PASSWORD",
      },
      { status: 503 }
    );
  }
}

export async function DELETE() {
  const res = NextResponse.json({ ok: true });
  res.cookies.set(CMS_COOKIE, "", { httpOnly: true, path: "/", maxAge: 0 });
  return res;
}
