import { NextRequest, NextResponse } from "next/server";
import { verifyCmsSessionEdge } from "@/lib/cms-auth-edge";

/**
 * Server gate for /admin pages except the CMS login surface (/admin/homepage).
 * Cookie presence alone is NOT enough — HMAC signature + expiry are verified.
 */
export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  if (!pathname.startsWith("/admin")) {
    return NextResponse.next();
  }

  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-admin-pathname", pathname);

  if (
    pathname === "/admin/homepage" ||
    pathname.startsWith("/admin/homepage/")
  ) {
    return NextResponse.next({
      request: { headers: requestHeaders },
    });
  }

  const token = req.cookies.get("np_cms_admin")?.value;
  const valid = await verifyCmsSessionEdge(token);
  if (!valid) {
    const url = req.nextUrl.clone();
    url.pathname = "/admin/homepage";
    url.searchParams.set("next", pathname);
    const res = NextResponse.redirect(url);
    if (token) {
      res.cookies.set("np_cms_admin", "", { path: "/", maxAge: 0 });
    }
    return res;
  }

  requestHeaders.set("x-cms-authed", "1");
  return NextResponse.next({
    request: { headers: requestHeaders },
  });
}

export const config = {
  matcher: ["/admin/:path*"],
};
