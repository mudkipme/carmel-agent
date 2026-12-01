import { useLingui } from "@lingui/react";
import type { QueuedInputItem } from "@carmel-agent/shared";
import { ArrowDownIcon, ArrowUpIcon, CornerDownRightIcon, XIcon, ZapIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type ComposeQueueProps = {
  items: readonly QueuedInputItem[];
  canSteer?: boolean;
  onPromote?: (id: string) => void;
  onMove?: (id: string, direction: "up" | "down") => void;
  onCancel?: (id: string) => void;
};

export function ComposeQueue({
  items,
  canSteer = false,
  onPromote,
  onMove,
  onCancel,
}: ComposeQueueProps) {
  const { i18n } = useLingui();
  if (items.length === 0) return null;

  return (
    <div
      role="region"
      aria-label={i18n._("Queued messages")}
      className="mb-1.5 flex flex-col gap-1"
    >
      {items.map((item, index) => {
        const preview =
          item.text ||
          [
            item.imageCount
              ? i18n._("{count, plural, one {# image} other {# images}}", {
                  count: item.imageCount,
                })
              : "",
            item.referenceCount
              ? i18n._("{count, plural, one {# reference} other {# references}}", {
                  count: item.referenceCount,
                })
              : "",
          ]
            .filter(Boolean)
            .join(" · ");
        return (
          <div
            key={item.id}
            className={cn(
              "flex min-w-0 items-center gap-1.5 rounded-lg border border-border/80 bg-card/80 px-2.5 py-1 text-xs",
              item.mode === "steer" && "border-primary/40 bg-primary/5",
            )}
          >
            {item.mode === "steer" ? (
              <ZapIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
            ) : (
              <CornerDownRightIcon
                className="size-3.5 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
            )}
            <span className="min-w-0 flex-1 truncate text-foreground">{preview}</span>
            <div className="flex shrink-0 items-center gap-0.5">
              {item.mode === "followUp" && canSteer && onPromote ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  title={i18n._("Steer now")}
                  aria-label={i18n._("Steer now")}
                  onClick={() => onPromote(item.id)}
                >
                  <ZapIcon />
                </Button>
              ) : null}
              {items.length > 1 && onMove ? (
                <>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={index === 0}
                    title={i18n._("Move up")}
                    aria-label={i18n._("Move up")}
                    onClick={() => onMove(item.id, "up")}
                  >
                    <ArrowUpIcon />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={index === items.length - 1}
                    title={i18n._("Move down")}
                    aria-label={i18n._("Move down")}
                    onClick={() => onMove(item.id, "down")}
                  >
                    <ArrowDownIcon />
                  </Button>
                </>
              ) : null}
              {onCancel ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  title={i18n._("Cancel queued message")}
                  aria-label={i18n._("Cancel queued message")}
                  onClick={() => onCancel(item.id)}
                >
                  <XIcon />
                </Button>
              ) : null}
            </div>
          </div>
        );
      })}
    </div>
  );
}
