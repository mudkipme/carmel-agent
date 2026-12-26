import { Trans } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { RuntimeId, RuntimeStatus } from "../shared/types.ts";
import { useDesktop } from "./desktop.ts";
import { runtimeNames, useMessages } from "./messages.ts";

const none = "none";

export function useRuntimes() {
  const desktop = useDesktop();
  const [runtimes, setRuntimes] = useState<RuntimeStatus[]>();
  useEffect(() => {
    void desktop.detectRuntimes(undefined).then(setRuntimes);
  }, [desktop]);
  return runtimes;
}

export function RuntimeField({
  runtimes,
  value,
  onChange,
}: {
  runtimes: RuntimeStatus[];
  value: RuntimeId | undefined;
  onChange: (value: RuntimeId | undefined) => void;
}) {
  const messages = useMessages();
  const selected = runtimes.find(({ id }) => id === value);
  return (
    <Field>
      <FieldLabel htmlFor="runtime">
        <Trans>Container runtime</Trans>
      </FieldLabel>
      <Select
        value={value ?? none}
        onValueChange={(next) => onChange(next === none ? undefined : (next as RuntimeId))}
      >
        <SelectTrigger id="runtime" className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent position="popper">
          {runtimes.map(({ id, version }) => (
            <SelectItem key={id} value={id}>
              {runtimeNames[id]} {version}
            </SelectItem>
          ))}
          <SelectItem value={none}>
            <Trans>None</Trans>
          </SelectItem>
        </SelectContent>
      </Select>
      {!value && (
        <FieldDescription>
          <Trans>Commands, the browser, and Knowledge will not be available.</Trans>
        </FieldDescription>
      )}
      {selected?.reason && (
        <FieldDescription>{messages.error({ code: selected.reason })}</FieldDescription>
      )}
      {selected?.state === "missing" && selected.installs && (
        <FieldDescription>
          <Trans>
            Setup asks for administrator approval to install{" "}
            <code className="font-mono select-text">{selected.installs}</code>
          </Trans>
        </FieldDescription>
      )}
    </Field>
  );
}
