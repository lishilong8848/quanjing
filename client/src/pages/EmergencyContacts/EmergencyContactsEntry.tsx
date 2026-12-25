import { lazy, Suspense, useState } from 'react';
import { Contact, Loader2, X } from 'lucide-react';
import { useAccess } from '@/access/AccessProvider';
import { Button } from '@/components/ui/button';
import { Sheet, SheetClose, SheetContent, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { canReadEmergencyContacts, emergencyContactsScope } from './access';

const DirectoryView = lazy(() => import('./index').then(module => ({ default: module.DirectoryView })));

export default function EmergencyContactsEntry() {
  const access = useAccess();
  if (access.isLoading || access.isConfirmingIdentity || access.isChangingIdentity || !canReadEmergencyContacts(access)) return null;
  const scope = emergencyContactsScope(access);
  return <DirectoryDrawer key={scope} scope={scope} />;
}

function DirectoryDrawer({ scope }: { scope: string }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  return <Sheet open={open} onOpenChange={value => { if (value || !busy) setOpen(value); }}>
    <SheetTrigger asChild>
      <Button type="button" variant="outline" size="sm" data-screenshot-hidden="true"
        className="ml-auto h-8 shrink-0 gap-1.5 border-blue-200 bg-white text-xs font-semibold text-blue-700 hover:bg-blue-50 hover:text-blue-800">
        <Contact className="size-4" aria-hidden="true" />
        应急通讯录
      </Button>
    </SheetTrigger>
    <SheetContent aria-describedby={undefined} showCloseButton={false}
      className="w-full gap-0 overflow-hidden border-slate-200 bg-white p-0 sm:max-w-none lg:w-[72%] lg:max-w-[76rem]">
      {open && <Suspense fallback={<div className="flex items-center gap-3 p-6 text-sm text-slate-700">
        <SheetTitle className="sr-only">南通机房应急通讯录</SheetTitle>
        <Loader2 className="size-4 animate-spin text-blue-600" aria-hidden="true" />
        <span role="status">正在打开应急通讯录</span>
        <SheetClose asChild>
          <Button type="button" variant="ghost" size="icon" className="ml-auto" aria-label="关闭应急通讯录"><X /></Button>
        </SheetClose>
      </div>}>
        <DirectoryView scope={scope} drawer onBusyChange={setBusy} />
      </Suspense>}
    </SheetContent>
  </Sheet>;
}
