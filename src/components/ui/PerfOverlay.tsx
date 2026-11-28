'use client'

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { usePathname } from 'next/navigation'

/**
 * Hidden performance panel for diagnosing slowness on a real phone.
 *
 * Off by default. Open any page with `?perf=1` to turn it on (remembered on
 * this device), `?perf=0` to turn it off. It shows, for the current screen,
 * every network request (Supabase queries, server/page fetches, scripts) with
 * when it started and how long it took, plus the page-load timings, and can
 * copy all of it as text.
 *
 * It only reads the browser's own timing data — nothing is sent anywhere.
 */

const FLAG = 'fh-perf'

interface Row {
  label: string
  start: number
  duration: number
  size: number | null
}

function describe(e: PerformanceResourceTiming): string {
  try {
    const u = new URL(e.name)
    if (u.hostname.endsWith('.supabase.co')) {
      const path = u.pathname
        .replace('/rest/v1/rpc/', 'rpc ')
        .replace('/rest/v1/', 'db ')
        .replace('/auth/v1/', 'auth ')
        .replace('/storage/v1/', 'storage ')
      return `supabase ${path}`
    }
    if (u.origin === location.origin) {
      if (u.searchParams.has('_rsc')) return `server ${u.pathname}`
      if (u.pathname.startsWith('/_next/static/')) {
        const file = u.pathname.split('/').pop() ?? ''
        return `${e.initiatorType === 'script' ? 'js' : 'static'} ${file.slice(0, 24)}`
      }
      return `app ${u.pathname}`
    }
    return `${u.hostname}${u.pathname}`.slice(0, 50)
  } catch {
    return e.name.slice(0, 50)
  }
}

interface NetworkInfo { effectiveType?: string; rtt?: number; downlink?: number }
type NavigatorExtras = Navigator & { connection?: NetworkInfo; deviceMemory?: number }

/** Reads (and applies ?perf=1 / ?perf=0 to) the on/off flag. Client only. */
function readEnabled(): boolean {
  try {
    const p = new URLSearchParams(location.search).get('perf')
    if (p === '1') localStorage.setItem(FLAG, '1')
    if (p === '0') localStorage.removeItem(FLAG)
    return localStorage.getItem(FLAG) === '1'
  } catch {
    return false
  }
}
const noopSubscribe = () => () => {}

/** Page-load timings, network and device info */
function pageLoadLines(): string[] {
  const lines: string[] = []
  const n = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
  if (n) {
    lines.push(`first response from server: ${Math.round(n.responseStart)}ms`)
    lines.push(`page ready (DOMContentLoaded): ${Math.round(n.domContentLoadedEventEnd)}ms`)
    lines.push(`page fully loaded: ${n.loadEventEnd ? `${Math.round(n.loadEventEnd)}ms` : 'not yet'}`)
  }
  const nav = navigator as NavigatorExtras
  if (nav.connection) {
    const c = nav.connection
    lines.push(`network: ${c.effectiveType ?? '?'}, rtt≈${c.rtt ?? '?'}ms, ${c.downlink ?? '?'}Mbps`)
  }
  lines.push(`device: ${navigator.hardwareConcurrency ?? '?'} cores, ${nav.deviceMemory ?? '?'}GB`)
  return lines
}

export default function PerfOverlay() {
  const pathname = usePathname()
  // false on the server and during hydration, then the real flag
  const enabled = useSyncExternalStore(noopSubscribe, readEnabled, () => false)
  const [open, setOpen] = useState(true)
  const [rows, setRows] = useState<Row[]>([])
  const [copied, setCopied] = useState(false)
  const screenStart = useRef(0)
  const firstScreen = useRef(true)

  // Requests for the current screen, live
  useEffect(() => {
    if (!enabled) return
    try { performance.setResourceTimingBufferSize(2000) } catch { /* ignore */ }
    // The first screen starts at page load; later ones when the route changes
    screenStart.current = firstScreen.current ? 0 : performance.now()
    firstScreen.current = false
    const collect = () => {
      const entries = performance.getEntriesByType('resource') as PerformanceResourceTiming[]
      setRows(entries
        .filter((e) => e.startTime >= screenStart.current - 5)
        .map((e) => ({
          label: describe(e),
          start: Math.round(e.startTime - screenStart.current),
          duration: Math.round(e.duration),
          size: e.transferSize ? Math.round(e.transferSize / 1024) : null,
        })))
    }
    const obs = new PerformanceObserver(collect)
    // buffered: true also delivers the entries recorded before observing
    try { obs.observe({ type: 'resource', buffered: true }) } catch { /* unsupported */ }
    return () => obs.disconnect()
  }, [enabled, pathname])

  if (!enabled) return null

  const end = rows.reduce((m, r) => Math.max(m, r.start + r.duration), 0)
  const text = [
    `screen: ${pathname}`,
    `last request finished at: ${end}ms after the screen started`,
    ...pageLoadLines(),
    '— requests (start → duration, size) —',
    ...rows.map((r) => `${String(r.start).padStart(5)}ms +${String(r.duration).padStart(5)}ms ${r.size != null ? `${r.size}KB ` : ''}${r.label}`),
  ].join('\n')

  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      /* clipboard blocked — the text is still on screen */
    }
  }

  return (
    <div dir="ltr" style={{
      position: 'fixed', top: 0, left: 0, right: 0, zIndex: 9999, maxHeight: open ? '55vh' : 'auto',
      overflow: 'auto', background: 'rgba(17,24,39,0.94)', color: '#E5E7EB',
      font: '11px/1.4 ui-monospace, Menlo, monospace', padding: 8, textAlign: 'left',
    }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: open ? 6 : 0 }}>
        <strong style={{ flex: 1 }}>⏱ {pathname} — {end}ms</strong>
        <button onClick={copy} style={{ background: '#0D9488', color: 'white', borderRadius: 6, padding: '4px 10px' }}>
          {copied ? 'הועתק ✓' : 'העתק'}
        </button>
        <button onClick={() => setOpen((o) => !o)} style={{ background: '#374151', color: 'white', borderRadius: 6, padding: '4px 10px' }}>
          {open ? '▲' : '▼'}
        </button>
      </div>
      {open && <pre style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{text}</pre>}
    </div>
  )
}
