import { useEffect, useState, type ComponentPropsWithoutRef } from "react";
import { apiFetch } from "@/lib/api";
import { clientHost } from "@/lib/client-host";

/** An image from the server's API. */
export function ApiImage({
  src,
  ...props
}: Omit<ComponentPropsWithoutRef<"img">, "src"> & { src: string }) {
  const [loaded, setLoaded] = useState<{ src: string; url: string }>();

  useEffect(() => {
    if (!clientHost.transport) return;
    const controller = new AbortController();
    let url: string | undefined;
    void (async () => {
      const response = await apiFetch(src, { signal: controller.signal });
      const image = await response.blob();
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(image);
      setLoaded({ src, url });
    })().catch(() => {
      // An address that fails to load reports the error the way a missing image does.
      if (!controller.signal.aborted) setLoaded({ src, url: "data:," });
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [src]);

  if (!clientHost.transport) return <img {...props} src={src} />;
  return loaded?.src === src ? <img {...props} src={loaded.url} /> : null;
}
