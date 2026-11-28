'use client'

import { useEffect, useState } from 'react'

export interface ToastAction {
  label: string
  onClick: () => void
}

interface Props {
  message: string
  show: boolean
  onHide: () => void
  variant?: 'success' | 'celebrate' | 'error'
  /** Optional button, e.g. "try again" — keeps the toast up longer */
  action?: ToastAction
}

export default function Toast({ message, show, onHide, variant = 'success', action }: Props) {
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    if (show) {
      setVisible(true)
      // Restarts when the message changes, so a toast that replaces another
      // gets its full time on screen
      const t = setTimeout(() => { setVisible(false); setTimeout(onHide, 300) }, action ? 6000 : 2200)
      return () => clearTimeout(t)
    }
  }, [show, message])

  const bg = variant === 'celebrate'
    ? 'bg-gradient-to-r from-indigo-500 to-purple-500'
    : variant === 'error' ? 'bg-red-600' : 'bg-gray-900'

  return (
    <div
      role={variant === 'error' ? 'alert' : 'status'}
      className={`fixed top-6 left-1/2 -translate-x-1/2 z-[60] w-max max-w-[calc(100vw-2rem)] transition-all duration-300 ${
        visible ? 'opacity-100 translate-y-0' : 'opacity-0 -translate-y-3 pointer-events-none'
      }`}
    >
      <div className={`flex items-center gap-3 rounded-2xl px-5 py-3 shadow-lg text-sm font-semibold text-white ${bg}`}>
        <span>{message}</span>
        {action && (
          <button
            onClick={() => { setVisible(false); setTimeout(onHide, 300); action.onClick() }}
            className="rounded-xl bg-white/20 px-3 py-1 text-xs font-bold whitespace-nowrap"
          >
            {action.label}
          </button>
        )}
      </div>
    </div>
  )
}
