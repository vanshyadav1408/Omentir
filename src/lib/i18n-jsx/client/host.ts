import * as React from "react";
import { createElement, type FunctionComponent } from "react";
import { localePath } from "@/app/site-locale";
import { reportMissingText, useSiteLocale } from "@/app/site-locale-context";
import type { JsxProps } from "../hook";
import { TEXT_ATTRIBUTES, translateElement, type Lookup } from "../translate";

/**
 * The page's language for a client component, without the component asking.
 *
 * A server render knows its language while it creates elements. A client
 * component does not: its language comes from context, which can only be read
 * while a component renders. So an element that carries text is swapped for a
 * stand-in component that renders the same element, reads the language, and
 * translates the text and the link. On an English page it adds nothing but
 * that read.
 *
 * A file opts in with one line at its top:
 *   /** @jsxImportSource @/lib/i18n-jsx/client *\/
 * A component that both server and client components use can opt in too. In
 * a server render there is no context to read, and the server's own hook has
 * already done the work (see jsx-runtime.ts beside this file), so the element
 * is left as it is.
 */
const CAN_READ_CONTEXT = typeof (React as { useContext?: unknown }).useContext === "function";

const standIns = new Map<unknown, FunctionComponent<JsxProps>>();

function standInFor(type: unknown) {
  let standIn = standIns.get(type);
  if (!standIn) {
    standIn = function InPageLanguage(props: JsxProps) {
      const { locale, messages } = useSiteLocale();
      if (locale === "en") return createElement(type as string, props);
      const lookup: Lookup = (english, kind) => {
        const translated = messages[english];
        if (translated === undefined && kind) reportMissingText(english);
        return translated;
      };
      return createElement(type as string, translateElement(type, props, lookup, (href) => localePath(locale, href)));
    };
    standIns.set(type, standIn);
  }
  return standIn;
}

function hasText(children: unknown) {
  return typeof children === "string" || (Array.isArray(children) && children.some((child) => typeof child === "string"));
}

/** `type`, or its stand-in when the element has text or a link to translate.
 *  Text given to another component is left for the element that shows it. */
export function typeInPageLanguage(type: unknown, props: unknown) {
  if (!CAN_READ_CONTEXT || !props || typeof props !== "object") return type;
  const element = props as JsxProps;
  const carries =
    typeof element.href === "string" ||
    (typeof type === "string" &&
      (hasText(element.children) || TEXT_ATTRIBUTES.some((attribute) => typeof element[attribute] === "string")));
  return carries ? standInFor(type) : type;
}
