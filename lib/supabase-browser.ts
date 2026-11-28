'use client'
import { createBrowserClient } from '@supabase/ssr'

const url = process.env.NEXT_PUBLIC_SUPABASE_URL || 'http://127.0.0.1:54321'
const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 'missing-anon-key'

// Cookie session so server admin pages see the same JWT that RLS checks.
export const supabase = createBrowserClient(url, anon)
