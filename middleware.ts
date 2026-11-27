import { NextRequest, NextResponse } from "next/server";

/**
 * Soft gate for sensitive admin surfaces.
 * Full /admin panel still uses mixed auth models; sync UI requires CMS cookie.
 * API write routes enforce auth in handlers (ONE_C_SECRET / CRON / CMS).
 */
export function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  if (
    pathname === "/admin/integration" ||
    pathname.startsWith("/admin/integration/")
  ) {
    const token = req.cookies.get("np_cms_admin")?.value;
    if (!token) {
      const url = req.nextUrl.clone();
      url.pathname = "/admin/homepage";
      url.searchParams.set("next", pathname);
      return NextResponse.redirect(url);
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/admin/integration", "/admin/integration/:path*"],
};
