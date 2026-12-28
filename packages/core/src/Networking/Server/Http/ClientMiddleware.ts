import type { NextFunction, Request, RequestHandler, Response } from 'express'
import type { Server as NodeServer } from 'node:http'
import type { ViteDevServer } from 'vite'
import type winston from 'winston'
import { existsSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import express from 'express'
import { resolveInside } from '../../../Plugins/ProjectConfig'

export interface ClientOptions {
  /** Client project directory, where index.html and vite.config live */
  root: string

  /**
   * Serve the client source through Vite with hot reload instead of the built files.
   * Off by default so production never loads Vite, whatever NODE_ENV says.
   */
  dev?: boolean

  /** Built client served when `dev` is off. Default `<root>/dist` */
  dist?: string

  /**
   * Pages the client's own router shows, as Express paths like `/lobby/:id`: they get index.html. `true` for every
   * path, when the client shows its own page for unknown ones. Without it, only `/` and the client's other HTML files
   * are pages, and anything else is a 404
   */
  routes?: string[] | true
}

/** Whether a request can be for a page at all. Paths with a file extension are files */
function isPageRequest(req: Request): boolean {
  return (req.method === 'GET' || req.method === 'HEAD')
    && !req.path.startsWith('/api/')
    && !extname(req.path)
    && !!req.accepts('html')
}

/** Whether a request is for `/` or one of the `routes` that index.html answers */
export function indexMatcher(routes: ClientOptions['routes'] = []): (req: Request) => boolean {
  if (routes === true)
    return isPageRequest

  // A router of its own, so Express's path syntax decides without the routes being listed as endpoints
  const router = express.Router()
  router.get(['/', ...routes], (_req, res) => {
    (res as { matched?: boolean }).matched = true
  })
  return (req) => {
    if (!isPageRequest(req))
      return false
    const result = {} as Response & { matched?: boolean }
    router(req, result, () => {})
    return !!result.matched
  }
}

/**
 * Absolute root with Windows 8.3 short names (`RUNNER~1`) expanded.
 * Vite denies any path with a short-name segment, so a short root would 403 every request.
 */
function viteRoot(root: string): string {
  const absolute = resolve(root)
  return existsSync(absolute)
    ? realpathSync.native(absolute)
    : absolute
}

/** The HTML file of the client that `path` is the address of, like Vite's own: `/about` is about.html, `/docs/` is docs/index.html */
function htmlFileOf(root: string, path: string): string | undefined {
  let name: string
  try {
    name = decodeURIComponent(path).slice(1)
  }
  catch {
    return undefined
  }
  if (name === '' || name.endsWith('/'))
    name += 'index.html'
  else if (!name.endsWith('.html'))
    name += '.html'
  const file = name.includes('\0')
    ? undefined
    : resolveInside(root, name)
  return file && existsSync(file)
    ? name
    : undefined
}

/**
 * Serve the client source through a Vite dev server in middleware mode.
 * Hot reload shares the HTTP server's port. Requests that arrive while Vite is starting wait for it.
 * Vite leaves the pages to us (`appType: 'custom'`), as it would answer every unknown path with index.html or an
 * empty 404.
 */
export function devClientMiddleware(root: string, server: NodeServer, logger: winston.Logger, routes?: ClientOptions['routes']): RequestHandler {
  const clientRoot = viteRoot(root)
  const vite: Promise<ViteDevServer> = import('vite').then(({ createServer }) => createServer({
    root: clientRoot,
    appType: 'custom',
    server: {
      middlewareMode: true,
      hmr: { server },
    },
  }))

  vite.then(
    (dev) => {
      logger.info(`Serving the client from ${root} through Vite`)
      server.on('close', () => void dev.close())
    },
    err => logger.error(`Could not start Vite for the client: ${(err as Error).message}`),
  )

  const isIndex = indexMatcher(routes)

  const servePage = async (dev: ViteDevServer, req: Request, res: Response, next: NextFunction) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || !req.accepts('html')) {
      next()
      return
    }
    const name = htmlFileOf(clientRoot, req.path) ?? (isIndex(req)
      ? htmlFileOf(clientRoot, '/')
      : undefined)
    if (!name) {
      next()
      return
    }
    const html = await dev.transformIndexHtml(`/${name}`, await readFile(join(clientRoot, name), 'utf8'), req.originalUrl)
    res.set({ 'Cache-Control': 'no-cache', ...dev.config.server.headers }).type('html').send(html)
  }

  return (req: Request, res: Response, next: NextFunction) => {
    vite.then(dev => dev.middlewares(req, res, (err?: unknown) => {
      if (err)
        next(err)
      else
        servePage(dev, req, res, next).catch(next)
    }), next)
  }
}

/**
 * Serve a built client: its files, with `/about` for about.html, and index.html for `/` and the `routes`.
 * Other paths are left to the 404 page. Returns undefined when there is nothing built at `dist`.
 */
export function staticClientMiddleware(dist: string, routes?: ClientOptions['routes']): RequestHandler | undefined {
  const index = join(dist, 'index.html')
  if (!existsSync(index))
    return undefined

  const isIndex = indexMatcher(routes)
  const router = express.Router()
  router.use(express.static(dist, {
    extensions: ['html'],
    redirect: false,
  }))
  router.use((req, res, next) => {
    if (isIndex(req))
      res.sendFile(resolve(index))
    else
      next()
  })

  return router
}
