import * as React from "react";
import { AlertDialog as P } from "radix-ui";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export const AlertDialog = P.Root;

export const AlertDialogContent = ({
  className,
  ...props
}: React.ComponentProps<typeof P.Content>) => (
  <P.Portal>
    <P.Overlay className="fixed inset-0 z-50 bg-black/50 data-[state=closed]:animate-out data-[state=open]:animate-in" />
    <P.Content
      data-slot="alert-dialog-content"
      className={cn(
        "fixed top-1/2 left-1/2 z-50 grid w-full max-w-lg -translate-x-1/2 -translate-y-1/2 gap-4 rounded-lg border border-[var(--border-hover)] bg-background p-6 shadow-lg",
        className,
      )}
      {...props}
    />
  </P.Portal>
);

export const AlertDialogHeader = ({ className, ...props }: React.ComponentProps<"div">) => (
  <div className={cn("flex flex-col gap-2 text-center sm:text-left", className)} {...props} />
);

export const AlertDialogFooter = ({ className, ...props }: React.ComponentProps<"div">) => (
  <div
    className={cn("flex flex-col-reverse gap-2 sm:flex-row sm:justify-end", className)}
    {...props}
  />
);

export const AlertDialogTitle = ({ className, ...props }: React.ComponentProps<typeof P.Title>) => (
  <P.Title className={cn("text-lg font-semibold", className)} {...props} />
);

export const AlertDialogDescription = ({
  className,
  ...props
}: React.ComponentProps<typeof P.Description>) => (
  <P.Description className={cn("text-sm text-muted-foreground", className)} {...props} />
);

export const AlertDialogAction = ({
  className,
  variant = "default",
  ...props
}: React.ComponentProps<typeof P.Action> &
  Pick<React.ComponentProps<typeof Button>, "variant">) => (
  <Button variant={variant} asChild>
    <P.Action className={className} {...props} />
  </Button>
);

export const AlertDialogCancel = ({
  className,
  ...props
}: React.ComponentProps<typeof P.Cancel>) => (
  <Button variant="outline" asChild>
    <P.Cancel className={className} {...props} />
  </Button>
);
