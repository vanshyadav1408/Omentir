import { NextRequest, NextResponse } from "next/server";
import { readAgentApiJsonBody, requireAgentApiContext } from "@/lib/server/agent-api";
import { agentApiCaught } from "@/lib/server/agent-api-http";
import {
  addRestrictionsResource,
  listRestrictionsResource,
  removeRestrictionResource,
} from "@/lib/server/agent-api-workspace";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const auth = await requireAgentApiContext(request);
  if (!auth.ok) return auth.response;

  try {
    return NextResponse.json(await listRestrictionsResource(auth.context));
  } catch (error) {
    return agentApiCaught(error);
  }
}

export async function POST(request: NextRequest) {
  const auth = await requireAgentApiContext(request);
  if (!auth.ok) return auth.response;

  const body = await readAgentApiJsonBody(request);
  if (!body.ok) return body.response;

  try {
    return NextResponse.json(await addRestrictionsResource(auth.context, body.body));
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
    return NextResponse.json(await removeRestrictionResource(auth.context, body.body));
  } catch (error) {
    return agentApiCaught(error);
  }
}
