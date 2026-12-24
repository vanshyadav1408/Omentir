import { NextRequest, NextResponse } from "next/server";
import { readAgentApiJsonBody, requireAgentApiContext } from "@/lib/server/agent-api";
import { agentApiCaught } from "@/lib/server/agent-api-http";
import { editScheduledMessageResource } from "@/lib/server/agent-api-workspace";
import {
  AgentApiOperationError,
  listScheduledActionResources,
} from "@/lib/server/agent-api-operations";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const auth = await requireAgentApiContext(request);
  if (!auth.ok) return auth.response;

  const agentId = request.nextUrl.searchParams.get("agentId") || undefined;
  const rawLimit = Number(request.nextUrl.searchParams.get("limit") || "50");
  const rawOffset = Number(request.nextUrl.searchParams.get("offset") || "0");

  try {
    return NextResponse.json(
      await listScheduledActionResources(auth.context, {
        agentId,
        offset: Number.isFinite(rawOffset) ? rawOffset : 0,
        limit: Number.isFinite(rawLimit) ? rawLimit : 50,
      }),
    );
  } catch (error) {
    if (error instanceof AgentApiOperationError) {
      return NextResponse.json(
        { error: error.message, details: error.details },
        { status: error.status },
      );
    }
    throw error;
  }
}

export async function PATCH(request: NextRequest) {
  const auth = await requireAgentApiContext(request);
  if (!auth.ok) return auth.response;

  const body = await readAgentApiJsonBody(request);
  if (!body.ok) return body.response;

  try {
    return NextResponse.json(await editScheduledMessageResource(auth.context, body.body));
  } catch (error) {
    return agentApiCaught(error);
  }
}
