"use client";

import { createElement, useEffect, useRef } from "react";

export type ZyWidgetProps = {
  slug: string;
  secret: string;
  title?: string;
  subtitle?: string;
  color?: string;
  position?: "bottom-right" | "bottom-left";
  api?: string;
  /** Short-lived host-site pass. Memory only; never rendered into the DOM. */
  identityToken?: string | null;
  /**
   * Which widget to render. Omit for the default. The widget fails open — an
   * unknown name logs a warning and renders the default rather than breaking.
   */
  variant?: string;
};

type IdentityWidget = HTMLElement & {
  identify?: (token: string) => void;
  clearIdentity?: () => void;
};

/** Loads /widget.js once, then renders the <zy-widget> custom element. */
export function ZyWidget({
  slug,
  secret,
  title,
  subtitle,
  color,
  position,
  api,
  identityToken,
  variant,
}: ZyWidgetProps) {
  const elementRef = useRef<IdentityWidget | null>(null);

  useEffect(() => {
    if (document.querySelector('script[data-zy-widget="true"]')) return;
    const script = document.createElement("script");
    script.src = "/widget.js";
    script.defer = true;
    script.setAttribute("data-zy-widget", "true");
    document.head.appendChild(script);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const apply = () => {
      if (cancelled) return;
      const element = elementRef.current;
      if (identityToken) element?.identify?.(identityToken);
      else element?.clearIdentity?.();
    };

    // The effect can run before the custom element upgrades; calling identify
    // on an unupgraded element would silently do nothing.
    if (customElements.get("zy-widget")) {
      apply();
    } else {
      void customElements.whenDefined("zy-widget").then(apply);
    }
    return () => {
      cancelled = true;
    };
  }, [identityToken]);

  return createElement("zy-widget", {
    ref: elementRef,
    "data-slug": slug,
    "data-secret": secret,
    "data-title": title,
    "data-subtitle": subtitle,
    "data-color": color,
    "data-position": position,
    "data-api": api,
    "data-variant": variant,
  });
}
