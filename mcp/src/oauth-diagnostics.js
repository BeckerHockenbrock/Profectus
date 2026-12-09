export function writeOAuthDiagnostic(event) {
  console.info(JSON.stringify({ component: "profectus_mcp_oauth", ...event }));
}
