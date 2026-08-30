/**
 * A right side sheet built on the same Radix dialog the modals use, so it
 * traps focus, closes on Escape, and reports itself as an open overlay to the
 * keyboard shortcut helper. Replay and other editors open here instead of in a
 * centred modal, because they sit beside the run they act on.
 */
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import type { ReactNode } from "react";
import {
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

export function SideSheet({
  open,
  onOpenChange,
  title,
  description,
  icon,
  footer,
  children,
  className,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode;
  icon?: ReactNode;
  /** Pinned to the bottom edge, for the confirm and cancel pair. */
  footer?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPortal>
        <DialogOverlay />
        <DialogPrimitive.Content
          className={cn(
            "fixed inset-y-0 right-0 z-50 flex w-[560px] max-w-[92vw] flex-col border-l border-border bg-background shadow-2xl focus:outline-none",
            className
          )}
        >
          <div className="flex shrink-0 items-center gap-3 border-b border-border px-4 py-3">
            {icon}
            <div className="min-w-0">
              <DialogTitle className="text-sm font-semibold">{title}</DialogTitle>
              {description !== undefined && (
                <DialogDescription className="font-mono text-[11px]">
                  {description}
                </DialogDescription>
              )}
            </div>
            <DialogPrimitive.Close className="ml-auto text-muted-foreground hover:text-foreground">
              <X className="h-4 w-4" />
              <span className="sr-only">Close</span>
            </DialogPrimitive.Close>
          </div>

          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-4">{children}</div>

          {footer !== undefined && (
            <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-4 py-3">
              {footer}
            </div>
          )}
        </DialogPrimitive.Content>
      </DialogPortal>
    </DialogPrimitive.Root>
  );
}
