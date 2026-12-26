import { t } from "@lingui/core/macro";
import { toast } from "sonner";
import type { Desktop } from "./desktop.ts";

export function startDownload(desktop: Desktop, environmentId: string, path: string) {
  const id = crypto.randomUUID();
  toast.loading(t`Downloading…`, { id });
  desktop.download({ id, environmentId, path });
}

export function showFinishedDownloads(desktop: Desktop) {
  desktop.onDownloaded(({ id, result }) => {
    if (!result.ok) toast.error(t`The download failed.`, { id, description: result.error.detail });
    else
      toast.success(t`Saved to Downloads.`, {
        id,
        action: {
          label: t`Show`,
          onClick: () => void desktop.showFile({ file: result.value }),
        },
      });
  });
}
