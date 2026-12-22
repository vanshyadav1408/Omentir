"use client";

import { unwrapAction, type ActionFailure } from "@/lib/action-result";
import Link from "next/link";
import { useState, useTransition } from "react";
import { siteUrl } from "@/app/seo";
import type { AgentApiKey } from "@/lib/server/types";
import { useSidebarResource } from "@/app/use-sidebar-resource";
import { ApiKeyRowsSkeleton, ContentReveal } from "@/app/app-skeletons";
import { TextField } from "@/app/ui/text-field";
import { useBodyScrollLock } from "@/app/use-body-scroll-lock";
import { useWorkspaceTimeZone } from "@/app/workspace-time-zone";
import { formatZonedDate } from "@/lib/time-zone";
import { groupConnectedAgents, type ConnectedAgent } from "@/lib/connected-agents";

type ApiKeysViewProps = {
  agentApiKeys: AgentApiKey[];
  /** Plan has no API access: the keys section renders blurred behind an upgrade prompt. */
  locked?: boolean;
  createAgentApiKeyAction: (formData: FormData) => Promise<string | ActionFailure>;
  revokeAgentApiKeyAction: (formData: FormData) => Promise<void | ActionFailure>;
};

const ENDPOINTS = [
  { label: "Connector URL (MCP server)", value: `${siteUrl}/api/agent/v1/mcp` },
  { label: "REST base URL", value: `${siteUrl}/api/agent/v1` },
  { label: "OpenAPI schema", value: `${siteUrl}/api/agent/v1/openapi.json` },
  { label: "Authentication", value: "Sign in when prompted, or Authorization: Bearer <your-api-key>" },
];

type ConnectStep = { text: string; code?: string };
type ConnectMethod = {
  icon: string;
  title: string;
  blurb: string;
  steps: ConnectStep[];
  troubleshooting?: string[];
};

const CONNECT_METHODS: ConnectMethod[] = [
  {
    icon: "bolt",
    title: "Claude, ChatGPT, Grok & other chat apps",
    blurb: "No API key needed.",
    steps: [
      {
        text: "In Claude: Settings → Connectors → Add custom connector. In ChatGPT: Settings → Connectors → Add. In Grok: Settings → Connectors. Paste this URL:",
        code: `${siteUrl}/api/agent/v1/mcp`,
      },
      { text: "Sign in to Omentir and choose Connect workspace." },
      { text: "Turn the connector on in your chat." },
    ],
    troubleshooting: [
      "No tools after connecting: switch the connector on in the chat's tools menu, then send a new message.",
      "Sent back with an error: your plan may not include API access.",
      "Stuck on the sign-in page: sign in at omentir.com first, then add the connector again.",
    ],
  },
  {
    icon: "terminal",
    title: "Claude Code, Cursor & other MCP clients",
    blurb: "Needs a key from the API Keys tab.",
    steps: [
      {
        text: "Add Omentir to the client's MCP config (Cursor: Settings → MCP; Claude Code: ~/.claude/mcp.json or `claude mcp add`):",
        code: `{
  "mcpServers": {
    "omentir": {
      "url": "${siteUrl}/api/agent/v1/mcp",
      "headers": {
        "Authorization": "Bearer <your-key>"
      }
    }
  }
}`,
      },
      { text: "Reload the client, then ask it to run omentir_get_context." },
    ],
    troubleshooting: [
      "No Omentir tools: reload the MCP client or restart the editor.",
      "Tools appear but calls fail: check the Authorization header is exactly Bearer <your-key>.",
      "No place for headers: use the URL on its own and sign in when asked.",
    ],
  },
  {
    icon: "smart_toy",
    title: "OpenClaw, Hermes & autonomous agents",
    blurb: "Needs a key from the API Keys tab.",
    steps: [
      { text: "Give the agent this guide as its first instruction:", code: `${siteUrl}/agents.md` },
      { text: "Paste your key when it asks. Never give it your Omentir password." },
      { text: "Say \"find buyers\" when you're ready." },
    ],
    troubleshooting: [
      "It invents data: tell it to call the Omentir tools again and cite the returned fields.",
      "It creates duplicate agents: tell it to list existing agents before retrying.",
      "It cannot use MCP: have it call the REST endpoints with your key instead.",
    ],
  },
  {
    icon: "code",
    title: "Scripts & the REST API",
    blurb: "Needs a key from the API Keys tab.",
    steps: [
      {
        text: "Send your key as a Bearer token:",
        code: `curl ${siteUrl}/api/agent/v1/context \\
  -H "Authorization: Bearer <your-key>"`,
      },
      {
        text: "List lead groups:",
        code: `curl ${siteUrl}/api/agent/v1/groups \\
  -H "Authorization: Bearer <your-key>"`,
      },
      {
        text: "List discovered leads from one group:",
        code: `curl "${siteUrl}/api/agent/v1/leads?groupId=<group-id>&minFitScore=80&sortBy=fit_score_desc&limit=100" \\
  -H "Authorization: Bearer <your-key>"`,
      },
    ],
    troubleshooting: [
      "401 Bearer token required: add the Authorization header.",
      "400 Invalid payload: compare your JSON body with the OpenAPI schema.",
      "Creation timed out: list existing agents before retrying to avoid duplicates.",
    ],
  },
];

