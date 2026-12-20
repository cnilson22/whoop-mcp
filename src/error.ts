export class ApiError extends Error {
  constructor(
    public code: string,
    message: string,
    public status: number,
    public details?: Record<string, unknown>,
  ) {
    super(message)
  }
}

export function rateLimited(headers: Headers) {
  const retryAfter = wholeNumber(headers.get('Retry-After')) ?? wholeNumber(headers.get('X-RateLimit-Reset'))
  return new ApiError(
    'rate_limited',
    `WHOOP rate limit reached. ${retryAfter === null ? 'Try again later.' : `Retry in ${retryAfter} seconds.`}`,
    429,
    {
      retry_after_seconds: retryAfter,
      limit: headers.get('X-RateLimit-Limit'),
      remaining: wholeNumber(headers.get('X-RateLimit-Remaining')),
    },
  )
}

function wholeNumber(header: string | null): number | null {
  return header !== null && /^\d+$/.test(header.trim()) ? Number(header) : null
}
