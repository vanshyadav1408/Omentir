/**
 * One place where a page can change the props of every element it renders.
 *
 * `jsxImportSource` in tsconfig.json points JSX at the two runtime files next
 * to this one, so each element passes through `applyJsxPropsHook` on its way
 * to React. With no hook set, which is the case everywhere except while a
 * Chinese page renders on the server, props go through untouched.
 *
 * Server components and browser code are separate module instances in Next,
 * and only server code ever sets a hook (src/app/site-zh-render.ts), so the
 * browser always takes the untouched path.
 */
export type JsxProps = Record<string, unknown>;
export type JsxPropsHook = (type: unknown, props: JsxProps) => JsxProps;

let hook: JsxPropsHook | null = null;

export function setJsxPropsHook(next: JsxPropsHook) {
  hook = next;
}

export function applyJsxPropsHook<P>(type: unknown, props: P): P {
  if (!hook || !props || typeof props !== "object") return props;
  return hook(type, props as JsxProps) as P;
}