const DOCS = [
  {
    title: "Agent API and MCP",
    description: "What connected assistants can do.",
    href: "/features/agent-api-and-mcp",
  },
  {
    title: "MCP integration",
    description: "Endpoint and tools.",
    href: "/integrations/mcp",
  },
  {
    title: "agents.md",
    description: "Guide for AI agents.",
    href: "/agents.md",
  },
  {
    title: "OpenAPI schema",
    description: "REST reference.",
    href: "/api/agent/v1/openapi.json",
  },
];

const TABS = ["Connected Assistants", "How to Connect", "API Keys", "Endpoints", "Documentation"] as const;
type Tab = (typeof TABS)[number];

const selectAgentApiKeys = (data: Record<string, unknown>) =>
  (data.agentApiKeys as AgentApiKey[]) || [];

function SectionHeader({ title, description }: { title: string; description?: string }) {
  return (
    <div className="mb-5">
      <h2
        style={{ fontFamily: "var(--font-varta)" }}
        className="text-xl font-semibold tracking-tight text-zinc-950"
      >
        {title}
      </h2>
      <span className="mt-1.5 block h-0.5 w-8 rounded-full bg-[#ba3871]/60" aria-hidden />
      {description ? <p className="mt-2 text-[13px] leading-relaxed text-zinc-600">{description}</p> : null}
    </div>
  );
}

/**
 * Upgrade prompt over the blurred keys section. The blurred content underneath
 * is marked `inert`, so this card is the only thing focus or a click can reach.
 */
function KeysLockOverlay() {
  return (
    <div className="absolute inset-0 z-10 grid place-items-center px-4">
      <div className="w-full max-w-sm rounded-md border border-zinc-200 bg-white/95 p-5 text-center shadow-[0_10px_40px_rgba(15,23,42,0.12)] backdrop-blur-sm">
        <span
          className="material-symbols-outlined text-[26px] leading-none text-[#ba3871]"
          aria-hidden="true"
        >
          lock
        </span>
        <h3
          style={{ fontFamily: "var(--font-varta)" }}
          className="mt-2 text-[15px] font-semibold text-zinc-950"
        >
          API keys need an active paid plan
        </h3>
        <p className="mt-1.5 text-[13px] leading-relaxed text-zinc-600">
          Upgrade to create keys and connect Omentir to Claude, Cursor, or your
          own scripts.
        </p>
        <Link
          href="/upgrade"
          className="m3-btn m3-btn-filled mt-4 h-10 px-4 text-sm"
        >
          Upgrade plan
        </Link>
      </div>
    </div>
  );
}

function CopyButton({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);

  return (
    <button
      type="button"
      onClick={() => {
        navigator.clipboard.writeText(value).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
      aria-label="Copy to clipboard"
      className="grid h-8 w-8 shrink-0 cursor-pointer place-items-center rounded-md text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
    >
      <span className="material-symbols-outlined text-[16px] leading-none" aria-hidden="true">
        {copied ? "check" : "content_copy"}
      </span>
    </button>
  );
}

function CodeBlock({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);

  return (
    <div className="relative mt-2 rounded-md border border-zinc-200 bg-[#fbfaf6]">
      <button
        type="button"
        onClick={() => {
          navigator.clipboard.writeText(code).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          });
        }}
        aria-label="Copy to clipboard"
        className="absolute right-1.5 top-1.5 grid h-7 w-7 shrink-0 cursor-pointer place-items-center rounded-md text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
      >
        <span className="material-symbols-outlined text-[15px] leading-none" aria-hidden="true">
          {copied ? "check" : "content_copy"}
        </span>
      </button>
      <pre className="overflow-x-auto px-3 py-2.5 pr-10 text-[11.5px] leading-5 text-zinc-800">
        <code>{code}</code>
      </pre>
    </div>
  );
}

