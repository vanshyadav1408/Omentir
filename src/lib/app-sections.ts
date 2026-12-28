// The tabs of Settings, Assistants and Workspace, keyed by the last part of their
// URL (/settings/appearance, /workspace/<id>/team). The first one opens by default.
export const SETTINGS_SECTIONS = {
  profile: "Profile",
  appearance: "Appearance",
  automations: "Automations",
  "connected-accounts": "Connected Accounts",
  notifications: "Notifications",
  restrictions: "Restrictions",
  subscription: "Subscription",
  "data-controls": "Data Controls",
} as const;

export const ASSISTANT_SECTIONS = {
  "connected-assistants": "Connected Assistants",
  "how-to-connect": "How to Connect",
  keys: "API Keys",
  endpoints: "Endpoints",
  documentation: "Documentation",
} as const;

export const WORKSPACE_SECTIONS = {
  company: "Company",
  product: "Product",
  sales: "Sales",
  outreach: "Outreach",
  team: "Team",
  delete: "Delete Workspace",
} as const;

export function workspacePath(workspaceId: string, section = "company") {
  return `/workspace/${workspaceId}/${section}`;
}

/** The tab a path points at. A tab this person cannot see falls back to the first one. */
export function sectionFromPath<Label extends string>(
  pathname: string,
  sections: ReadonlyArray<readonly [string, Label]>,
): Label {
  const slug = pathname.split("/").at(-1);
  return (sections.find(([key]) => key === slug) ?? sections[0])[1];
}
