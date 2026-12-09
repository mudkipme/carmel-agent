import type { ComponentProps, ComponentType, ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

type IconComp = ComponentType<{ className?: string; "data-icon"?: string }>;
type BtnProps = Omit<ComponentProps<typeof Button>, "children">;

export const IconBtn = ({
  icon: Icon,
  label,
  title,
  iconClass,
  size = "icon-sm",
  variant = "ghost",
  children,
  ...p
}: BtnProps & { icon: IconComp; label: string; iconClass?: string; children?: ReactNode }) => (
  <Button
    type="button"
    variant={variant}
    size={size}
    title={title ?? label}
    aria-label={label}
    {...p}
  >
    <Icon className={iconClass} />
    {children}
  </Button>
);

export const ActionBtn = ({
  icon: Icon,
  label,
  size = "sm",
  variant = "ghost",
  inlineIcon = true,
  ...p
}: BtnProps & { icon?: IconComp; label: ReactNode; inlineIcon?: boolean }) => (
  <Button type="button" variant={variant} size={size} {...p}>
    {Icon && <Icon data-icon={inlineIcon ? "inline-start" : undefined} />}
    {label}
  </Button>
);

export function Segmented<T extends string>({
  value,
  onChange,
  options,
  label,
  disabled,
  className,
}: {
  value: T;
  onChange: (value: T) => void;
  options: ReadonlyArray<{ value: T; label: ReactNode }>;
  label?: string;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <ToggleGroup
      type="single"
      variant="outline"
      value={value}
      disabled={disabled}
      aria-label={label}
      className={className}
      onValueChange={(v) => v && onChange(v as T)}
    >
      {options.map((o) => (
        <ToggleGroupItem key={o.value} value={o.value}>
          {o.label}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

export type MenuEntry =
  | "sep"
  | {
      key: string;
      label: ReactNode;
      icon?: IconComp;
      disabled?: boolean;
      destructive?: boolean;
      onSelect: () => void;
    };

export function MenuBtn({
  icon,
  label,
  items,
  size = "icon-sm",
  disabled,
  contentClass,
  triggerClass,
  open,
  onOpenChange,
  stopPropagation,
}: {
  icon: IconComp;
  label: string;
  items: readonly (MenuEntry | false | null | undefined)[];
  size?: ComponentProps<typeof Button>["size"];
  disabled?: boolean;
  contentClass?: string;
  triggerClass?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  stopPropagation?: boolean;
}) {
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger
        asChild
        onClick={stopPropagation ? (e) => e.stopPropagation() : undefined}
      >
        <IconBtn
          icon={icon}
          label={label}
          size={size}
          disabled={disabled}
          className={triggerClass}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className={contentClass}>
        <DropdownMenuGroup>
          {items.map((item, idx) =>
            !item ? null : item === "sep" ? (
              <DropdownMenuSeparator key={`sep-${idx}`} />
            ) : (
              <DropdownMenuItem
                key={item.key}
                variant={item.destructive ? "destructive" : undefined}
                disabled={item.disabled}
                onSelect={item.onSelect}
              >
                {item.icon && <item.icon />}
                {item.label}
              </DropdownMenuItem>
            ),
          )}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