export default function ApiKeysView({
  agentApiKeys,
  locked = false,
  createAgentApiKeyAction,
  revokeAgentApiKeyAction,
}: ApiKeysViewProps) {
  const timeZone = useWorkspaceTimeZone();
  const [pending, startTransition] = useTransition();
  const [keyLabel, setKeyLabel] = useState("");
  const [createdKey, setCreatedKey] = useState("");
  const [modalCopied, setModalCopied] = useState(false);
  useBodyScrollLock(Boolean(createdKey));
  const [selectedMethod, setSelectedMethod] = useState(0);
  const [tab, setTab] = useState<Tab>("Connected Assistants");
  const agentApiKeysResource = useSidebarResource(
    "agentApiKeys",
    agentApiKeys,
    selectAgentApiKeys,
  );
  const connectedAgents = groupConnectedAgents(agentApiKeysResource.value);

  function handleCreateKey() {
    const formData = new FormData();
    formData.set("label", keyLabel.trim() || "AI agent");
    startTransition(async () => {
      const token = unwrapAction(await createAgentApiKeyAction(formData));
      setCreatedKey(token);
      setKeyLabel("");
      agentApiKeysResource.reload();
    });
  }

  // An agent that reconnected holds a key per connection. All of them go:
  // revoking one would leave the agent connected through the others.
  function handleDisconnect(agent: ConnectedAgent) {
    startTransition(async () => {
      try {
        for (const key of agent.keys) {
          const formData = new FormData();
          formData.set("keyId", key.id);
          unwrapAction(await revokeAgentApiKeyAction(formData));
        }
      } finally {
        agentApiKeysResource.reload();
      }
    });
  }

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col gap-3 md:mr-0.5">
      {/* Header */}
      <div className="app-x hidden shrink-0 pt-6 md:block">
        <h1
          style={{ fontFamily: "var(--font-varta)" }}
          className="text-2xl font-semibold leading-none tracking-tight text-[var(--md-sys-color-on-surface)]"
        >
          Assistants
        </h1>
      </div>

      {/* Tabs */}
      <div className="app-x shrink-0">
        <div className="flex items-center gap-6 overflow-x-auto border-b border-zinc-200 pt-4 md:pt-0">
          {TABS.map((label) => {
            const active = tab === label;
            return (
              <button
                key={label}
                type="button"
                onClick={() => setTab(label)}
                aria-pressed={active}
                className="app-tab rounded-none"
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Scrollable content */}
      <div className="min-h-0 flex-1 overflow-hidden">
        <div className="app-x h-full overflow-y-auto">
          <div className="max-w-5xl pb-8 pt-1 sm:pb-10 sm:pt-2 md:pb-3">
            {tab === "Connected Assistants" && (
              <>
                <SectionHeader title="Connected assistants" />

                <div className="relative">
                  <div
                    inert={locked || undefined}
                    className={locked ? "select-none blur-[5px]" : undefined}
                  >
                    <div className="rounded-md border border-zinc-200 bg-white">
                      {agentApiKeysResource.loading ? (
                        <ApiKeyRowsSkeleton />
                      ) : connectedAgents.length ? (
                        <ContentReveal className="divide-y divide-zinc-100">
                        {connectedAgents.map((agent) => (
                          <div
                            key={agent.name}
                            className="flex flex-col items-start justify-between gap-3 px-4 py-3.5 sm:flex-row sm:items-center"
                          >
                            <div className="flex min-w-0 items-center gap-3">
                              <span
                                className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-zinc-100 text-zinc-700"
                                aria-hidden="true"
                              >
                                <span className="material-symbols-outlined text-[18px] leading-none">smart_toy</span>
                              </span>
                              <div className="min-w-0">
                                <div
                                  style={{ fontFamily: "var(--font-varta)" }}
                                  className="text-[14px] font-semibold text-zinc-950"
                                >
                                  {agent.name}
                                </div>
                                <div className="mt-0.5 text-[13px] font-medium text-zinc-700">
                                  {agent.lastUsedAt
                                    ? `Last active ${formatZonedDate(agent.lastUsedAt, timeZone)}`
                                    : "Never used"}
                                  {" "}· Connected {formatZonedDate(agent.connectedAt, timeZone)} ·{" "}
                                  {agent.keys.length > 1 ? (
                                    `${agent.keys.length} keys`
                                  ) : (
                                    <code className="rounded bg-zinc-100 px-1.5 py-0.5 text-[11px]">{agent.keys[0].tokenPrefix}...</code>
                                  )}
                                </div>
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => handleDisconnect(agent)}
                              disabled={pending}
                              className="flex h-9 cursor-pointer items-center justify-center rounded-md border border-red-200 bg-white px-3 text-[13px] font-semibold text-red-600 transition-colors hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-60"
                            >
                              <span className="translate-y-px">Disconnect</span>
                            </button>
                          </div>
                        ))}
                        </ContentReveal>
                      ) : (
                        <ContentReveal className="grid place-items-center px-4 py-8 text-center">
                          <span className="material-symbols-outlined text-3xl text-zinc-400">smart_toy</span>
                          <h2 className="mt-3 text-sm font-semibold text-zinc-900">No assistants connected yet</h2>
                          <p className="mt-1 text-xs text-zinc-500">The steps are in the How to Connect tab.</p>
                        </ContentReveal>
                      )}
                    </div>
                  </div>
                  {locked ? <KeysLockOverlay /> : null}
                </div>
              </>
            )}

            {tab === "How to Connect" && (
              <>
                <SectionHeader title="How to connect" />

                <div className="relative mb-4 max-w-sm">
                  <select
                    value={selectedMethod}
                    onChange={(event) => setSelectedMethod(Number(event.target.value))}
                    aria-label="Choose how you're connecting Omentir"
                    className="h-10 w-full cursor-pointer appearance-none rounded-md border border-zinc-200 bg-white pl-3 pr-9 text-[14px] font-semibold text-zinc-900 outline-none transition-colors focus:border-zinc-900"
                  >
                    {CONNECT_METHODS.map((method, index) => (
                      <option key={method.title} value={index}>
                        {method.title}
                      </option>
                    ))}
                  </select>
                  <span
                    className="material-symbols-outlined pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[18px] leading-none text-zinc-600"
                    aria-hidden="true"
                  >
                    expand_more
                  </span>
                </div>

                <div>
                  {[CONNECT_METHODS[selectedMethod]].map((method) => (
                    <div key={method.title} className="rounded-md border border-zinc-200 bg-white p-4">
                      <div className="flex items-center gap-2">
                        <span
                          className="material-symbols-outlined -translate-y-[1.5px] text-[18px] leading-none text-[#ba3871]"
                          aria-hidden="true"
                        >
                          {method.icon}
                        </span>
                        <h3
                          style={{ fontFamily: "var(--font-varta)" }}
                          className="text-[14px] font-semibold text-zinc-950"
                        >
                          {method.title}
                        </h3>
                      </div>
                      <p className="mt-1 text-[13px] font-medium leading-relaxed text-zinc-700">
                        {method.blurb}
                      </p>
                      <ol className="mt-3 space-y-2.5">
                        {method.steps.map((step, index) => (
                          <li key={index} className="flex gap-2.5">
                            <span className="mt-px grid h-5 w-5 shrink-0 place-items-center rounded-full bg-zinc-100 text-[11px] font-semibold text-zinc-700">
                              {index + 1}
                            </span>
                            <div className="min-w-0 flex-1">
                              <p className="text-[13px] font-medium leading-relaxed text-zinc-800">
                                {step.text}
                              </p>
                              {step.code ? <CodeBlock code={step.code} /> : null}
                            </div>
                          </li>
                        ))}
                      </ol>
                      {method.troubleshooting?.length ? (
                        <details className="mt-4 rounded-md border border-zinc-200 bg-[#fbfaf6] px-3 py-2.5">
                          <summary
                            style={{ fontFamily: "var(--font-varta)" }}
                            className="cursor-pointer text-[13px] font-semibold text-zinc-900"
                          >
                            Common issues
                          </summary>
                          <ul className="mt-1.5 space-y-1.5">
                            {method.troubleshooting.map((item) => (
                              <li key={item} className="flex gap-2 text-[13px] font-medium leading-relaxed text-zinc-700">
                                <span className="material-symbols-outlined ms-size-16 mt-[1.5px] shrink-0 self-start text-zinc-500" aria-hidden="true">
                                  help
                                </span>
                                <span>{item}</span>
                              </li>
                            ))}
                          </ul>
                        </details>
                      ) : null}
                    </div>
                  ))}
                </div>
              </>
            )}

            {tab === "API Keys" && (
              <>
                <SectionHeader
                  title="API keys"
                  description="For Cursor, Claude Code and scripts. Claude and ChatGPT do not need one."
                />

                {/* Locked plans see the upgrade prompt here too; the form stays unusable. */}
                <div className={locked ? "relative min-h-64" : undefined}>
                  <div
                    inert={locked || undefined}
                    className={`grid grid-cols-[1fr_auto] items-end gap-3 ${locked ? "select-none blur-[5px]" : ""}`}
                  >
                    <TextField
                      label="Assistant name"
                      value={keyLabel}
                      onChange={(event) => setKeyLabel(event.target.value)}
                      placeholder="Cursor, Hermes, my-script..."
                    />
                    <button
                      type="button"
                      onClick={handleCreateKey}
                      disabled={pending}
                      className="m3-btn m3-btn-filled m3-btn-field disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      Create key
                    </button>
                  </div>
                  {locked ? <KeysLockOverlay /> : null}
                </div>
              </>
            )}

            {tab === "Endpoints" && (
              <>
                <SectionHeader title="Endpoints" />

                <div className="divide-y divide-zinc-100 rounded-md border border-zinc-200 bg-white">
                  {ENDPOINTS.map((endpoint) => (
                    <div key={endpoint.label} className="flex items-center gap-3 px-4 py-3">
                      <div
                        style={{ fontFamily: "var(--font-varta)" }}
                        className="w-32 shrink-0 text-[13px] font-semibold text-zinc-900 sm:w-36"
                      >
                        {endpoint.label}
                      </div>
                      <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap text-[13px] text-zinc-700">
                        {endpoint.value}
                      </code>
                      <CopyButton value={endpoint.value} />
                    </div>
                  ))}
                </div>
              </>
            )}

            {tab === "Documentation" && (
              <>
                <SectionHeader title="Documentation" />

                <div className="grid gap-3 sm:grid-cols-2">
                  {DOCS.map((doc) => (
                    <a
                      key={doc.href}
                      href={doc.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="group flex items-start justify-between gap-3 rounded-md border border-zinc-200 bg-white p-4 transition-colors hover:border-zinc-400"
                    >
                      <div className="min-w-0">
                        <div
                          style={{ fontFamily: "var(--font-varta)" }}
                          className="text-[14px] font-semibold text-zinc-950"
                        >
                          {doc.title}
                        </div>
                        <div className="mt-0.5 text-[13px] font-medium text-zinc-700">
                          {doc.description}
                        </div>
                      </div>
                      <span
                        className="material-symbols-outlined shrink-0 text-[16px] leading-none text-zinc-500 transition-colors group-hover:text-zinc-900"
                        aria-hidden="true"
                      >
                        open_in_new
                      </span>
                    </a>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      {/* One-time key reveal — high-consequence: no scrim dismiss (must copy/done) */}
      {createdKey ? (
        <div className="m3-modal-scrim z-[120]" role="presentation">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="api-key-created-title"
            className="m3-modal-surface"
            onClick={(event) => event.stopPropagation()}
          >
            <h2 id="api-key-created-title" className="m3-dialog-title">
              API key created
            </h2>
            <p className="m3-dialog-body">Copy this key now. It will not be shown again.</p>
            <code className="mt-4 block overflow-x-auto whitespace-nowrap rounded-lg border border-[var(--md-sys-color-outline-variant)] bg-[var(--md-sys-color-surface)] px-3 py-2.5 text-[13px] text-[var(--md-sys-color-on-surface)]">
              {createdKey}
            </code>
            <div className="m3-dialog-actions">
              <button
                type="button"
                onClick={() => {
                  setCreatedKey("");
                  setModalCopied(false);
                }}
                className="m3-dialog-btn m3-dialog-btn--text"
              >
                Done
              </button>
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard.writeText(createdKey).then(() => {
                    setModalCopied(true);
                    setTimeout(() => setModalCopied(false), 1500);
                  });
                }}
                className="m3-dialog-btn m3-dialog-btn--filled"
              >
                <span className="material-symbols-outlined ms-size-20" aria-hidden="true">
                  {modalCopied ? "check" : "content_copy"}
                </span>
                {modalCopied ? "Copied" : "Copy key"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
