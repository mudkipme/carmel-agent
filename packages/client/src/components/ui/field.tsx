import { useMemo } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";

export const FieldSet = ({ className, ...props }: React.ComponentProps<"fieldset">) => (
  <fieldset data-slot="field-set" className={cn("flex flex-col gap-4", className)} {...props} />
);

export const FieldLegend = ({
  className,
  variant = "legend",
  ...props
}: React.ComponentProps<"legend"> & { variant?: "legend" | "label" }) => (
  <legend
    data-slot="field-legend"
    data-variant={variant}
    className={cn(
      "mb-3 font-medium data-[variant=legend]:text-base data-[variant=label]:text-sm",
      className,
    )}
    {...props}
  />
);

export const FieldGroup = ({ className, ...props }: React.ComponentProps<"div">) => (
  <div
    data-slot="field-group"
    className={cn("group/field-group @container/field-group flex w-full flex-col gap-4", className)}
    {...props}
  />
);

const fieldVariants = cva("group/field flex w-full gap-1.5 data-[invalid=true]:text-destructive", {
  variants: {
    orientation: {
      vertical: "flex-col [&>*]:w-full [&>.sr-only]:w-auto",
      horizontal: "flex-row items-center [&>[data-slot=field-label]]:flex-auto",
      responsive:
        "flex-col @md/field-group:flex-row @md/field-group:items-center [&>*]:w-full @md/field-group:[&>*]:w-auto",
    },
  },
  defaultVariants: { orientation: "vertical" },
});

export const Field = ({
  className,
  orientation = "vertical",
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof fieldVariants>) => (
  <div
    role="group"
    data-slot="field"
    data-orientation={orientation}
    className={cn(fieldVariants({ orientation }), className)}
    {...props}
  />
);

export const FieldLabel = ({ className, ...props }: React.ComponentProps<typeof Label>) => (
  <Label
    data-slot="field-label"
    className={cn("group/field-label flex w-fit gap-2 leading-snug", className)}
    {...props}
  />
);

export const FieldDescription = ({ className, ...props }: React.ComponentProps<"p">) => (
  <p
    data-slot="field-description"
    className={cn("text-xs leading-normal text-muted-foreground", className)}
    {...props}
  />
);

export const FieldSeparator = ({ children, className, ...props }: React.ComponentProps<"div">) => (
  <div
    data-slot="field-separator"
    className={cn("relative -my-2 h-5 text-sm", className)}
    {...props}
  >
    <Separator className="absolute inset-0 top-1/2" />
    {children ? (
      <span className="relative mx-auto block w-fit bg-background px-2 text-muted-foreground">
        {children}
      </span>
    ) : null}
  </div>
);

export function FieldError({
  className,
  children,
  errors,
  ...props
}: React.ComponentProps<"div"> & { errors?: Array<{ message?: string } | undefined> }) {
  const content = useMemo(() => {
    if (children) return children;
    const messages = [...new Set(errors?.flatMap((e) => e?.message ?? []) ?? [])];
    if (messages.length === 1) return messages[0];
    return messages.length > 1 ? (
      <ul className="ml-4 flex list-disc flex-col gap-1">
        {messages.map((m) => (
          <li key={m}>{m}</li>
        ))}
      </ul>
    ) : null;
  }, [children, errors]);
  return content ? (
    <div
      role="alert"
      data-slot="field-error"
      className={cn("text-sm text-destructive", className)}
      {...props}
    >
      {content}
    </div>
  ) : null;
}
