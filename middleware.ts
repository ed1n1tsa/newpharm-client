import { NextRequest, NextResponse } from "next/server";

/**
 * Server gate for all /admin pages except the CMS login surface (/admin/homepage).
 * Cookie presence only (HMAC verified in API / requireCmsAdmin).
 */
export function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  if (!pathname.startsWith("/admin")) {
    return NextResponse.next();
  }

  // Login / CMS homepage auth UI must remain reachable without cookie
  if (
    pathname === "/admin/homepage" ||
    pathname.startsWith("/admin/homepage/")
  ) {
    return NextResponse.next();
  }

  const token = req.cookies.get("np_cms_admin")?.value;
  if (!token) {
    const url = req.nextUrl.clone();
    url.pathname = "/admin/homepage";
    url.searchParams.set("next", pathname);
    return NextResponse.redirect(url);
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/admin/:path*"],
};
