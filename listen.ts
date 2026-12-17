/** The connector's port on this computer, never shared. */

/** the biggest request the page sends: one file of a save (src/github/api.ts sends big ones on their own) */
const BIGGEST = 64 * 1024 * 1024

export function listen(port: number, fetch: (req: Request) => Promise<Response> | Response) {
  return Bun.serve({
    hostname: '127.0.0.1',
    port,
    // never shares the port: a second connector, or anything else on it, means this one doesn't start
    reusePort: false,
    idleTimeout: 120,
    maxRequestBodySize: BIGGEST,
    development: false,
    error: () => new Response('Something went wrong.\n', { status: 500 }),
    fetch,
  })
}
