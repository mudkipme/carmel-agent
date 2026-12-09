import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ClipboardPasteIcon,
  CopyIcon,
  GlobeIcon,
  KeyboardIcon,
  RotateCwIcon,
} from "lucide-react";
import type { AgentConfig } from "@carmel-agent/shared";
import { toast } from "sonner";
import { AgentRequestArea, BrowserRequestCard } from "@/components/chat/AgentRequestCard";
import { ActionBtn, IconBtn } from "@/components/chat/ui-kit";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useAgentBrowser } from "@/hooks/use-agent-browser";
import { browserAddress, browserModifiers, browserPoint } from "@/lib/browser-input";
import { errorMessage } from "@/lib/errors";

const TOP = { position: "top-center" as const };

export function BrowserPanel({ agent }: { agent: AgentConfig }) {
  const { i18n } = useLingui();
  const browser = useAgentBrowser(agent.id);
  const { send, frame, hasControl, control } = browser;
  const image = useRef<HTMLImageElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const keyboard = useRef<HTMLTextAreaElement>(null);
  const clipboardBusy = useRef(false);
  const touch = useRef<{ x: number; y: number; moved: boolean } | undefined>(undefined);
  const [transferring, setTransferring] = useState(false);
  const [copiedText, setCopiedText] = useState<string>();
  const [address, setAddress] = useState("");
  const [addressError, setAddressError] = useState<string>();
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const canInput = hasControl && Boolean(frame);
  const lease = useRef({ active: canInput, revision: control.revision });
  lease.current = { active: canInput, revision: control.revision };

  useEffect(
    () => () => {
      lease.current.active = false;
    },
    [],
  );
  useEffect(() => setAddress(browser.url), [browser.url]);
  useEffect(() => {
    if (!hasControl) {
      setTyped("");
      setKeyboardOpen(false);
      setCopiedText(undefined);
    }
  }, [hasControl]);
  useEffect(() => {
    if (frame && image.current?.complete) send({ type: "ack", seq: frame.seq });
  }, [frame, send]);

  useEffect(() => {
    const el = surface.current;
    if (!el || !frame || !canInput) return;
    const onWheel = (e: WheelEvent) => {
      if (!image.current) return;
      e.preventDefault();
      const pt = browserPoint(
        e.clientX,
        e.clientY,
        image.current.getBoundingClientRect(),
        frame.metadata,
      );
      const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? frame.metadata.deviceHeight : 1;
      const clamp = (v: number) => Math.max(-10000, Math.min(10000, v * scale));
      send({
        type: "input_mouse",
        eventType: "mouseWheel",
        ...pt,
        deltaX: clamp(e.deltaX),
        deltaY: clamp(e.deltaY),
        modifiers: browserModifiers(e),
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [canInput, frame, send]);

  const sendMouse = (
    eventType: "mousePressed" | "mouseMoved" | "mouseReleased" | "mouseWheel",
    pt: { x: number; y: number },
    extra?: Partial<{
      button: "left" | "middle" | "right";
      buttons: number;
      clickCount: number;
      deltaX: number;
      deltaY: number;
      modifiers: number;
    }>,
  ) => send({ type: "input_mouse", eventType, ...pt, ...extra });

  const pointer = (
    e: PointerEvent<HTMLImageElement>,
    kind: "mousePressed" | "mouseMoved" | "mouseReleased",
  ) => {
    if (!canInput || !frame) return;
    e.preventDefault();
    const pt = browserPoint(
      e.clientX,
      e.clientY,
      e.currentTarget.getBoundingClientRect(),
      frame.metadata,
    );
    if (kind === "mousePressed") {
      keyboard.current?.focus({ preventScroll: true });
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    if (e.pointerType === "touch") {
      if (kind === "mousePressed") return void (touch.current = { ...pt, moved: false });
      const prev = touch.current;
      if (!prev) return;
      if (kind === "mouseMoved") {
        const dx = prev.x - pt.x,
          dy = prev.y - pt.y;
        if (Math.abs(dx) + Math.abs(dy) > 3 || prev.moved) {
          sendMouse("mouseWheel", pt, { deltaX: dx, deltaY: dy });
          touch.current = { ...pt, moved: true };
        }
        return;
      }
      if (!prev.moved) {
        sendMouse("mousePressed", pt, { button: "left", clickCount: 1 });
        sendMouse("mouseReleased", pt, { button: "left", clickCount: 1 });
      }
      return void (touch.current = undefined);
    }
    sendMouse(kind, pt, {
      button: e.button === 2 ? "right" : e.button === 1 ? "middle" : "left",
      buttons: e.buttons,
      clickCount: 1,
      modifiers: browserModifiers(e),
    });
  };

  const transfer = async (op: "copy" | "paste", text?: string) => {
    if (!canInput || clipboardBusy.current) return;
    const { revision } = lease.current;
    const active = () => lease.current.active && lease.current.revision === revision;
    clipboardBusy.current = true;
    setTransferring(true);
    setCopiedText(undefined);
    try {
      if (op === "paste" && text === undefined) {
        try {
          text = await navigator.clipboard.readText();
        } catch {
          if (active()) {
            setKeyboardOpen(true);
            toast.info(i18n._("Paste text into the text entry field, then select Send text."), TOP);
          }
          return;
        }
      }
      if (!active()) return;
      const result = await browser.clipboard(op, text);
      if (!active()) return;
      if (op === "copy") {
        if (!result)
          return void toast.info(i18n._("Select text in the remote page before copying."), TOP);
        try {
          await navigator.clipboard.writeText(result);
          toast.success(i18n._("Copied from browser"), TOP);
        } catch {
          if (active()) setCopiedText(result);
        }
      } else {
        setTyped("");
        toast.success(i18n._("Pasted into browser"), TOP);
      }
    } catch (error) {
      if (active()) toast.error(errorMessage(error, i18n._("Clipboard transfer failed.")), TOP);
    } finally {
      clipboardBusy.current = false;
      setTransferring(false);
    }
  };

  const key = (e: KeyboardEvent<HTMLDivElement>, eventType: "keyDown" | "keyUp") => {
    if (!canInput || e.nativeEvent.isComposing) return;
    if (e.key === "Escape" && e.shiftKey) {
      e.preventDefault();
      surface.current?.blur();
      keyboard.current?.blur();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && ["c", "v"].includes(e.key.toLowerCase())) {
      if (e.key.toLowerCase() === "v") return;
      e.preventDefault();
      if (eventType === "keyDown" && !e.repeat) void transfer("copy");
      return;
    }
    e.preventDefault();
    send({
      type: "input_keyboard",
      eventType,
      key: e.key,
      code: e.code,
      windowsVirtualKeyCode: e.keyCode,
      modifiers: browserModifiers(e),
      text:
        eventType === "keyDown" && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey
          ? e.key
          : undefined,
    });
  };

  const status = !browser.connected
    ? i18n._("Connecting")
    : hasControl
      ? i18n._("You have control")
      : control.phase === "pausing"
        ? i18n._("Pausing agent…")
        : control.controllerName
          ? i18n._("{controllerName} has control", { controllerName: control.controllerName })
          : control.phase === "waiting"
            ? i18n._("Waiting for help")
            : i18n._("Agent has control");
  const controlDisabled =
    !browser.connected ||
    control.phase === "pausing" ||
    Boolean(control.controllerName && !hasControl);
  const controlLabel = hasControl ? i18n._("Resume agent") : i18n._("Take control");
  const changeControl = () => {
    browser.clearError();
    send({ type: hasControl ? "resume" : "take_control" });
  };

  return (
    <section
      className="flex h-full min-h-0 flex-col bg-background"
      aria-label={i18n._("Agent browser")}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b p-3">
        <div className="flex min-w-0 items-center gap-2">
          <GlobeIcon className="size-4" />
          <span className="text-sm font-medium">
            <Trans>Browser</Trans>
          </span>
          <Badge variant="secondary">{status}</Badge>
        </div>
        {control.phase === "agent" && (
          <div className="flex items-center gap-1">
            <Button size="sm" disabled={controlDisabled} onClick={changeControl}>
              {controlLabel}
            </Button>
          </div>
        )}
      </div>
      <form
        className="flex items-center gap-1 border-b p-2"
        onSubmit={(e) => {
          e.preventDefault();
          try {
            send({ type: "navigate", url: browserAddress(address) });
            setAddressError(undefined);
          } catch {
            setAddressError(i18n._("Enter an HTTP or HTTPS address."));
          }
        }}
      >
        <IconBtn
          icon={ArrowLeftIcon}
          label={i18n._("Browser back")}
          disabled={!hasControl}
          onClick={() => send({ type: "back" })}
        />
        <IconBtn
          icon={ArrowRightIcon}
          label={i18n._("Browser forward")}
          disabled={!hasControl}
          onClick={() => send({ type: "forward" })}
        />
        <IconBtn
          icon={RotateCwIcon}
          label={i18n._("Reload browser page")}
          disabled={!hasControl}
          onClick={() => send({ type: "reload" })}
        />
        <Field className="min-w-0 flex-1">
          <FieldLabel htmlFor="browser-address" className="sr-only">
            <Trans>Browser address</Trans>
          </FieldLabel>
          <Input
            id="browser-address"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            readOnly={!hasControl}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={Boolean(addressError)}
            placeholder="https://example.com"
          />
        </Field>
        <Button size="sm" variant="outline" type="submit" disabled={!hasControl}>
          <Trans>Go</Trans>
        </Button>
      </form>
      {browser.tabs.length > 1 && (
        <div className="border-b p-2">
          <Select
            value={browser.tabs.find((t) => t.active)?.id ?? ""}
            disabled={!hasControl}
            onValueChange={(id) => send({ type: "tab", id })}
          >
            <SelectTrigger className="w-full" aria-label={i18n._("Browser tab")}>
              <SelectValue placeholder={i18n._("Select tab")} />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {browser.tabs.map((t) => (
                  <SelectItem key={t.id} value={t.id}>
                    {t.title || t.url || i18n._("Untitled")}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </div>
      )}
      {(browser.error || addressError) && (
        <div className="px-3 py-2">
          <Alert variant="destructive">
            <AlertTitle>
              <Trans>Browser connection</Trans>
            </AlertTitle>
            <AlertDescription>
              {addressError ?? browser.error}
              <Button variant="outline" size="sm" onClick={browser.reconnect}>
                <Trans>Reconnect</Trans>
              </Button>
            </AlertDescription>
          </Alert>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-auto p-2">
        {frame ? (
          <div
            ref={surface}
            tabIndex={canInput ? 0 : -1}
            role="application"
            aria-label={
              canInput
                ? i18n._(
                    "Remote browser. Click to focus, then type or use copy and paste shortcuts. Shift+Escape leaves the remote browser. Use the Keyboard button for text entry on mobile.",
                  )
                : i18n._("Live browser preview. Take control to interact.")
            }
            onKeyDown={(e) => key(e, "keyDown")}
            onKeyUp={(e) => key(e, "keyUp")}
            onBlur={(e) => {
              if (
                hasControl &&
                !(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))
              )
                send({ type: "release_input" });
            }}
            onPaste={(e) => {
              if (canInput) {
                e.preventDefault();
                void transfer("paste", e.clipboardData.getData("text/plain"));
              }
            }}
            onContextMenu={(e) => canInput && e.preventDefault()}
          >
            <textarea
              ref={keyboard}
              className="sr-only"
              aria-label={i18n._("Remote browser keyboard input")}
              tabIndex={-1}
              autoComplete="off"
              value=""
              onChange={() => {}}
              onBeforeInput={(e) => e.preventDefault()}
            />
            <img
              ref={image}
              src={`data:image/${frame.data.startsWith("iVBOR") ? "png" : "jpeg"};base64,${frame.data}`}
              alt={i18n._("Live page in the agent's browser")}
              className="block h-auto w-full select-none"
              style={{ touchAction: canInput ? "none" : "auto" }}
              draggable={false}
              onLoad={() => send({ type: "ack", seq: frame.seq })}
              onError={() => send({ type: "ack", seq: frame.seq })}
              onPointerDown={(e) => pointer(e, "mousePressed")}
              onPointerMove={(e) => pointer(e, "mouseMoved")}
              onPointerUp={(e) => pointer(e, "mouseReleased")}
              onPointerCancel={(e) => {
                touch.current = undefined;
                pointer(e, "mouseReleased");
              }}
            />
          </div>
        ) : (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <GlobeIcon />
              </EmptyMedia>
              <EmptyTitle>
                {browser.connected
                  ? i18n._("Waiting for the page")
                  : i18n._("Connecting to the browser")}
              </EmptyTitle>
              {!browser.connected && (
                <EmptyDescription>
                  <Trans>Reconnecting preserves the agent’s browser and saved sign-ins.</Trans>
                </EmptyDescription>
              )}
            </EmptyHeader>
          </Empty>
        )}
      </div>
      {keyboardOpen && hasControl && (
        <form
          className="flex items-end gap-2 border-t p-3"
          onSubmit={(e) => {
            e.preventDefault();
            void transfer("paste", typed);
          }}
        >
          <Field className="min-w-0 flex-1">
            <FieldLabel htmlFor="browser-text">
              <Trans>Type into the focused browser field</Trans>
            </FieldLabel>
            <Textarea
              id="browser-text"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
            />
          </Field>
          <Button type="submit" size="sm" disabled={!typed || transferring}>
            <Trans>Send text</Trans>
          </Button>
        </form>
      )}
      {copiedText !== undefined && hasControl && (
        <Field className="p-3">
          <FieldLabel htmlFor="browser-copied-text">
            <Trans>Copy from browser</Trans>
          </FieldLabel>
          <p className="text-xs text-muted-foreground">
            <Trans>
              Clipboard access is blocked. Select this text and copy it using your device’s copy
              command.
            </Trans>
          </p>
          <Textarea
            id="browser-copied-text"
            value={copiedText}
            readOnly
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
          />
          <Button variant="outline" size="sm" onClick={() => setCopiedText(undefined)}>
            <Trans>Dismiss</Trans>
          </Button>
        </Field>
      )}
      {control.phase !== "agent" && (
        <AgentRequestArea>
          <BrowserRequestCard
            control={control}
            hasControl={hasControl}
            actionLabel={controlLabel}
            disabled={controlDisabled}
            onAction={changeControl}
          />
        </AgentRequestArea>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t px-3 py-2">
        <span className="text-xs text-muted-foreground">
          {agent.shared
            ? i18n._("Shared agent · Shared sign-ins")
            : i18n._("Agent profile · Sign-ins retained")}
        </span>
        <div className="flex flex-wrap items-center gap-1">
          <ActionBtn
            icon={CopyIcon}
            disabled={!canInput || transferring}
            label={<Trans>Copy selection</Trans>}
            onClick={() => void transfer("copy")}
          />
          <ActionBtn
            icon={ClipboardPasteIcon}
            disabled={!canInput || transferring}
            label={<Trans>Paste</Trans>}
            onClick={() => void transfer("paste")}
          />
          <ActionBtn
            icon={KeyboardIcon}
            disabled={!canInput}
            aria-pressed={keyboardOpen}
            label={<Trans>Keyboard</Trans>}
            onClick={() => setKeyboardOpen((o) => !o)}
          />
        </div>
      </div>
    </section>
  );
}
