import type { ErrorRequestHandler, Request, RequestHandler, Response } from 'express'
import type winston from 'winston'
import { readFileSync } from 'node:fs'
import { STATUS_CODES } from 'node:http'
import { extname } from 'node:path'
import process from 'node:process'
import { describeError } from '../../../Utils/describeError'
import { escapeHtml } from '../Admin/layout'
import { ERROR_TEMPLATES, LOGO_DATA_URI } from './errorTemplates'

const COMMENT_RE = /<!--[\s\S]*?-->/g
const PLACEHOLDER_RE = /\{\{\s*(\w+)\s*\}\}/g
const STALE_HEADERS = [
  'Content-Security-Policy',
  'Content-Encoding',
  'Content-Length',
  'Content-Range',
  'ETag',
  'Last-Modified',
]

export interface ErrorPagesOptions {
  logger: winston.Logger
  /** The project's own copy of a file, e.g. `errors/404.html`, undefined when it has none */
  publishedFile?(path: string): string | undefined
  appName?(): string | undefined
  /** Where the game is, undefined when this server doesn't serve it */
  homeUrl?(): string | undefined
}

export interface ErrorDetails {
  /** What was thrown, shown outside production */
  err?: unknown
  /** Why, for the visitor. Always shown */
  reason?: string
}

/**
 * Whether a browser asked for a page, rather than a script for data or a page for one of its files. Those get
 * Express's short answer
 */
function wantsPage(req: Request): boolean {
  if ((req.method !== 'GET' && req.method !== 'HEAD') || req.path.startsWith('/api/'))
    return false
  // An address with an extension, like /wp-login.php, is a page only to who says so. A missing image isn't
  return !!req.headers.accept?.includes('text/html') || (!extname(req.path) && !!req.accepts('html'))
}

/** The status an error asks for, like the 400 of a malformed URL, else 500 */
function statusOf(err: unknown): number {
  const { status, statusCode } = (err ?? {}) as { status?: unknown, statusCode?: unknown }
  const wanted = status ?? statusCode
  return typeof wanted === 'number' && Number.isInteger(wanted) && wanted >= 400 && wanted <= 599
    ? wanted
    : 500
}

/**
 * The HTML pages for errors: the project's `resources/@mavonengine/core/errors/<status>.html`, else the engine's.
 * Read on every use, so a changed page shows without a restart
 */
export default class ErrorPages {
  constructor(private options: ErrorPagesOptions) {}

  /** Answer with the page for `status`. False, with nothing sent, when there is none or the request wants no page */
  send(req: Request, res: Response, status: number, { err, reason }: ErrorDetails = {}): boolean {
    if (res.headersSent || !wantsPage(req))
      return false
    const template = this.template(status)
    if (template === undefined)
      return false

    const values: Record<string, string | undefined> = {
      status: String(status),
      message: STATUS_CODES[status],
      reason,
      path: req.originalUrl.split('?')[0],
      appName: this.options.appName?.(),
      homeUrl: this.options.homeUrl?.(),
      logo: LOGO_DATA_URI,
      error: err !== undefined && process.env.NODE_ENV !== 'production'
        ? describeError(err)
        : undefined,
    }
    const html = template
      .replace(COMMENT_RE, '')
      .replace(PLACEHOLDER_RE, (_match, name: string) => escapeHtml(values[name]))

    // Set by an earlier handler for its own answer. The admin panel's policy would block the page's styles
    for (const header of STALE_HEADERS)
      res.removeHeader(header)
    res.status(status)
      .set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
      .type('html')
      .send(html)
    return true
  }

  /** For requests nothing answered. Register it after every route */
  readonly notFound: RequestHandler = (req, res, next) => {
    if (!this.send(req, res, 404))
      next()
  }

  /** For errors routes threw or passed to `next()`. Without a page for one, Express answers and logs it */
  readonly onError: ErrorRequestHandler = (err: unknown, req, res, next) => {
    const status = statusOf(err)
    if (!this.send(req, res, status, { err })) {
      next(err)
      return
    }
    if (status >= 500)
      this.options.logger.error(`${req.method} ${req.path} failed: ${describeError(err)}`)
  }

  private template(status: number): string | undefined {
    const file = this.options.publishedFile?.(`errors/${status}.html`)
    if (file) {
      try {
        return readFileSync(file, 'utf8')
      }
      catch (err) {
        this.options.logger.warn(`Could not read the error page ${file}, using the engine's: ${(err as Error).message}`)
      }
    }
    return ERROR_TEMPLATES[status]
  }
}
