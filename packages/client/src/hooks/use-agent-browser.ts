import { useLingui } from "@lingui/react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  browserClipboardLimit,
  type BrowserClientMessage,
  type BrowserControlState,
  type BrowserFrame,
  type BrowserServerMessage,
  type BrowserTab,
} from "@carmel-agent/shared";

type ClipReq = {
  resolve: (text: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};
type LiveState = {
  connected: boolean;
  error?: string;
  control: BrowserControlState;
  hasControl: boolean;
  frame?: BrowserFrame;
  url: string;
  tabs: BrowserTab[];
};

const INITIAL: LiveState = {
  connected: false,
  control: { phase: "agent", revision: 0 },
  hasControl: false,
  url: "",
  tabs: [],
};

export function useAgentBrowser(agentId: string) {
  const { i18n } = useLingui();
  const socket = useRef<WebSocket | undefined>(undefined);
  const pendingAck = useRef<number | undefined>(undefined);
  const clipReqs = useRef(new Map<string, ClipReq>());
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<LiveState>(INITIAL);
  const patch = useCallback((p: Partial<LiveState>) => setState((s) => ({ ...s, ...p })), []);

  const cancelClipboard = useCallback(() => {
    for (const req of clipReqs.current.values()) {
      clearTimeout(req.timer);
      req.reject(new Error(i18n._("Browser clipboard transfer was interrupted.")));
    }
    clipReqs.current.clear();
  }, [i18n]);

  const send = useCallback((msg: BrowserClientMessage) => {
    if (msg.type === "ack" && document.hidden) return void (pendingAck.current = msg.seq);
    if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify(msg));
  }, []);

  const clipboard = useCallback(
    (operation: "copy" | "paste", text = "") => {
      if (socket.current?.readyState !== WebSocket.OPEN)
        return Promise.reject(new Error(i18n._("Browser disconnected.")));
      if (text.length > browserClipboardLimit)
        return Promise.reject(
          new Error(
            i18n._("Paste at most {limit} characters at a time.", {
              limit: browserClipboardLimit.toLocaleString(i18n.locale),
            }),
          ),
        );
      const requestId = crypto.randomUUID();
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          clipReqs.current.delete(requestId);
          reject(
            new Error(
              i18n._("Clipboard transfer timed out. Reconnect the browser before trying again."),
            ),
          );
        }, 120000);
        clipReqs.current.set(requestId, { resolve, reject, timer });
        send(
          operation === "copy"
            ? { type: "clipboard", requestId, operation }
            : { type: "clipboard", requestId, operation, text },
        );
      });
    },
    [send, i18n],
  );

  useEffect(() => {
    let disposed = false,
      failures = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const onVisible = () => {
      if (!document.hidden && pendingAck.current !== undefined) {
        send({ type: "ack", seq: pendingAck.current });
        pendingAck.current = undefined;
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    const connect = () => {
      if (disposed) return;
      patch({ connected: false, hasControl: false, frame: undefined });
      pendingAck.current = undefined;
      const ws = new WebSocket(
        `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/api/browser?agent=${encodeURIComponent(agentId)}`,
      );
      socket.current = ws;
      ws.onmessage = (event) => {
        if (disposed || socket.current !== ws) return;
        let msg: BrowserServerMessage;
        try {
          msg = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (msg.type === "ready") {
          failures = 0;
          patch({ connected: true, error: undefined });
        } else if (msg.type === "control") {
          if (!msg.hasControl) cancelClipboard();
          patch({ control: msg.state, hasControl: msg.hasControl });
        } else if (msg.type === "clipboard_result") {
          const req = clipReqs.current.get(msg.requestId);
          if (!req) return;
          clearTimeout(req.timer);
          clipReqs.current.delete(msg.requestId);
          if (msg.error) req.reject(new Error(msg.error));
          else req.resolve(msg.text ?? "");
        } else if (msg.type === "frame") patch({ frame: msg });
        else if (msg.type === "tabs") patch({ tabs: msg.tabs });
        else if (msg.type === "url") patch({ url: msg.url });
        else if (msg.type === "status") {
          if (!msg.connected) cancelClipboard();
          patch({ connected: msg.connected, ...(msg.connected ? {} : { frame: undefined }) });
        } else if (msg.type === "error") patch({ error: msg.message });
      };
      ws.onclose = () => {
        if (disposed || socket.current !== ws) return;
        cancelClipboard();
        const err =
          ++failures <= 3
            ? i18n._("Browser disconnected. Reconnecting…")
            : i18n._("Browser disconnected. Reconnect when you are ready.");
        setState((s) => ({
          ...s,
          connected: false,
          hasControl: false,
          frame: undefined,
          error: failures <= 3 ? (s.error ?? err) : err,
        }));
        if (failures <= 3) retry = setTimeout(connect, Math.min(15000, failures * 2000));
      };
      ws.onerror = () => {};
    };
    connect();
    return () => {
      disposed = true;
      cancelClipboard();
      clearTimeout(retry);
      document.removeEventListener("visibilitychange", onVisible);
      socket.current?.close();
      socket.current = undefined;
    };
  }, [agentId, attempt, send, cancelClipboard, patch, i18n]);

  return {
    ...state,
    hasControl: state.hasControl && state.connected,
    send,
    clipboard,
    reconnect: () => {
      patch({ error: undefined });
      setAttempt((v) => v + 1);
    },
    clearError: () => patch({ error: undefined }),
  };
}
