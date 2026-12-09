type RemoteHandler = "mcp" | "authorizationServer" | "protectedResource" | "authorize" | "completeConsent" | "exchange";

export function handleRemoteRequest(handler: RemoteHandler, request: Request): Promise<Response>;
