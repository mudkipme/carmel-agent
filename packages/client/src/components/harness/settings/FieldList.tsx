import { Trans } from "@lingui/react/macro";
import { Trash2Icon } from "lucide-react";
import { isValidElement, type ComponentProps, type ReactNode } from "react";
import {
  FormField,
  SelectField,
  ToggleRow,
  type SelectOption,
} from "@/components/harness/form-primitives";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

export type FieldSpec = {
  id?: string;
  key?: string;
  name?: string;
  label?: ReactNode;
  desc?: ReactNode;
  as?: "input" | "textarea" | "select" | "toggle" | "switch";
  options?: readonly SelectOption[];
  value?: string | number;
  checked?: boolean;
  disabled?: boolean;
  onChange?: (value: never) => void;
  fieldClassName?: string;
  triggerClassName?: string;
  [prop: string]: unknown;
};

export type FieldEntry = false | null | undefined | "" | FieldSpec | ReactNode;

export function FieldList<T extends Record<string, unknown>>({
  fields,
  state,
  className,
  bare,
}: {
  fields: readonly FieldEntry[];
  state?: readonly [T, (patch: Partial<T>) => void];
  className?: string;
  bare?: boolean;
}) {
  const [draft, patch] = state ?? [];
  const nodes = fields.map((entry, i) => {
    if (!entry) return null;
    if (isValidElement(entry) || typeof entry !== "object") return entry;
    const f = entry as FieldSpec;
    const key = f.key ?? f.id ?? f.name ?? String(i);
    const val = f.name && draft ? draft[f.name] : undefined;
    const set = (v: unknown) =>
      f.onChange
        ? (f.onChange as (x: unknown) => void)(v)
        : f.name && patch?.({ [f.name]: v } as Partial<T>);

    if (f.as === "toggle")
      return (
        <ToggleRow
          key={key}
          label={f.label as string}
          description={f.desc as string | undefined}
          checked={Boolean(f.checked ?? val)}
          onCheckedChange={set}
        />
      );
    if (f.as === "switch") {
      const row = (
        <Field key={key} orientation="horizontal">
          <Switch
            id={f.id}
            checked={Boolean(f.checked ?? val)}
            disabled={f.disabled}
            onCheckedChange={set}
          />
          <FieldLabel htmlFor={f.id}>{f.label}</FieldLabel>
        </Field>
      );
      return f.desc ? (
        <Field key={key}>
          {row}
          <FieldDescription>{f.desc}</FieldDescription>
        </Field>
      ) : (
        row
      );
    }
    if (f.as === "select") {
      const { as: _, key: _k, name: _n, desc, value, onChange: _c, options, label, ...rest } = f;
      return (
        <SelectField
          key={key}
          label={label}
          description={desc}
          value={String(value ?? val ?? "")}
          options={options ?? []}
          onValueChange={set}
          {...(rest as Partial<ComponentProps<typeof SelectField>>)}
        />
      );
    }
    const {
      as,
      key: _k,
      name: _n,
      label,
      desc,
      fieldClassName,
      id,
      value,
      onChange: _c,
      checked: _ch,
      options: _o,
      triggerClassName: _tc,
      ...rest
    } = f;
    const Control = (as === "textarea" ? Textarea : Input) as typeof Input;
    return (
      <FormField key={key} htmlFor={id} label={label} description={desc} className={fieldClassName}>
        {(controlId) => (
          <Control
            id={controlId}
            value={(value ?? val ?? "") as string | number}
            onChange={f.onChange || f.name ? (e) => set(e.target.value) : undefined}
            {...(rest as ComponentProps<typeof Input>)}
          />
        )}
      </FormField>
    );
  });
  return bare ? <>{nodes}</> : <FieldGroup className={className}>{nodes}</FieldGroup>;
}

export function Notice({
  title,
  children,
  destructive,
}: {
  title: ReactNode;
  children: ReactNode;
  destructive?: boolean;
}) {
  return (
    <Alert variant={destructive ? "destructive" : "default"}>
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

export function FormActions({
  onCancel,
  onSubmit,
  submitLabel,
  submitType = "button",
  submitVariant,
  size = "sm",
  busy,
  disabled,
  className = "flex justify-end gap-2",
  extra,
}: {
  onCancel?: () => void;
  onSubmit?: () => void;
  submitLabel: ReactNode;
  submitType?: "button" | "submit";
  submitVariant?: ComponentProps<typeof Button>["variant"];
  size?: ComponentProps<typeof Button>["size"];
  busy?: boolean;
  disabled?: boolean;
  className?: string;
  extra?: ReactNode;
}) {
  return (
    <div className={className}>
      {onCancel ? (
        <Button type="button" variant="ghost" size={size} disabled={busy} onClick={onCancel}>
          <Trans>Cancel</Trans>
        </Button>
      ) : null}
      <Button
        type={submitType}
        variant={submitVariant}
        size={size}
        disabled={busy || disabled}
        onClick={onSubmit}
      >
        {submitLabel}
      </Button>
      {extra}
    </div>
  );
}

export function ResourceListSection<T>({
  description,
  beforeList,
  items,
  loading,
  empty,
  itemKey,
  renderItem,
  afterList,
  error,
}: {
  description?: ReactNode;
  beforeList?: ReactNode;
  items?: readonly T[];
  loading?: boolean;
  empty?: ReactNode;
  itemKey: (item: T) => string;
  renderItem: (item: T) => ReactNode;
  afterList?: ReactNode;
  error?: string | null;
}) {
  return (
    <section className="grid gap-4">
      {description ? <p className="text-sm text-muted-foreground">{description}</p> : null}
      {beforeList}
      {loading ? (
        <p className="text-sm text-muted-foreground">
          <Trans>Loading…</Trans>
        </p>
      ) : items?.length ? (
        <ul className="grid gap-2">
          {items.map((item) => (
            <li key={itemKey(item)}>{renderItem(item)}</li>
          ))}
        </ul>
      ) : items && empty ? (
        <p className="text-sm text-muted-foreground">{empty}</p>
      ) : null}
      {afterList}
      {error ? <p className="text-sm text-destructive">{error}</p> : null}
    </section>
  );
}

export function ResourceListRow({
  icon,
  title,
  subtitle,
  actions,
  onClick,
  onDelete,
  deleteTitle,
  deleteDisabled,
  align = "center",
  className,
}: {
  icon?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  onClick?: () => void;
  onDelete?: () => void;
  deleteTitle?: string;
  deleteDisabled?: boolean;
  align?: "center" | "start";
  className?: string;
}) {
  const inner = (
    <>
      {icon}
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm">{title}</div>
        {subtitle ? <div className="text-xs text-muted-foreground">{subtitle}</div> : null}
      </div>
    </>
  );
  return (
    <div
      className={cn(
        "flex justify-between gap-3 rounded-md border px-3 py-2",
        align === "start" ? "items-start py-3" : "items-center",
        onClick && "gap-2 bg-card p-1 pr-2",
        className,
      )}
    >
      {onClick ? (
        <button
          type="button"
          onClick={onClick}
          className="min-w-0 flex-1 rounded-sm px-2 py-1.5 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
        >
          {inner}
        </button>
      ) : (
        <div className={cn("flex min-w-0 flex-1 gap-2", align === "center" && "items-center")}>
          {inner}
        </div>
      )}
      <div className="flex shrink-0 items-center gap-1">
        {actions}
        {onDelete ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={deleteDisabled}
            title={deleteTitle}
            onClick={onDelete}
          >
            <Trash2Icon />
          </Button>
        ) : null}
      </div>
    </div>
  );
}
