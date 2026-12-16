import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import type { SharedConversation } from "@carmel-agent/shared";
import { Loader2Icon } from "lucide-react";
import { useEffect, useState } from "react";
import { BrowserRouter, Route, Routes, useParams } from "react-router-dom";
import { GenerativeUiContext } from "@/components/chat/generative-ui-context";
import { MarkdownContent } from "@/components/chat/MarkdownContent";
import { ImagePreviewList } from "@/components/chat/ToolCallView";
import { Splash } from "@/components/harness/Splash";
import { api, ApiError } from "@/lib/api";

export function SharedConversationApp() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/share/:token" element={<SharedConversationPage />} />
        <Route path="*" element={<LeaveSharedConversation />} />
      </Routes>
    </BrowserRouter>
  );
}

/** Links out of a shared conversation open the full app, which loads separately. */
function LeaveSharedConversation() {
  useEffect(() => window.location.reload(), []);
  return null;
}

const sharedView = { streaming: false };

function SharedConversationPage() {
  const { i18n } = useLingui();
  const { token = "" } = useParams();
  const [state, setState] = useState<{ data?: SharedConversation; error?: unknown }>({});

  useEffect(() => {
    const controller = new AbortController();
    setState({});
    api.getSharedConversation(token, controller.signal).then(
      (data) => setState({ data }),
      (error) => !controller.signal.aborted && setState({ error }),
    );
    return () => controller.abort();
  }, [token]);

  useEffect(() => {
    if (state.data) document.title = state.data.title;
  }, [state.data]);

  if (state.error)
    return state.error instanceof ApiError && state.error.status === 404 ? (
      <Splash
        title={i18n._("Conversation unavailable")}
        detail={i18n._("This link was removed or never existed.")}
      />
    ) : (
      <Splash
        title={i18n._("Can't reach Carmel Agent")}
        detail={i18n._("Check your connection, then reload this page.")}
      />
    );

  const data = state.data;
  if (!data)
    return (
      <main className="flex min-h-dvh items-center justify-center bg-background">
        <Loader2Icon
          aria-label={i18n._("Loading")}
          className="size-5 animate-spin text-muted-foreground motion-reduce:animate-none"
        />
      </main>
    );

  return (
    <main className="h-[var(--app-height)] overflow-y-auto bg-background">
      <article className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-8 sm:py-12">
        <header className="flex min-w-0 flex-col gap-1 px-3">
          <h1 className="text-xl font-semibold break-words">{data.title}</h1>
          <p className="text-sm text-muted-foreground">
            {[
              data.agentName,
              new Date(data.sharedAt).toLocaleDateString(i18n.locale, { dateStyle: "medium" }),
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </header>
        <div className="flex min-w-0 flex-col gap-5">
          {data.messages.map((message, i) =>
            message.role === "user" ? (
              <div key={i} className="flex min-w-0 justify-end px-3">
                <div className="min-w-0 max-w-[92%] rounded-2xl rounded-tr-md border border-border/50 bg-secondary px-3 py-2 text-sm sm:max-w-[85%]">
                  {message.skill && (
                    <div className="text-sm font-medium">
                      <Trans>Using skill: {message.skill}</Trans>
                    </div>
                  )}
                  {message.text && <MarkdownContent content={message.text} />}
                  <ImagePreviewList
                    images={message.images}
                    alt={i18n._("Image")}
                    caption={i18n._("Image")}
                    className={message.text || message.skill ? "mt-3" : undefined}
                  />
                </div>
              </div>
            ) : (
              <div key={i} className="flex min-w-0 flex-col gap-3 px-3 text-sm">
                {message.text && (
                  <GenerativeUiContext value={data.generativeUiEnabled ? sharedView : null}>
                    <MarkdownContent content={message.text} />
                  </GenerativeUiContext>
                )}
                <ImagePreviewList
                  images={message.images}
                  alt={i18n._("Image")}
                  caption={i18n._("Image")}
                />
              </div>
            ),
          )}
        </div>
      </article>
    </main>
  );
}
