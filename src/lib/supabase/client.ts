import { createBrowserClient } from '@supabase/ssr'

export function createClient() {
  return createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
  )
}

/** The signed-in user's id, read from the local session — no network.
 *  `getUser()` always calls the Auth server, and `getClaims()` first downloads
 *  the project's signing keys (JWKS) on every page load, which measured ~1s
 *  before any query could start. In the browser the id only selects what to
 *  query: the proxy has already authenticated the request, and RLS checks the
 *  session token on every query, so verifying it here adds nothing.
 *  (An expired session is refreshed by getSession() as needed.) */
export async function getCurrentUser(
  supabase: ReturnType<typeof createClient>,
): Promise<{ id: string } | null> {
  const { data } = await supabase.auth.getSession()
  const id = data?.session?.user?.id
  return id ? { id } : null
}
