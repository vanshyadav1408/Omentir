import { NextRequest, NextResponse } from "next/server";
import { requireAgentApiContext } from "@/lib/server/agent-api";
import {
  AgentApiOperationError,
  listConversationResources,
} from "@/lib/server/agent-api-operations";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const auth = await requireAgentApiContext(request);
  if (!auth.ok) return auth.response;

  const rawLimit = Number(request.nextUrl.searchParams.get("limit") || "50");
  const rawOffset = Number(request.nextUrl.searchParams.get("offset") || "0");

  try {
    return NextResponse.json(
      await listConversationResources(auth.context, {
        limit: Number.isFinite(rawLimit) ? rawLimit : 50,
        filter: request.nextUrl.searchParams.get("filter") || undefined,
        query: request.nextUrl.searchParams.get("query") || undefined,
        offset: Number.isFinite(rawOffset) ? rawOffset : 0,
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
