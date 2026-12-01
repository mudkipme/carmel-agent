import { useLingui } from "@lingui/react";
import type { AgentMessage } from "@carmel-agent/shared/pi";
import {
  CheckIcon,
  CopyIcon,
  GitForkIcon,
  LinkIcon,
  PencilIcon,
  RotateCcwIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { copyText, getMessageText } from "./chat-utils";
import {
  isEditableAssistantMessage,
  isUserMessage,
  resolveCarmelLinks,
} from "@carmel-agent/shared";

type MessageActionsProps = {
  message: AgentMessage;
  permalink?: string;
  onEdit?: (message: AgentMessage) => void;
  onRetry?: (message: AgentMessage) => void;
  onFork?: (message: AgentMessage) => void;
};

export function MessageActions({
  message,
  permalink,
  onEdit,
  onRetry,
  onFork,
}: MessageActionsProps) {
  const { i18n } = useLingui();
  const [copied, setCopied] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timeout = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timeout);
  }, [copied]);
  useEffect(() => {
    if (!linkCopied) return;
    const timeout = window.setTimeout(() => setLinkCopied(false), 2000);
    return () => window.clearTimeout(timeout);
  }, [linkCopied]);
  const copyValue = resolveCarmelLinks(getMessageText(message), "");
  const isUser = isUserMessage(message);
  const canEdit = isUser || isEditableAssistantMessage(message);

  return (
    <div className="coarse-pointer-visible flex h-6 items-center gap-1 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
      {copyValue ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          title={copied ? i18n._("Copied") : i18n._("Copy message")}
          aria-label={copied ? i18n._("Copied") : i18n._("Copy message")}
          onClick={() =>
            void copyText(copyValue)
              .then(() => setCopied(true))
              .catch(() => toast.error(i18n._("Unable to copy message")))
          }
        >
          {copied ? <CheckIcon /> : <CopyIcon />}
        </Button>
      ) : null}
      {permalink ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          title={linkCopied ? i18n._("Link copied") : i18n._("Copy link")}
          aria-label={linkCopied ? i18n._("Link copied") : i18n._("Copy link")}
          onClick={() =>
            void copyText(permalink)
              .then(() => setLinkCopied(true))
              .catch(() => toast.error(i18n._("Unable to copy link")))
          }
        >
          {linkCopied ? <CheckIcon /> : <LinkIcon />}
        </Button>
      ) : null}
      {onFork ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          title={i18n._("Fork from this message")}
          aria-label={i18n._("Fork from this message")}
          onClick={() => onFork(message)}
        >
          <GitForkIcon />
        </Button>
      ) : null}
      {onEdit && canEdit ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          title={i18n._("Edit message")}
          aria-label={i18n._("Edit message")}
          onClick={() => onEdit(message)}
        >
          <PencilIcon />
        </Button>
      ) : null}
      {onRetry && isUser ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          title={i18n._("Retry from this message")}
          aria-label={i18n._("Retry from this message")}
          onClick={() => onRetry(message)}
        >
          <RotateCcwIcon />
        </Button>
      ) : null}
    </div>
  );
}
