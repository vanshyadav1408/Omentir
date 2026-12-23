import { NextRequest, NextResponse } from "next/server";
import { readAgentApiJsonBody, requireAgentApiContext } from "@/lib/server/agent-api";
import { listWorkspaceResources } from "@/lib/server/agent-api-actions";
import { agentApiCaught } from "@/lib/server/agent-api-http";
import { createWorkspaceResource, deleteWorkspaceResource } from "@/lib/server/agent-api-workspace";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const auth = await requireAgentApiContext(request);
  if (!auth.ok) return auth.response;

  return NextResponse.json(await listWorkspaceResources(auth.context));
}

export async function POST(request: NextRequest) {
  const auth = await requireAgentApiContext(request);
  if (!auth.ok) return auth.response;

  const body = await readAgentApiJsonBody(request);
  if (!body.ok) return body.response;

  try {
    return NextResponse.json(await createWorkspaceResource(auth.context, body.body), { status: 201 });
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
    return NextResponse.json(await deleteWorkspaceResource(auth.context, body.body));
  } catch (error) {
    return agentApiCaught(error);
  }
}
