import type { Env } from "./env";

/** Compares SHA-256 digests so neither the content nor the length of the secret leaks by timing. */
export async function isValidToken(candidate: string, env: Env): Promise<boolean> {
	if (!env.MCP_AUTH_TOKEN) {
		console.error("MCP_AUTH_TOKEN is not set; rejecting all requests");
		return false;
	}
	const encoder = new TextEncoder();
	const [a, b] = await Promise.all([
		crypto.subtle.digest("SHA-256", encoder.encode(candidate)),
		crypto.subtle.digest("SHA-256", encoder.encode(env.MCP_AUTH_TOKEN)),
	]);
	return crypto.subtle.timingSafeEqual(a, b);
}

export async function hasValidBearer(request: Request, env: Env): Promise<boolean> {
	const token = /^Bearer +(\S+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
	return token !== undefined && (await isValidToken(token, env));
}
