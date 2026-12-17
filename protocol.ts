/**
 * How the Sprawniej page and the connector trust each other. The secret from pairing never travels again.
 * 1. Hello: the page names its pairing (a hash of the secret) and a nonce; the connector answers with the id of this
 *    start of it (`boot`), signed with the secret. Until a hello checks out, the page sends nothing else, so a program
 *    that took the port while the connector was off only ever hears hellos.
 * 2. Each request is signed with a key for this start only (`sessionKey`), with its time, a nonce, and everything
 *    GitHub gets: method, address, the headers passed on, the body. Each answer is signed back.
 * A signature made for an earlier start is worthless after a restart.
 * Web Crypto only, so the page (src/github/connector.ts) and the connector share this file.
 */

export const DEFAULT_PORT = 47615
/** the request's signature on the way there, the reason for a refusal on the way back */
export const CONNECTOR_HEADER = 'X-Sprawniej-Connector'
/** the answer's signature */
export const PROOF_HEADER = 'X-Sprawniej-Proof'
/** request headers passed on to GitHub, signed together with the request */
export const SENT_HEADERS = ['accept', 'content-type', 'if-none-match', 'x-github-api-version']
/** answer headers the page reads, signed together with the answer */
export const SIGNED_HEADERS = ['content-type', 'etag', 'retry-after', 'x-ratelimit-remaining', 'x-ratelimit-reset', 'x-oauth-scopes', 'x-accepted-oauth-scopes', 'x-sprawniej-connector']
/** how far a request's time may be from the connector's clock (both run on one computer) */
export const WINDOW = 60_000

export interface Signature {
  /** which pairing: a hash of its secret, so the secret itself isn't sent */
  id: string
  at: number
  nonce: string
  mac: string
}

const text = new TextEncoder()

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('')
const b64url = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const sha256 = async (data: Uint8Array | string) => hex(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? text.encode(data) : (data as Uint8Array<ArrayBuffer>)))

const keys = new Map<string, Promise<CryptoKey>>()
function hmacKey(secret: string): Promise<CryptoKey> {
  let k = keys.get(secret)
  if (!k) keys.set(secret, (k = crypto.subtle.importKey('raw', text.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])))
  return k
}
const mac = async (secret: string, message: string) => b64url(await crypto.subtle.sign('HMAC', await hmacKey(secret), text.encode(message)))

export async function keyId(secret: string): Promise<string> {
  return (await sha256(`sprawniej-pairing\n${secret}`)).slice(0, 32)
}

export const newNonce = () => b64url(crypto.getRandomValues(new Uint8Array(16)).buffer)

/** the key requests and answers are signed with, for one start of the connector */
export const sessionKey = (secret: string, boot: string) => mac(secret, `sprawniej-session\n${boot}`)

/** the connector's signature on its hello answer */
export const helloMac = (secret: string, nonce: string, boot: string) => mac(secret, `sprawniej-hello\n${nonce}\n${boot}`)

/** what the page asks; `path` as the connector will see it */
export interface Asked {
  method: string
  path: string
  body?: string
  headers?: ConstructorParameters<typeof Headers>[0]
}

/** the header value for a request, and its nonce (the answer must be signed for that nonce) */
export async function signRequest(secret: string, boot: string, req: Asked, at = Date.now(), nonce = newNonce()): Promise<{ header: string; nonce: string }> {
  return { header: [await keyId(secret), at, nonce, await requestMac(await sessionKey(secret, boot), at, nonce, req)].join('.'), nonce }
}

export function readSignature(header: string): Signature | null {
  const m = /^([0-9a-f]{32})\.(\d{1,15})\.([\w-]{1,64})\.([\w-]{43})$/.exec(header)
  return m ? { id: m[1], at: Number(m[2]), nonce: m[3], mac: m[4] } : null
}

export async function requestMac(key: string, at: number, nonce: string, req: Asked): Promise<string> {
  const h = new Headers(req.headers)
  const sent = SENT_HEADERS.map((n) => `${n}:${h.get(n) ?? ''}`)
  return mac(key, ['sprawniej-request', at, nonce, req.method.toUpperCase(), req.path, ...sent, await sha256(req.body ?? '')].join('\n'))
}

export async function answerMac(key: string, nonce: string, status: number, headers: Headers, body: Uint8Array): Promise<string> {
  const shown = SIGNED_HEADERS.map((h) => `${h}:${headers.get(h) ?? ''}`)
  return mac(key, ['sprawniej-answer', nonce, status, ...shown, await sha256(body)].join('\n'))
}

/** compares two signatures in the same time whatever they hold */
export function sameMac(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/** a hello's header: `<pairing id>.<nonce>` */
export function readHello(header: string): { id: string; nonce: string } | null {
  const m = /^([0-9a-f]{32})\.([\w-]{1,64})$/.exec(header)
  return m ? { id: m[1], nonce: m[2] } : null
}
