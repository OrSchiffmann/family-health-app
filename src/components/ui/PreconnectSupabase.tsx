'use client'

import ReactDOM from 'react-dom'

/**
 * Starts the connection to Supabase (DNS + TCP + TLS) as soon as the page's
 * HTML arrives, in parallel with downloading the app's scripts. Without it
 * the connection only starts when the first query runs (~1.3s into a cold
 * load), and with the project in Tokyo setting it up takes several long
 * round trips before the query itself can go out.
 *
 * Supabase requests are CORS requests without credentials, hence
 * crossOrigin "anonymous" — a preconnect only helps if it matches.
 */
export default function PreconnectSupabase() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  if (url) {
    ReactDOM.preconnect(url, { crossOrigin: 'anonymous' })
    ReactDOM.prefetchDNS(url)
  }
  return null
}
