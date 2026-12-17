/**
 * How the Sprawniej page and the connector trust each other. The secret from pairing never travels again.
 * 1. Hello: the page names its pairing (a hash of the secret), a nonce and the version of this protocol it speaks; the
 *    connector answers with the id of this start of it (`boot`) and its own version, both signed with the secret.
 *    Either side can then say the other is too old (`OLDEST_PAGE`, `OLDEST_CONNECTOR`).
 * 2. Every request after that is sealed (AES-GCM) with a key for this start only (`sessionKey`): its time, method,
 *    address, headers and body, all of it. It goes to one address (`SEALED_PATH`), so a program holding the port while
 *    the connector is off learns nothing from it. Each answer is sealed back for that request.
 * A request sealed for an earlier start can't be opened after a restart.
 * Web Crypto only, so the page (src/github/connector.ts) and the connector share this file.
 */

export const DEFAULT_PORT = 47615
/**
 * The version of this protocol. Raise it with any change the other side has to know about (a new step, a new sealed
 * field), and raise `OLDEST_PAGE` or `OLDEST_CONNECTOR` only when the other side can't work at all without it.
 * People update the connector later than the page, so a page keeps working with older connectors where it can.
 */
export const PROTOCOL = 1
/** the oldest connector this page works with */
export const OLDEST_CONNECTOR = 1
/** the oldest page this connector works with */
export const OLDEST_PAGE = 1
/** the version the page speaks, on its hello */
export const PROTOCOL_HEADER = 'X-Sprawniej-Protocol'
/** which pairing and nonce, on the way there; the reason for a refusal nobody can seal, on the way back */
export const CONNECTOR_HEADER = 'X-Sprawniej-Connector'
/** the hello's signature */
export const PROOF_HEADER = 'X-Sprawniej-Proof'
/** where every sealed request goes */
export const SEALED_PATH = '/r'
/** request headers passed on to GitHub; the connector sets every other one itself */
export const SENT_HEADERS = ['if-none-match']
/** answer headers the page reads, sealed together with the answer */
export const ANSWER_HEADERS = ['content-type', 'etag', 'retry-after', 'x-ratelimit-remaining', 'x-ratelimit-reset', 'x-oauth-scopes', 'x-accepted-oauth-scopes', 'x-sprawniej-connector']
/** how far a request's time may be from the connector's clock (both run on one computer) */
export const WINDOW = 60_000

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

/** the key requests and answers are sealed with, for one start of the connector */
export const sessionKey = (secret: string, boot: string) => mac(secret, `sprawniej-session\n${boot}`)

/** the connector's signature on its hello answer: this start of it, and the version it speaks */
export const helloMac = (secret: string, nonce: string, boot: string, protocol: number) => mac(secret, `sprawniej-hello\n${nonce}\n${boot}\n${protocol}`)

/** a version as one side said it: a whole number, or 0 when it said none or something else */
export const readProtocol = (said: unknown): number => (typeof said === 'number' && Number.isSafeInteger(said) && said > 0 ? said : typeof said === 'string' && /^[1-9]\d{0,5}$/.test(said) ? Number(said) : 0)

/** what the page asks; `path` as the connector will see it */
export interface Asked {
  method: string
  path: string
  body?: string
  headers?: ConstructorParameters<typeof Headers>[0]
}

/** a request as the connector opened it */
export interface Opened {
  at: number
  method: string
  path: string
  headers: Record<string, string>
  body?: string
}

const seals = new Map<string, Promise<CryptoKey>>()
function sealKey(session: string): Promise<CryptoKey> {
  let k = seals.get(session)
  if (!k)
    seals.set(
      session,
      (k = (async () => {
        const raw = await crypto.subtle.sign('HMAC', await hmacKey(session), text.encode('sprawniej-seal'))
        return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
      })()),
    )
  return k
}

type Way = 'request' | 'answer'
/** one way, one pairing, one nonce: never the same twice under one key */
async function aes(way: Way, id: string, nonce: string) {
  const iv = new Uint8Array(await crypto.subtle.digest('SHA-256', text.encode(`sprawniej-${way}\n${nonce}`))).slice(0, 12)
  return { name: 'AES-GCM', iv, additionalData: text.encode(`sprawniej-${way}\n${id}\n${nonce}`) }
}
async function seal(session: string, way: Way, id: string, nonce: string, meta: object, body?: Uint8Array): Promise<Uint8Array> {
  const m = text.encode(JSON.stringify(meta))
  const plain = new Uint8Array(m.length + 1 + (body?.length ?? 0))
  plain.set(m)
  plain[m.length] = 10
  if (body) plain.set(body, m.length + 1)
  return new Uint8Array(await crypto.subtle.encrypt(await aes(way, id, nonce), await sealKey(session), plain))
}
async function unseal(session: string, way: Way, id: string, nonce: string, sealed: Uint8Array): Promise<{ meta: Record<string, unknown>; body: Uint8Array } | null> {
  try {
    const plain = new Uint8Array(await crypto.subtle.decrypt(await aes(way, id, nonce), await sealKey(session), sealed as Uint8Array<ArrayBuffer>))
    const end = plain.indexOf(10)
    if (end < 0) return null
    const meta: unknown = JSON.parse(new TextDecoder().decode(plain.subarray(0, end)))
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null
    return { meta: meta as Record<string, unknown>, body: plain.slice(end + 1) }
  } catch {
    return null
  }
}
const stringsOnly = (v: unknown, names: string[]): v is Record<string, string> =>
  !!v && typeof v === 'object' && !Array.isArray(v) && Object.entries(v).every(([k, x]) => names.includes(k) && typeof x === 'string')

