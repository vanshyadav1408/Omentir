import { Fragment, jsx as reactJsx, jsxs as reactJsxs } from "react/jsx-runtime";
import { applyJsxPropsHook } from "../hook";
import { typeInPageLanguage } from "./host";

export type { JSX } from "react/jsx-runtime";
export { Fragment };

type ElementType = Parameters<typeof reactJsx>[0];

// In a server render the hook translates and the type is left alone. In a
// client render there is no hook, and the type's stand-in translates.
export const jsx: typeof reactJsx = (type, props, key) =>
  reactJsx(typeInPageLanguage(type, props) as ElementType, applyJsxPropsHook(type, props), key);

export const jsxs: typeof reactJsxs = (type, props, key) =>
  reactJsxs(typeInPageLanguage(type, props) as ElementType, applyJsxPropsHook(type, props), key);
