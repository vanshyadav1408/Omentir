import { NextResponse } from "next/server";
import { NEW_AGENT_SEND_WINDOW } from "@/lib/agent-setup-defaults";
import {
  agentToolInputSchemas,
  aiStepProperties,
  importSource,
  leadsOnly,
  replyWritingRules,
  senderAccountIds,
  skipExistingConnections,
  writingInstructions,
  writingRulesEnabled,
} from "@/lib/agent-tools";
import { getAppBaseUrl } from "@/lib/server/runtime-config";

export const dynamic = "force-dynamic";

const agentFilters = {
  type: "object",
  required: ["titles", "industries", "locations", "keywords"],
  properties: {
    titles: { type: "array", items: { type: "string" }, minItems: 1 },
    industries: { type: "array", items: { type: "string" }, minItems: 1 },
    locations: { type: "array", items: { type: "string" }, minItems: 1 },
    keywords: { type: "array", items: { type: "string" }, minItems: 1 },
  },
} as const;

const signalSources = {
  type: "object",
  description:
    "For mode=steal_customers (Steal Customers): competitorUrls and/or founderUrls required. Company URLs trigger employee discovery + company/employee post scanning; commenters become leads. keywords ignored for steal_customers.",
  properties: {
    competitorUrls: {
      type: "array",
      items: { type: "string" },
      description:
        "LinkedIn company URLs of competitors. Omentir finds employees, scans company and employee posts, and promotes commenters as customer leads.",
    },
    founderUrls: {
      type: "array",
      items: { type: "string" },
      description:
        "Optional LinkedIn profile URLs of competitor founders or employees whose posts are also scanned for commenters.",
    },
    keywords: {
      type: "array",
      items: { type: "string" },
      description:
        "Classic discovery modes only (ignored for steal_customers): words in people's posts, and the topics for the topic_post signal.",
    },
    triggers: {
      type: "array",
      items: { type: "string", enum: ["funding", "hiring", "new_job", "topic_post", "competitor_engagement"] },
      description:
        "Intent signals for a classic agent. With any set, the agent saves only people who carry one: funding (their company raised money), hiring (their company posted a job, needs hiringRoles), new_job (they started a role in filters.titles), topic_post (they posted about one of keywords, needs keywords), competitor_engagement (they commented on or liked a competitor's post, needs competitorUrls). Omit for a normal title search.",
    },
    hiringRoles: {
      type: "array",
      items: { type: "string" },
      description: "Roles the company is hiring for. Required with the hiring signal.",
    },
  },
} as const;

const agentMode = {
  enum: ["signals", "filters", "prompt", "steal_customers", "outreach"],
  description:
    "signals/filters/prompt: classic ICP lead discovery (needs prompt + filters). steal_customers: competitor commenters, AI outreach. outreach: CSV import, no discovery.",
} as const;

const outreachSteps = {
  type: "array",
  description:
    "Replaces the whole sequence. Read outreach.steps first to preserve IDs and waits. Set mode to ai for writing rules and includeNote to true for AI notes.",
  items: {
    type: "object",
    properties: {
      id: { type: "string" },
      kind: { enum: ["connect", "message", "follow"] },
      enabled: { type: "boolean" },
      mode: { enum: ["ai", "manual"] },
      manualMessage: { type: "string" },
      variantMessage: {
        type: "string",
        description: "Optional version B of a manual message. Half the leads get it instead of manualMessage (A/B test).",
      },
      waitValue: { type: "number" },
      waitUnit: { enum: ["minutes", "hours", "days"] },
      ...aiStepProperties,
      includeNote: {
        type: "boolean",
        description:
          "Connect steps only. Manual mode: attach manualMessage as the invite note. AI mode: true makes AI write a note for each lead; omitted or false sends the invite without a note.",
      },
    },
  },
} as const;

const sendWindow = {
  enum: ["always", "business", "extended"],
  description:
    "When the agent's outreach may send: always (24/7), business (Mon-Fri 09:00-18:00), extended (daily 07:00-22:00). The hours are measured in each lead's own time zone, resolved from their profile location, falling back to the workspace zone when it cannot be placed. Applies to every sequence built on the agent's lead group.",
} as const;

