import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';

export function DiscardPermissionDraft({open,onResume,onDiscard}:{open:boolean;onResume:()=>void;onDiscard:()=>void}) {
  return <AlertDialog open={open} onOpenChange={value=>{ if (!value) onResume(); }}>
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>放弃未保存的修改？</AlertDialogTitle>
        <AlertDialogDescription>关闭后将丢失这次编辑的内容，已保存的权限不受影响。</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel>继续编辑</AlertDialogCancel>
        <AlertDialogAction className="bg-rose-600 text-white hover:bg-rose-700" onClick={onDiscard}>放弃草稿</AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>;
}
