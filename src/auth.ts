const encoder = new TextEncoder();

/**
 * Compares HMACs under a one-off random key rather than the raw strings, so neither the
 * length nor any matching prefix of the expected token is observable through timing.
 */
export async function verifyTokenConstantTime(provided: string, expected: string): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    "raw",
    crypto.getRandomValues(new Uint8Array(32)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const [a, b] = await Promise.all(
    [provided, expected].map(async (s) => new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(s))))
  ) as [Uint8Array, Uint8Array];
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  // An unset secret must never authenticate, not even against an empty token.
  return diff === 0 && Boolean(expected);
}

export async function verifyBearerAuth(request: Request, expectedToken: string | undefined): Promise<boolean> {
  const token = /^Bearer +(\S+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1] ?? "";
  return verifyTokenConstantTime(token, expectedToken ?? "");
}

export function unauthorizedResponse(): Response {
  return Response.json(
    { error: { code: "unauthorized", message: "Send a valid 'Authorization: Bearer <MCP_AUTH_TOKEN>' header." } },
    { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="whoop-mcp"', "Cache-Control": "no-store" } }
  );
}
