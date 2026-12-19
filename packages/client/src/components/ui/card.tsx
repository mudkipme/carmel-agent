import * as React from "react";
import { cn } from "@/lib/utils";

const slot = (name: string, base: string) =>
  function CardPart({ className, ...props }: React.ComponentProps<"div">) {
    return <div data-slot={name} className={cn(base, className)} {...props} />;
  };

export const Card = slot(
  "card",
  "flex flex-col gap-4 rounded-lg border bg-card py-4 text-card-foreground",
);
export const CardHeader = slot(
  "card-header",
  "@container/card-header grid auto-rows-min grid-rows-[auto_auto] items-start gap-1.5 px-4 has-data-[slot=card-action]:grid-cols-[1fr_auto] [.border-b]:pb-4",
);
export const CardTitle = slot("card-title", "text-sm leading-snug font-semibold");
export const CardDescription = slot("card-description", "text-sm text-muted-foreground");
export const CardAction = slot(
  "card-action",
  "col-start-2 row-span-2 row-start-1 self-start justify-self-end",
);
export const CardContent = slot("card-content", "px-4");
export const CardFooter = slot("card-footer", "flex items-center px-4 [.border-t]:pt-4");
