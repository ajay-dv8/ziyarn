"use client";

import { useCallback, useEffect, useState } from "react";

import { ChatWidget } from "@/components/widget/chat-widget";

/**
 * The framed surface. `/embed/[slug]` renders this page; the widget script
 * shows the iframe only after its launcher is clicked, and hides it again when
 * the chat posts `ziyarn:close`.
 *
 * The page paints no background of its own: the script's overlay is a light
 * frosted glass veil, and the iframe must stay transparent for the frosted
 * host page to show through — hence the body override below.
 *
 * The root layout's next-themes provider resolves the owner's OS theme and
 * adds class="dark" to every page it wraps, including this one. `.dark` sets
 * `color-scheme: dark`, and a transparent iframe document under a dark color
 * scheme gets the UA's OPAQUE dark canvas — the whole frame renders as a
 * solid black slab instead of showing the host page. Forcing light here pins
 * the iframe canvas to transparency on any device theme.
 *
 * The close button is deliberately absent when the page is opened directly:
 * there is no host page to return to.
 */
export function SleekEmbed({ slug, secret }: { slug: string; secret: string }) {
  const [embedded, setEmbedded] = useState(false);
  const [identityToken, setIdentityToken] = useState<string | null>(null);

  // Production keeps the plan gate. Development skips it so the surface can be
  // exercised against any scratch domain without rewriting that domain's saved
  // widget style (the dashboard preview does the same in `preview` mode).
  const enforcePlan = process.env.NODE_ENV === "production";

  useEffect(() => {
    const isEmbedded = window.parent !== window;
    setEmbedded(isEmbedded);
    if (!isEmbedded) return undefined;

    window.parent.postMessage({ type: "ziyarn:ready" }, "*");
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window.parent) return;
      const data = event.data as { type?: unknown; token?: unknown };
      if (data?.type !== "ziyarn:identity") return;
      setIdentityToken(typeof data.token === "string" ? data.token : null);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const close = useCallback(() => {
    if (window.parent !== window) {
      window.parent.postMessage({ type: "ziyarn:close" }, "*");
    }
  }, []);

  const identityExpired = useCallback(() => {
    if (window.parent !== window) {
      window.parent.postMessage({ type: "ziyarn:identity-expired" }, "*");
    }
  }, []);

  return (
    <>
      {/* Core globals paint <body> opaque (bg-background); an opaque iframe
          document would hide the host page the glass veil frosts. The
          color-scheme pin defeats the canvas rule that .dark (set by
          next-themes on dark-OS devices) would otherwise impose. */}
      <style>
        {`html,body{background:transparent;height:100%}:root{color-scheme:light !important}@media (max-width:480px){html,body{overflow:hidden}}`}
      </style>
      <main className="relative flex flex-col min-h-dvh items-baseline justify-end overflow-hidden py-1 px-0.5 md:px-4 md:py-8 max-[480px]:h-full max-[480px]:min-h-0 max-[480px]:p-0">
        <ChatWidget
          className="relative z-10"
          mode="embed"
          slug={slug}
          secret={secret}
          identityToken={identityToken}
          onIdentityExpired={identityExpired}
          enforcePlan={enforcePlan}
          onClose={embedded ? close : undefined}
        />
        <p className="self-center mt-0.5 md:mt-1 text-xs text-gray-500 max-[480px]:hidden">
          Powered by Ziyarn
        </p>
      </main>
    </>
  );
}
