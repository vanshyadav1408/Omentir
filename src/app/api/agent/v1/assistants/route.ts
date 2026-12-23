import { NextRequest, NextResponse } from "next/server";
import { readAgentApiJsonBody, requireAgentApiContext } from "@/lib/server/agent-api";
import { agentApiCaught } from "@/lib/server/agent-api-http";
import {
  disconnectAssistantResource,
  listAssistantsResource,
} from "@/lib/server/agent-api-workspace";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const auth = await requireAgentApiContext(request);
  if (!auth.ok) return auth.response;

  try {
    return NextResponse.json(await listAssistantsResource(auth.context));
  } catch (error) {
    return agentApiCaught(error);
  }
}

export async function DELETE(request: NextRequest) {
  const auth = await requireAgentApiContext(request);
  if (!auth.ok) return auth.response;

  const body = await readAgentApiJsonBody(request);
  if (!body.ok) return body.response;

  try {
    return NextResponse.json(await disconnectAssistantResource(auth.context, body.body));
  } catch (error) {
    return agentApiCaught(error);
  }
}
