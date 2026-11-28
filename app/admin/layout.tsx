import { headers, cookies } from 'next/headers'
import { redirect } from 'next/navigation'
import { CMS_COOKIE, verifyCmsSession } from '@/lib/cms-auth'
import AdminShell from './AdminShell'

/**
 * Server authorization gate for admin UI (defense-in-depth with middleware).
 * /admin/homepage remains the public login form.
 * Client React state is never used as a security boundary.
 */
export default async function AdminLayout({
  children,
}: {
  children: React.ReactNode
}) {
  const h = await headers()
  const pathname = h.get('x-admin-pathname') || ''
  const isLoginSurface =
    pathname === '/admin/homepage' || pathname.startsWith('/admin/homepage/')

  const jar = await cookies()
  const token = jar.get(CMS_COOKIE)?.value
  const authed = verifyCmsSession(token)

  if (!isLoginSurface && !authed) {
    redirect('/admin/homepage')
  }

  return <AdminShell>{children}</AdminShell>
}
