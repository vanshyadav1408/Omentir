export const APP_THEMES = [
  { id: "midnight", name: "Midnight" },
  { id: "light", name: "Light" },
  { id: "graphite", name: "Graphite" },
  { id: "violet", name: "Violet" },
  { id: "ocean", name: "Ocean" },
  { id: "forest", name: "Forest" },
  { id: "olive", name: "Olive" },
  { id: "rose", name: "Rose" },
  { id: "ember", name: "Ember" },
  { id: "mocha", name: "Mocha" },
] as const;

export type AppTheme = (typeof APP_THEMES)[number]["id"];
export const DEFAULT_APP_THEME = "midnight";

export function isAppTheme(value: unknown): value is AppTheme {
  return APP_THEMES.some(({ id }) => id === value);
}
