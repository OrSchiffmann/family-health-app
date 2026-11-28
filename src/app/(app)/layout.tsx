import BottomNav from '@/components/ui/BottomNav'

// No `dynamic = 'force-dynamic'`: these screens are client components that
// load their own data, so their shells can be prerendered and served from the
// CDN instead of invoking a server function on every navigation. Pages that
// read cookies on the server (tasks/new, tasks/[id]/edit) stay dynamic
// automatically.

export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex flex-col min-h-screen max-w-md mx-auto bg-[#F0FAFA] shadow-sm">
      <main className="flex-1 overflow-y-auto pb-24">
        {children}
      </main>
      <BottomNav />
    </div>
  )
}
