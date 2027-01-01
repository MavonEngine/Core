import type { IncomingMessage } from 'node:http'
import { Buffer } from 'node:buffer'
import { fromThisMachine } from '../Networking/Server/Http/localRequest.js'

/** Whether a request comes from this machine, and not through a tunnel or reverse proxy on it */
export function fromLocalhost(req: IncomingMessage): boolean {
  return fromThisMachine(req)
}

/**
 * Whether a request comes from a page of this dev server, or from no page at all (a tool on this machine).
 * A request another site makes from the browser says so in these headers.
 */
export function fromThisPage(req: IncomingMessage): boolean {
  const site = req.headers['sec-fetch-site']
  if (typeof site === 'string')
    return site === 'same-origin'

  const { origin } = req.headers
  if (typeof origin !== 'string')
    return true

  try {
    return new URL(origin).host === req.headers.host
  }
  catch {
    return false
  }
}

/** The body of a request as text, rejecting one larger than `maxBytes` */
export function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk: string) => {
      body += chunk
      if (body.length > maxBytes) {
        reject(new Error(`Body is larger than ${maxBytes} bytes`))
        req.destroy()
      }
    })
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}

/** The body of a request as bytes, rejecting one larger than `maxBytes` */
export function readBinaryBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let length = 0
    req.on('data', (chunk: Buffer) => {
      length += chunk.length
      if (length > maxBytes) {
        reject(new Error(`Body is larger than ${maxBytes} bytes`))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}
