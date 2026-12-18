import { Fragment, jsxDEV as reactJsxDEV } from "react/jsx-dev-runtime";
import { applyJsxPropsHook } from "../hook";
import { typeInPageLanguage } from "./host";

export type { JSX } from "react/jsx-runtime";
export { Fragment };

// React's development runtime takes extra arguments after the key, and their
// number has changed between releases, so they are passed along as they come.
export const jsxDEV = ((type: unknown, props: unknown, ...rest: unknown[]) =>
  (reactJsxDEV as (...args: unknown[]) => unknown)(
    typeInPageLanguage(type, props),
    applyJsxPropsHook(type, props),
    ...rest,
  )) as typeof reactJsxDEV;
