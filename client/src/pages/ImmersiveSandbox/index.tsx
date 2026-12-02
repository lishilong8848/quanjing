import { Box, Layers3 } from 'lucide-react';

export default function ImmersiveSandboxPage() {
  return (
    <section aria-labelledby="sandbox-title" className="mx-auto w-full max-w-[1600px] space-y-4 p-4 sm:p-6">
      <header className="flex items-center gap-4 rounded-xl bg-gradient-to-r from-blue-950 to-blue-800 px-5 py-5 text-white sm:px-7">
        <Box aria-hidden="true" className="size-8 shrink-0 text-blue-200" />
        <div>
          <p className="text-sm text-blue-200">知识交付</p>
          <h1 id="sandbox-title" className="text-2xl font-semibold">实境沙盘</h1>
        </div>
      </header>
      <div className="flex min-h-48 flex-col items-center justify-center gap-3 rounded-xl border border-slate-200 bg-white px-4 py-8 text-slate-600">
        <Layers3 aria-hidden="true" className="size-8 text-slate-400" />
        <p>暂无虚拟培训场景</p>
      </div>
    </section>
  );
}
