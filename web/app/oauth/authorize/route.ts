import { handleRemoteRequest } from "profectus-mcp/remote";

export function GET(request: Request) {
  return handleRemoteRequest("authorize", request);
}

export function POST(request: Request) {
  return handleRemoteRequest("completeConsent", request);
}
