import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import type { KnowledgeSettings } from "@carmel-agent/shared";
import { MoreHorizontalIcon, RefreshCwIcon } from "lucide-react";
import type { ReactNode } from "react";
import { MenuBtn } from "@/components/chat/ui-kit";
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
import { FormField, SelectField } from "./form-primitives";

export type SearchMode = "fast" | "semantic" | "deep";
export type IndexStatusInfo = {
  state: string;
  documents: number;
  error?: string | null;
  needsEmbedding?: number;
  backend?: string | null;
  devices?: readonly string[];
  lastUpdatedAt?: number | null;
};
export type IndexMaintenanceHandlers = {
  onRefresh: () => void;
  onBuildEmbeddings: () => void;
  onPrepareDeepSearch: () => void;
};

const ACCEL_OPTIONS = (["auto", "cpu", "vulkan", "cuda"] as const).map((value) => ({
  value,
  label: value,
}));
const maintenanceItems = (h: IndexMaintenanceHandlers) => [
  {
    key: "refresh",
    label: <Trans>Refresh index</Trans>,
    icon: RefreshCwIcon,
    onSelect: h.onRefresh,
  },
  { key: "embeddings", label: <Trans>Build embeddings</Trans>, onSelect: h.onBuildEmbeddings },
  { key: "deep", label: <Trans>Prepare deep search</Trans>, onSelect: h.onPrepareDeepSearch },
];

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
            <Trans>Deep</Trans>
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
        {status.backend && (
          <span>
            {status.backend}
            {status.devices?.length ? ` · ${status.devices.join(", ")}` : ""}
          </span>
        )}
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

export function IndexActionsMenu({
  disabled,
  ...handlers
}: IndexMaintenanceHandlers & { disabled?: boolean }) {
  const { i18n } = useLingui();
  return (
    <MenuBtn
      icon={MoreHorizontalIcon}
      size="icon"
      label={i18n._("Index actions")}
      disabled={disabled}
      items={maintenanceItems(handlers)}
    />
  );
}

export function RetrievalIndexPanel({
  enabled,
  acceleration,
  status,
  embeddingModel,
  busy,
  onToggleEnabled,
  onChangeAcceleration,
  ...handlers
}: IndexMaintenanceHandlers & {
  enabled: boolean;
  acceleration: KnowledgeSettings["acceleration"];
  status: IndexStatusInfo;
  embeddingModel: string;
  busy: boolean;
  onToggleEnabled: (enabled: boolean) => void;
  onChangeAcceleration: (acceleration: KnowledgeSettings["acceleration"]) => void;
}) {
  const working = busy || status.state === "updating" || status.state === "embedding";
  return (
    <details>
      <summary className="cursor-pointer text-sm">
        <Trans>Search and indexing</Trans>
      </summary>
      <div className="mt-3 flex flex-col gap-3">
        <FieldGroup>
          <Field orientation="horizontal">
            <FieldLabel htmlFor="memory-indexing">
              <Trans>Memory indexing</Trans>
            </FieldLabel>
            <Switch
              id="memory-indexing"
              checked={enabled}
              disabled={busy}
              onCheckedChange={onToggleEnabled}
            />
          </Field>
          {enabled && (
            <SelectField
              label={<Trans>Acceleration</Trans>}
              value={acceleration}
              onValueChange={(v) => onChangeAcceleration(v as KnowledgeSettings["acceleration"])}
              options={ACCEL_OPTIONS}
              disabled={busy}
            />
          )}
        </FieldGroup>
        {enabled && (
          <>
            <p className="text-sm text-muted-foreground" role="status">
              {statusLabel(status.state)} · <Trans>{status.documents} documents</Trans>
            </p>
            <p className="break-all text-xs text-muted-foreground">{embeddingModel}</p>
            {status.error && (
              <Alert>
                <AlertDescription>{status.error}</AlertDescription>
              </Alert>
            )}
            <div className="flex flex-wrap gap-2">
              {maintenanceItems(handlers).map((item) => (
                <Button
                  key={item.key}
                  size="sm"
                  variant="outline"
                  disabled={working}
                  onClick={item.onSelect}
                >
                  {item.label}
                </Button>
              ))}
            </div>
          </>
        )}
      </div>
    </details>
  );
}
