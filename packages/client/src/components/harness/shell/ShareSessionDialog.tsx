import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import type { SessionMetadata, SessionShare } from "@carmel-agent/shared";
import { useEffect, useState } from "react";
import { CopyButton } from "@/components/harness/form-primitives";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { clientHost } from "@/lib/client-host";
import { showError } from "@/lib/errors";
import { formatRelativeTime } from "@/lib/utils";

export function ShareSessionDialog({
  session,
  open,
  onOpenChange,
}: {
  session: SessionMetadata;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { i18n } = useLingui();
  const [share, setShare] = useState<SessionShare | null>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    let current = true;
    setShare(undefined);
    api.getSessionShare(session.id).then(
      (value) => current && setShare(value),
      (error) => {
        if (!current) return;
        onOpenChange(false);
        showError(i18n._("Unable to load sharing settings"), error);
      },
    );
    return () => {
      current = false;
    };
  }, [i18n, onOpenChange, open, session.id]);

  const run = async (action: () => Promise<SessionShare | null>, failure: string) => {
    setBusy(true);
    try {
      setShare(await action());
    } catch (error) {
      showError(failure, error);
    } finally {
      setBusy(false);
    }
  };
  const url = share ? `${clientHost.webOrigin}/share/${share.token}` : "";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            <Trans>Share conversation</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>
              Anyone with the link can read the messages and answers, but not the agent's work.
              Later messages are added only when you update the link.
            </Trans>
          </DialogDescription>
        </DialogHeader>
        {share && (
          <div className="flex min-w-0 flex-col gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <Input
                readOnly
                value={url}
                aria-label={i18n._("Public link")}
                onFocus={(e) => e.currentTarget.select()}
              />
              <CopyButton
                text={url}
                variant="outline"
                size="sm"
                label={<Trans>Copy</Trans>}
                copiedLabel={<Trans>Copied</Trans>}
              />
            </div>
            <p className="text-xs text-muted-foreground">
              <Trans>Updated {formatRelativeTime(share.updatedAt)}</Trans>
            </p>
          </div>
        )}
        <DialogFooter>
          {share ? (
            <>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void run(
                    () => api.unshareSession(session.id).then(() => null),
                    i18n._("Unable to stop sharing"),
                  )
                }
              >
                <Trans>Stop sharing</Trans>
              </Button>
              <Button
                disabled={busy}
                onClick={() =>
                  void run(() => api.shareSession(session.id), i18n._("Unable to update link"))
                }
              >
                <Trans>Update link</Trans>
              </Button>
            </>
          ) : (
            <Button
              disabled={busy || share === undefined}
              onClick={() =>
                void run(() => api.shareSession(session.id), i18n._("Unable to create link"))
              }
            >
              <Trans>Create link</Trans>
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
