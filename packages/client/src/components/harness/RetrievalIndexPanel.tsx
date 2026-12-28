import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { RefreshCwIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { statusLabel } from "@/lib/labels";
import { FormField } from "./form-primitives";

export type SearchMode = "fast" | "semantic" | "deep";
export type IndexStatusInfo = {
  state: string;
  documents: number;
  error?: string | null;
  needsEmbedding?: number;
  lastUpdatedAt?: number | null;
};
export function SearchModeSelect({
  value,
  onValueChange,
  label,
  id,
  triggerClassName,
  className,
}: {
  value: SearchMode;
  onValueChange: (mode: SearchMode) => void;
  label?: ReactNode;
  id?: string;
  triggerClassName?: string;
  className?: string;
}) {
  const { i18n } = useLingui();
  const select = (
    <Select value={value} onValueChange={(v) => onValueChange(v as SearchMode)}>
      <SelectTrigger
        id={id}
        className={triggerClassName}
        aria-label={label ? undefined : i18n._("Search mode")}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          <SelectItem value="fast">
            <Trans>Fast</Trans>
          </SelectItem>
          <SelectItem value="semantic">
            <Trans>Semantic</Trans>
          </SelectItem>
          <SelectItem value="deep">
            <Trans>Hybrid</Trans>
          </SelectItem>
        </SelectGroup>
      </SelectContent>
    </Select>
  );
  return label ? (
    <FormField htmlFor={id} label={label} className={className}>
      {select}
    </FormField>
  ) : (
    select
  );
}

export function IndexStatusBar({ status }: { status: IndexStatusInfo }) {
  const { i18n } = useLingui();
  return (
    <>
      <div
        className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground"
        role="status"
      >
        <Badge variant={status.state === "error" ? "destructive" : "secondary"}>
          {statusLabel(status.state)}
        </Badge>
        <span>
          <Trans>{status.documents} documents</Trans>
        </span>
        {status.needsEmbedding && status.needsEmbedding > 0 ? (
          <span>
            <Trans>{status.needsEmbedding} awaiting embeddings</Trans>
          </span>
        ) : null}
        {status.lastUpdatedAt && (
          <span>
            <Trans>Updated {new Date(status.lastUpdatedAt).toLocaleString(i18n.locale)}</Trans>
          </span>
        )}
      </div>
      {status.error && (
        <Alert variant="destructive">
          <AlertTitle>
            <Trans>Index needs attention</Trans>
          </AlertTitle>
          <AlertDescription>{status.error}</AlertDescription>
        </Alert>
      )}
    </>
  );
}

export function RefreshIndexButton({
  disabled,
  onClick,
}: {
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <Button variant="outline" disabled={disabled} onClick={onClick}>
      <RefreshCwIcon data-icon="inline-start" />
      <Trans>Refresh index</Trans>
    </Button>
  );
}

export function RetrievalIndexPanel({
  enabled,
  status,
  embeddingModel,
  busy,
  onToggleEnabled,
  onRefresh,
}: {
  enabled: boolean;
  status: IndexStatusInfo;
  embeddingModel: string;
  busy: boolean;
  onToggleEnabled: (enabled: boolean) => void;
  onRefresh: () => void;
}) {
  return (
    <details>
      <summary className="cursor-pointer text-sm">
        <Trans>Search and indexing</Trans>
      </summary>
      <div className="mt-3 flex flex-col gap-3">
        <FieldGroup>
          <Field orientation="horizontal">
            <FieldLabel htmlFor="memory-indexing">
              <Trans>Semantic search</Trans>
            </FieldLabel>
            <Switch
              id="memory-indexing"
              checked={enabled}
              disabled={busy}
              onCheckedChange={onToggleEnabled}
            />
          </Field>
        </FieldGroup>
        <p className="break-all text-xs text-muted-foreground">
          <Trans>Sends your notes to the embedding model {embeddingModel}.</Trans>
        </p>
        {enabled && (
          <>
            <IndexStatusBar status={status} />
            <div>
              <RefreshIndexButton
                disabled={busy || status.state === "updating" || status.state === "embedding"}
                onClick={onRefresh}
              />
            </div>
          </>
        )}
      </div>
    </details>
  );
}