const replyHandling = {
  enum: ["handoff", "ai_until_interest", "ai_until_booked"],
  description:
    "When a lead replies: handoff = stop after first reply and email the user; ai_until_interest = AI answers until qualified interest then email; ai_until_booked = AI continues, shares the booking link after interest, emails when a meeting is confirmed. Left out when outreach is first attached, AI-written outreach uses ai_until_booked when a booking link is saved (bookingLink or the product profile schedulingLink), and ai_until_interest when none is or when a step has a hand-written message. An agent that already has outreach keeps its mode.",
} as const;

const agentOutreachProperties = {
  setupOutreach: {
    type: "boolean",
    description:
      "Attach the default AI outreach sequence (connection request + three AI messages). Implied when replyHandling is set on create, or when replyHandling is set on an agent that has no campaign yet.",
  },
  replyHandling,
  bookingLink: {
    type: "string",
    description:
      "Optional per-agent booking link for ai_until_booked. Falls back to product profile schedulingLink.",
  },
  notifyOnReply: {
    type: "boolean",
    description:
      "For handoff mode: email when the first reply arrives (default true). Other modes email on interest or meeting booked instead.",
  },
  sendWindow,
  steps: outreachSteps,
  messageTone: { enum: ["professional", "conversational", "direct"] },
  campaignGoal: { enum: ["warm", "demo"] },
  writingRulesEnabled,
  writingInstructions,
  replyWritingRules,
  senderAccountIds,
  skipExistingConnections,
} as const;

// The newer operations take exactly what their MCP tool takes, so both
// transports share one schema.
function jsonBody(schema: object) {
  return { required: true, content: { "application/json": { schema } } };
}

