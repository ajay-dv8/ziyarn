import { headers } from "next/headers";
import { NextResponse } from "next/server";

import { DomainServiceError } from "@repo/api/domains";

import { domainsService } from "@/services/domains-service";

export const runtime = "nodejs";

type Params = { params: Promise<{ domainId: string; endUserId: string }> };

function errorResponse(error: unknown) {
  if (error instanceof DomainServiceError) {
    return NextResponse.json(
      { error: { code: error.code, message: error.message } },
      { status: error.status },
    );
  }
  console.error("end-user operation failed:", error);
  return NextResponse.json(
    { error: { code: "INTERNAL", message: "Something went wrong" } },
    { status: 500 },
  );
}

/** Hard-deletes the end user; conversations and messages cascade. */
export async function DELETE(_request: Request, { params }: Params) {
  try {
    const { domainId, endUserId } = await params;
    await domainsService.deleteEndUser(domainId, endUserId, await headers());
    return new NextResponse(null, { status: 204 });
  } catch (error) {
    return errorResponse(error);
  }
}

/** Scrubs identity fields but keeps the conversation transcript. */
export async function PATCH(_request: Request, { params }: Params) {
  try {
    const { domainId, endUserId } = await params;
    const result = await domainsService.anonymiseEndUser(
      domainId,
      endUserId,
      await headers(),
    );
    return NextResponse.json(result);
  } catch (error) {
    return errorResponse(error);
  }
}
