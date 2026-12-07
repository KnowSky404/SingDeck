import type { ComponentProps } from "react";
import { LoaderCircle, Zap } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export function LatencySpinner() {
  return (
    <span aria-hidden="true" className="inline-flex text-primary motion-safe:animate-spin">
      <LoaderCircle />
    </span>
  );
}

export function LatencyTestButton({
  busy,
  className,
  disabled,
  size = "icon-sm",
  variant = "ghost",
  ...props
}: Omit<ComponentProps<typeof Button>, "children"> & { busy?: boolean }) {
  return (
    <Button
      {...props}
      type="button"
      variant={variant}
      size={size}
      aria-busy={busy || undefined}
      disabled={disabled || busy}
      className={cn("aria-busy:disabled:opacity-100", className)}
    >
      {busy ? <LatencySpinner /> : <Zap aria-hidden="true" />}
    </Button>
  );
}