/** a request sealed for one start of the connector: the header names the pairing and nonce, and tags the body's size; the body is all the rest */
export async function sealRequest(secret: string, boot: string, req: Asked, at = Date.now(), nonce = newNonce()): Promise<{ header: string; nonce: string; body: Uint8Array }> {
  const id = await keyId(secret)
  const h = new Headers(req.headers)
  const headers = Object.fromEntries(SENT_HEADERS.filter((n) => h.has(n)).map((n) => [n, h.get(n)!]))
  const meta = { at, method: req.method.toUpperCase(), path: req.path, headers, hasBody: req.body !== undefined }
  const session = await sessionKey(secret, boot)
  const body = await seal(session, 'request', id, nonce, meta, req.body === undefined ? undefined : text.encode(req.body))
  return { header: `${id}.${nonce}.${await sizeTag(session, id, nonce, body.length)}`, nonce, body }
}

/** the request, or null when it wasn't sealed with this key for this pairing and nonce, or was changed on the way */
export async function openRequest(session: string, id: string, nonce: string, sealed: Uint8Array): Promise<Opened | null> {
  const o = await unseal(session, 'request', id, nonce, sealed)
  if (!o) return null
  const { at, method, path, headers, hasBody } = o.meta
  if (!Number.isSafeInteger(at) || typeof method !== 'string' || typeof path !== 'string' || !path.startsWith('/') || !stringsOnly(headers, SENT_HEADERS) || typeof hasBody !== 'boolean') return null
  return { at: at as number, method, path, headers, ...(hasBody && { body: new TextDecoder().decode(o.body) }) }
}

/** an answer, sealed for the request it answers */
export function sealAnswer(session: string, id: string, nonce: string, status: number, headers: Headers, body: Uint8Array): Promise<Uint8Array> {
  const shown = Object.fromEntries(ANSWER_HEADERS.filter((n) => headers.has(n)).map((n) => [n, headers.get(n)!]))
  return seal(session, 'answer', id, nonce, { status, headers: shown }, body)
}

export async function openAnswer(session: string, id: string, nonce: string, sealed: Uint8Array): Promise<{ status: number; headers: Headers; body: Uint8Array } | null> {
  const o = await unseal(session, 'answer', id, nonce, sealed)
  if (!o) return null
  const { status, headers } = o.meta
  if (!Number.isInteger(status) || (status as number) < 200 || (status as number) > 599 || !stringsOnly(headers, ANSWER_HEADERS)) return null
  return { status: status as number, headers: new Headers(headers), body: o.body }
}

/** compares two signatures in the same time whatever they hold */
export function sameMac(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/** a hello's or a sealed request's header: `<pairing id>.<nonce>` */
export function readTag(header: string): { id: string; nonce: string; mac?: string } | null {
  const m = /^([0-9a-f]{32})\.([\w-]{1,64})(?:\.([0-9a-f]{64}))?$/.exec(header)
  return m ? { id: m[1], nonce: m[2], ...(m[3] && { mac: m[3] }) } : null
}

/**
 * Shows, before the body is read, that a sealed request comes from the page: only it and the connector hold the
 * session key. Covers the body's size, so the connector reads exactly what the page sent, or nothing.
 */
export async function sizeTag(session: string, id: string, nonce: string, size: number): Promise<string> {
  return hex(await crypto.subtle.sign('HMAC', await hmacKey(session), text.encode(`sprawniej-size\n${id}\n${nonce}\n${size}`)))
}

/**
 * The short code `gh sprawniej` shows next to its link, to type into Sprawniej instead of opening the link. Letters
 * and digits that can't be mixed up (Crockford's base 32), 8 of them: 40 bits, and it stops working after a few
 * wrong tries (pairings.ts).
 */
export const SHORT_CODE = { length: 8, alphabet: '0123456789ABCDEFGHJKMNPQRSTVWXYZ' }

/** a new short code, without its dash */
export function newShortCode(): string {
  // 32 letters: each byte's last 5 bits pick one evenly
  return [...crypto.getRandomValues(new Uint8Array(SHORT_CODE.length))].map((b) => SHORT_CODE.alphabet[b & 31]).join('')
}

/** as people read it: two groups of four */
export function showShortCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`
}

/** what someone typed, as the code it means (any case, spaces and dashes, O for 0, I or L for 1), or null */
export function readShortCode(typed: string): string | null {
  const c = typed
    .replace(/[\s\u2010-\u2015-]/g, '')
    .toUpperCase()
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
  return c.length === SHORT_CODE.length && [...c].every((ch) => SHORT_CODE.alphabet.includes(ch)) ? c : null
}