export async function GET() {
  const siteUrl = getAppBaseUrl();
  return NextResponse.json({
    openapi: "3.1.0",
    info: {
      title: "Omentir Agent API",
      version: "1.8.0",
      description:
        "Workspace-scoped API for AI assistants that configure lead finders, Steal Customers, and outreach-only CSV agents, attach custom sequences, inspect leads, run or stop queued outreach, read the live LinkedIn inbox, reply in existing threads, manage restrictions, team, settings and connected assistants, and create, switch or delete owned workspaces. Account, billing, LinkedIn connect, and API-key minting stay in the app. Every timestamp is a UTC ISO instant; the workspace reads and counts them in its own time zone, returned as `timeZone` by /context.",
    },
    servers: [{ url: siteUrl }],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer" },
      },
      schemas: {
        AgentCreate: {
          type: "object",
          required: ["groupName"],
          properties: {
            name: { type: "string", maxLength: 120 },
            groupName: { type: "string", maxLength: 120 },
            linkedInAccountId: { type: "string" },
            mode: { ...agentMode, default: "signals" },
            prompt: {
              type: "string",
              maxLength: 4000,
              description:
                "Required for classic lead finders. Optional for steal_customers (filled from Workspace).",
            },
            filters: {
              ...agentFilters,
              description:
                "Required for classic lead finders. Optional for steal_customers (ignored; Workspace defines buyer fit).",
            },
            signalSources,
            csvContents: {
              type: "string",
              description: "Raw LinkedIn CSV. Only valid with mode=outreach.",
            },
            importSource,
            ...agentOutreachProperties,
            sendWindow: { ...sendWindow, default: NEW_AGENT_SEND_WINDOW },
          },
        },
        AgentUpdate: {
          type: "object",
          required: ["agentId"],
          properties: {
            agentId: { type: "string" },
            name: { type: "string", maxLength: 120 },
            groupName: { type: "string", maxLength: 120 },
            linkedInAccountId: { type: "string" },
            mode: agentMode,
            prompt: {
              type: "string",
              maxLength: 4000,
              description:
                "Classic lead finders only. For steal_customers, refilled from Workspace on save.",
            },
            filters: {
              ...agentFilters,
              description:
                "Classic lead finders only. For steal_customers, refilled from Workspace on save.",
            },
            signalSources,
            status: { enum: ["active", "paused"] },
            leadsOnly,
            ...agentOutreachProperties,
          },
        },
        AgentDelete: {
          type: "object",
          required: ["agentId"],
          properties: { agentId: { type: "string" } },
        },
        Error: {
          type: "object",
          properties: {
            error: { type: "string" },
            details: {},
          },
        },
      },
    },
    paths: {
      "/api/agent/v1/context": {
        get: {
          operationId: "getWorkspaceContext",
          summary:
            "Read workspace readiness, product context, lead counts, owned workspaces, settings, the workspace time zone, today's remaining invite and message allowance, and API entrypoints.",
          responses: { "200": { description: "Workspace context" } },
        },
      },
      "/api/agent/v1/stats": {
        get: {
          operationId: "getWorkspaceStats",
          summary: "Read lead, discovery-agent, and existing outreach metrics.",
          parameters: [
            {
              name: "range",
              in: "query",
              required: false,
              description:
                "Invites, messages and repliesReceived are windowed; acceptedConnections, repliedLeads and pipeline stay lifetime. pipelineGenerated is repliedLeads (people who replied) times averageTicketSize.",
              schema: { type: "string", enum: ["all", "7d", "30d", "3m", "month"], default: "all" },
            },
            {
              name: "includeDaily",
              in: "query",
              required: false,
              description: "Also return leads found, people contacted, replies and meetings booked for each day.",
              schema: { type: "boolean", default: false },
            },
          ],
          responses: { "200": { description: "Workspace stats" } },
        },
      },
      "/api/agent/v1/linkedin-accounts": {
        get: {
          operationId: "listLinkedInAccounts",
          summary: "List connected LinkedIn accounts available to lead-finding agents.",
          responses: { "200": { description: "LinkedIn account list" } },
        },
        delete: {
          operationId: "disconnectLinkedInAccount",
          summary: "Disconnect one LinkedIn account. Only the user can connect it again, in the app.",
          requestBody: jsonBody(agentToolInputSchemas.omentir_disconnect_linkedin_account),
          responses: { "200": { description: "Disconnected" }, "404": { description: "Account not connected" } },
        },
      },
      "/api/agent/v1/linkedin-accounts/data": {
        delete: {
          operationId: "deleteLinkedInData",
          summary: "Disconnect every LinkedIn account on the owner's login and delete its stored data.",
          requestBody: jsonBody(agentToolInputSchemas.omentir_delete_linkedin_data),
          responses: { "200": { description: "Deleted" }, "400": { description: "confirm was not true" } },
        },
      },
      "/api/agent/v1/linkedin-accounts/health": {
        get: {
          operationId: "getLinkedInHealth",
          summary: "Read pending invites, acceptance rate and today's profile views for each connected LinkedIn account.",
          responses: { "200": { description: "Account health" } },
        },
      },
      "/api/agent/v1/activity": {
        get: {
          operationId: "listDiscoveryActivity",
          summary: "List recent discovery and automation activity.",
          parameters: [
            { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 200, default: 100 } },
          ],
          responses: { "200": { description: "Activity list" } },
        },
      },
      "/api/agent/v1/scheduled-actions": {
        get: {
          operationId: "listScheduledActions",
          summary:
            "List upcoming outreach in send order with each action's exact planned send time, the message or connection note that will go out, and any blocking reason.",
          parameters: [
            {
              name: "agentId",
              in: "query",
              required: false,
              description: "Only actions for leads sourced by this lead finder.",
              schema: { type: "string" },
            },
            { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 200, default: 50 } },
            { name: "offset", in: "query", required: false, schema: { type: "integer", minimum: 0, default: 0 } },
          ],
          responses: {
            "200": { description: "Planned send schedule" },
            "404": { description: "Agent not found" },
          },
        },
        patch: {
          operationId: "editScheduledMessage",
          summary: "Rewrite one lead's queued message before it sends. An empty body goes back to the template or AI draft.",
          requestBody: jsonBody(agentToolInputSchemas.omentir_edit_scheduled_message),
          responses: {
            "200": { description: "Message saved" },
            "409": { description: "Already sent, or no longer editable" },
          },
        },
      },
      "/api/agent/v1/mcp": {
        get: {
          operationId: "inspectMcpServer",
          summary: "Inspect public MCP metadata and tool names.",
          security: [],
          responses: { "200": { description: "MCP endpoint metadata" } },
        },
        post: {
          operationId: "callMcpServer",
          summary: "Use JSON-RPC methods initialize, notifications/initialized, ping, tools/list, and tools/call.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["jsonrpc", "method"],
                  properties: {
                    jsonrpc: { const: "2.0" },
                    id: { oneOf: [{ type: "string" }, { type: "number" }, { type: "null" }] },
                    method: {
                      enum: [
                        "initialize",
                        "notifications/initialized",
                        "ping",
                        "tools/list",
                        "tools/call",
                      ],
                    },
                    params: { type: "object" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "JSON-RPC response" } },
        },
      },
      "/api/agent/v1/agents": {
        get: {
          operationId: "listLeadFinders",
          summary:
            "List agents in the workspace (classic ICP lead finders and Steal Customers / steal_customers), with mode, next discovery run, send window, and outreach status.",
          responses: { "200": { description: "Agent list" } },
        },
        post: {
          operationId: "createLeadFinder",
          summary:
            "Create a classic lead finder or Steal Customers (steal_customers) agent. First discovery run starts immediately and repeats daily. Steal Customers: mode + signalSources.competitorUrls and/or founderUrls (company, founder, or employee); no ICP; Workspace required for buyer fit; AI outreach attached automatically. Classic finders need prompt+filters and may take setupOutreach and replyHandling.",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/AgentCreate" } } },
          },
          responses: {
            "201": { description: "Created agent and lead group" },
            "400": { description: "Invalid targeting configuration" },
            "409": { description: "LinkedIn not connected or Workspace incomplete for Steal Customers" },
          },
        },
        patch: {
          operationId: "updateLeadFinder",
          summary:
            "Update, pause, or resume any agent including Steal Customers: signalSources (competitor + founder/employee URLs), send window, replyHandling, booking link, setupOutreach. For steal_customers, prompt/filters are refilled from Workspace. Daily discovery time is fixed at creation. Only supplied fields change.",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/AgentUpdate" } } },
          },
          responses: { "200": { description: "Updated agent" }, "404": { description: "Agent not found" } },
        },
        delete: {
          operationId: "deleteLeadFinder",
          summary: "Delete any agent, including Steal Customers. Removes its exclusive lead group, campaigns on that group, and those leads. If another agent still uses the group, the group and leads stay.",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/AgentDelete" } } },
          },
          responses: { "200": { description: "Deleted agent" }, "404": { description: "Agent not found" } },
        },
      },
      "/api/agent/v1/product-profile": {
        get: {
          operationId: "getProductProfile",
          summary: "Read the product and ICP profile used to qualify leads.",
          responses: { "200": { description: "Product profile" } },
        },
        put: {
          operationId: "updateProductProfile",
          summary: "Update the product and ICP profile. Only supplied fields change.",
          responses: { "200": { description: "Updated product profile" } },
        },
      },
      "/api/agent/v1/groups": {
        get: {
          operationId: "listLeadGroups",
          summary: "List lead groups created by lead-finding agents.",
          responses: { "200": { description: "Lead group list" } },
        },
        delete: {
          operationId: "deleteLeadGroup",
          summary: "Delete a lead group that no agent or campaign still uses.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["groupId"],
                  properties: { groupId: { type: "string" } },
                },
              },
            },
          },
          responses: { "200": { description: "Deleted group" }, "409": { description: "Group still in use" } },
        },
      },
      "/api/agent/v1/agents/{agentId}": {
        get: {
          operationId: "getAgent",
          summary: "Read one agent in full: current status and why, results, next send, setup, and A/B test results.",
          parameters: [{ name: "agentId", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Agent" }, "404": { description: "Agent not found" } },
        },
      },
      "/api/agent/v1/agents/competitor-suggestions": {
        get: {
          operationId: "suggestCompetitors",
          summary: "Suggest competitor LinkedIn company pages for a Steal Customers agent, from Workspace.",
          responses: {
            "200": { description: "Suggested competitor pages" },
            "409": { description: "Workspace incomplete, or suggestions are unavailable" },
          },
        },
      },
      "/api/agent/v1/agents/draft": {
        get: {
          operationId: "draftAgentSetup",
          summary: "Fill-with-AI draft for a new agent from Workspace. Does not create the agent.",
          responses: { "200": { description: "Draft targeting and templates" } },
        },
      },
      "/api/agent/v1/product-profile/analyze": {
        post: {
          operationId: "analyzeWebsite",
          summary: "Fetch a website and write the Workspace product profile from it.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["websiteUrl"],
                  properties: { websiteUrl: { type: "string" } },
                },
              },
            },
          },
          responses: { "200": { description: "Updated product profile" } },
        },
      },
      "/api/agent/v1/scheduled-actions/run": {
        post: {
          operationId: "runScheduledActionNow",
          summary: "Send the next queued outreach action immediately.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["enrollmentId"],
                  properties: { enrollmentId: { type: "string" } },
                },
              },
            },
          },
          responses: { "200": { description: "Action ran" }, "409": { description: "Nothing to send" } },
        },
      },
      "/api/agent/v1/inbox": {
        get: {
          operationId: "listInbox",
          summary: "List live LinkedIn DM threads from connected seats, each with its matching Omentir lead when there is one.",
          parameters: [
            { name: "accountId", in: "query", required: false, schema: { type: "string" } },
            { name: "query", in: "query", required: false, schema: { type: "string" } },
            { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 50, default: 30 } },
          ],
          responses: { "200": { description: "Inbox threads" } },
        },
      },
      "/api/agent/v1/inbox/messages": {
        get: {
          operationId: "getChatMessages",
          summary: "Load a page of messages for one live LinkedIn chat, by chatId or by leadId.",
          parameters: [
            { name: "chatId", in: "query", required: false, schema: { type: "string" } },
            { name: "leadId", in: "query", required: false, schema: { type: "string" } },
            { name: "accountId", in: "query", required: false, schema: { type: "string" } },
            { name: "cursor", in: "query", required: false, schema: { type: "string" } },
            { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 50, default: 30 } },
          ],
          responses: { "200": { description: "Chat messages" }, "404": { description: "Chat not found" } },
        },
      },
      "/api/agent/v1/inbox/attachment": {
        get: {
          operationId: "getChatAttachment",
          summary: "Download a photo or file someone sent in a LinkedIn chat. Returns the file itself.",
          parameters: [
            { name: "messageId", in: "query", required: true, schema: { type: "string" } },
            { name: "attachmentId", in: "query", required: true, schema: { type: "string" } },
          ],
          responses: { "200": { description: "The file" }, "404": { description: "Attachment not found" } },
        },
      },
      "/api/agent/v1/inbox/reply": {
        post: {
          operationId: "replyToChat",
          summary: "Reply in a live LinkedIn chat, optionally with base64 attachments.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["chatId"],
                  properties: {
                    chatId: { type: "string" },
                    accountId: { type: "string" },
                    message: { type: "string" },
                    leadId: { type: "string" },
                    attachments: {
                      type: "array",
                      items: {
                        type: "object",
                        required: ["filename", "contentBase64"],
                        properties: {
                          filename: { type: "string" },
                          mimeType: { type: "string" },
                          contentBase64: { type: "string" },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "Reply sent" }, "404": { description: "Chat not found" }, "429": { description: "Daily limit or send slot" } },
        },
      },
      "/api/agent/v1/conversations/complete-follow-up": {
        post: {
          operationId: "completeFollowUp",
          summary: "Mark a manual follow-up done.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["leadId"],
                  properties: { leadId: { type: "string" } },
                },
              },
            },
          },
          responses: { "200": { description: "Follow-up completed" } },
        },
      },
      "/api/agent/v1/leads": {
        get: {
          operationId: "listLeads",
          summary: "Search, filter, sort, and list discovered leads.",
          parameters: [
            { name: "groupId", in: "query", required: false, schema: { type: "string" } },
            { name: "query", in: "query", required: false, schema: { type: "string", maxLength: 200 } },
            { name: "minFitScore", in: "query", required: false, schema: { type: "number", minimum: 0, maximum: 100 } },
            { name: "outreachStatus", in: "query", required: false, schema: { type: "string", enum: ["new", "invited", "connected", "messaged", "replied", "declined", "stopped"] } },
            { name: "signal", in: "query", required: false, description: "Only leads found by this intent signal. engagement means they commented on or liked a watched post.", schema: { type: "string", enum: ["funding", "hiring", "new_job", "topic_post", "engagement"] } },
            { name: "sortBy", in: "query", required: false, schema: { type: "string", enum: ["fit_score_desc", "fit_score_asc", "newest", "oldest"], default: "fit_score_desc" } },
            { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 200, default: 100 } },
            { name: "offset", in: "query", required: false, schema: { type: "integer", minimum: 0, default: 0 } },
          ],
          responses: { "200": { description: "Lead list" } },
        },
      },
      "/api/agent/v1/leads/import": {
        post: {
          operationId: "importCsvLeads",
          summary: "Import LinkedIn profile URLs from CSV into an outreach-only agent.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["agentId", "csvContents"],
                  properties: { agentId: { type: "string" }, csvContents: { type: "string" }, importSource },
                },
              },
            },
          },
          responses: { "201": { description: "Imported leads" }, "404": { description: "Outreach agent not found" } },
        },
      },
      "/api/agent/v1/leads/linkedin-search": {
        post: {
          operationId: "findLinkedInSearchLeads",
          summary: "Run a LinkedIn people search link and return up to 100 people as CSV text. Nothing is saved.",
          requestBody: jsonBody(agentToolInputSchemas.omentir_find_linkedin_search_leads),
          responses: {
            "200": { description: "CSV text and count" },
            "409": { description: "Not a people search link, no results, or LinkedIn not connected" },
          },
        },
      },
      "/api/agent/v1/leads/export": {
        get: {
          operationId: "exportLeads",
          summary: "Export one lead group as CSV.",
          parameters: [
            { name: "groupId", in: "query", required: true, schema: { type: "string" } },
          ],
          responses: { "200": { description: "CSV text and filename" } },
        },
      },
      "/api/agent/v1/leads/stop-outreach": {
        post: {
          operationId: "stopLeadOutreach",
          summary: "Stop automated outreach for one lead.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["leadId"],
                  properties: { leadId: { type: "string" } },
                },
              },
            },
          },
          responses: { "200": { description: "Outreach stopped" } },
        },
      },
      "/api/agent/v1/leads/{leadId}": {
        get: {
          operationId: "getLead",
          summary: "Get one workspace-owned lead by id, with its outreach so far, what is queued next, and its messages.",
          parameters: [
            { name: "leadId", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: {
            "200": { description: "Lead record" },
            "404": { description: "Lead not found" },
          },
        },
      },
      "/api/agent/v1/conversations": {
        get: {
          operationId: "listConversations",
          summary: "List existing LinkedIn conversations captured by Omentir.",
          parameters: [
            { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 100, default: 50 } },
            { name: "filter", in: "query", required: false, schema: { type: "string", enum: ["all", "successful", "booked", "interested", "follow", "denied"] } },
            { name: "query", in: "query", required: false, schema: { type: "string" } },
            { name: "offset", in: "query", required: false, schema: { type: "integer", minimum: 0, default: 0 } },
          ],
          responses: { "200": { description: "Conversation list" } },
        },
      },
      "/api/agent/v1/conversations/reply": {
        post: {
          operationId: "replyToExistingConversation",
          summary: "Reply to a lead in an existing conversation; this cannot start a new conversation.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["leadId", "message"],
                  properties: { leadId: { type: "string" }, message: { type: "string", maxLength: 4000 } },
                },
              },
            },
          },
          responses: { "200": { description: "Reply sent" }, "409": { description: "No existing conversation" }, "429": { description: "Daily message limit reached" } },
        },
      },
      "/api/agent/v1/workspaces": {
        get: {
          operationId: "listWorkspaces",
          summary:
            "List workspaces the token owner already has, and mark which one this token is bound to.",
          responses: { "200": { description: "Owned workspace list" } },
        },
        post: {
          operationId: "createWorkspace",
          summary: "Create a workspace for another company under the same owner and plan. The token stays where it is.",
          requestBody: jsonBody(agentToolInputSchemas.omentir_create_workspace),
          responses: {
            "201": { description: "Created workspace" },
            "409": { description: "The plan's workspace limit is reached" },
          },
        },
        delete: {
          operationId: "deleteWorkspace",
          summary:
            "Delete a workspace permanently, with its agents, leads, messages and team. confirmName must match its name.",
          requestBody: jsonBody(agentToolInputSchemas.omentir_delete_workspace),
          responses: {
            "200": { description: "Deleted workspace" },
            "400": { description: "confirmName does not match" },
            "404": { description: "Workspace not found" },
            "409": { description: "The token is using this workspace. Switch first" },
          },
        },
      },
      "/api/agent/v1/workspaces/switch": {
        post: {
          operationId: "switchWorkspace",
          summary:
            "Rebind this Bearer token to another owned workspace. Later calls on the same token hit that workspace. Does not mint a new key.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["workspaceId"],
                  properties: { workspaceId: { type: "string" } },
                },
              },
            },
          },
          responses: {
            "200": { description: "Token rebound to the target workspace" },
            "403": { description: "Local mode or plan does not allow the target" },
            "404": { description: "Workspace not found" },
          },
        },
      },
      "/api/agent/v1/restrictions": {
        get: {
          operationId: "listRestrictions",
          summary: "List blocked people, companies and countries, and the countries that can be blocked.",
          responses: { "200": { description: "Restrictions" } },
        },
        post: {
          operationId: "addRestrictions",
          summary: "Block people, companies or countries from outreach.",
          requestBody: jsonBody(agentToolInputSchemas.omentir_add_restrictions),
          responses: {
            "200": { description: "Blocked" },
            "400": { description: "An entry or country was not recognised. Nothing was blocked" },
          },
        },
        delete: {
          operationId: "removeRestriction",
          summary: "Unblock one person, company or country.",
          requestBody: jsonBody(agentToolInputSchemas.omentir_remove_restriction),
          responses: { "200": { description: "Unblocked" }, "404": { description: "Restriction not found" } },
        },
      },
      "/api/agent/v1/team": {
        get: {
          operationId: "listTeam",
          summary: "List teammates, open invites and seats used.",
          responses: { "200": { description: "Team" } },
        },
      },
      "/api/agent/v1/team/invites": {
        post: {
          operationId: "inviteTeammate",
          summary: "Email someone an invite to this workspace.",
          requestBody: jsonBody(agentToolInputSchemas.omentir_invite_teammate),
          responses: {
            "201": { description: "Invite and its link" },
            "409": { description: "Already in the workspace, or no seats left" },
          },
        },
        delete: {
          operationId: "cancelTeamInvite",
          summary: "Cancel an open invite.",
          requestBody: jsonBody(agentToolInputSchemas.omentir_cancel_team_invite),
          responses: { "200": { description: "Cancelled" }, "404": { description: "Invite not found" } },
        },
      },
      "/api/agent/v1/team/members": {
        delete: {
          operationId: "removeTeammate",
          summary: "Remove a teammate from this workspace.",
          requestBody: jsonBody(agentToolInputSchemas.omentir_remove_teammate),
          responses: { "200": { description: "Removed" }, "404": { description: "Not in this workspace" } },
        },
      },
      "/api/agent/v1/assistants": {
        get: {
          operationId: "listAssistants",
          summary: "List the AI apps and API tokens connected to this workspace.",
          responses: { "200": { description: "Connected assistants" } },
        },
        delete: {
          operationId: "disconnectAssistant",
          summary: "Revoke every token under one assistant's name.",
          requestBody: jsonBody(agentToolInputSchemas.omentir_disconnect_assistant),
          responses: { "200": { description: "Disconnected" }, "404": { description: "Assistant not found" } },
        },
      },
      "/api/agent/v1/profile-photo": {
        put: {
          operationId: "updateProfilePhoto",
          summary: "Replace the owner's profile photo in Omentir.",
          requestBody: jsonBody(agentToolInputSchemas.omentir_update_profile_photo),
          responses: { "200": { description: "Saved" }, "400": { description: "Not an image, or over 2 MB" } },
        },
      },
      "/api/agent/v1/settings": {
        put: {
          operationId: "updateWorkspaceSettings",
          summary:
            "Update workspace settings: the outreach switch, Backfeed, daily limits, delays, old-invite withdrawal, daily summary email, color theme and time zone. Only supplied fields change.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: agentToolInputSchemas.omentir_update_settings,
              },
            },
          },
          responses: {
            "200": { description: "Updated settings" },
            "400": { description: "Nothing to update, or an unknown time zone" },
          },
        },
      },
    },
  });
}
