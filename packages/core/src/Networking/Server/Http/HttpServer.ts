import type { Express, NextFunction, Request, RequestHandler, Response } from 'express'
import type { IncomingMessage, Server as NodeServer } from 'node:http'
import type winston from 'winston'
import type { AdminToken, ServerPluginInfo } from '../../../Plugins/types'
import type { NetDebugSource } from '../../Debug/sync'
import type { AdminPanelOptions } from '../Admin/AdminPanel'
import type DatabaseInspector from '../Stats/DatabaseInspector'
import type LogBuffer from '../Stats/LogBuffer'
import type RequestLog from '../Stats/RequestLog'
import type ServerMetrics from '../Stats/ServerMetrics'
import type WorldInspector from '../Stats/WorldInspector'
import type { ClientOptions } from './ClientMiddleware'
import { Buffer } from 'node:buffer'
import { timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import process from 'node:process'
import express from 'express'
import { parseEntityQuery } from '../../../Dev/inspect'
import { parseNetRecordQuery } from '../../Debug/NetRecorder'
import AdminPanel from '../Admin/AdminPanel'
import { registerEnginePages } from '../Admin/enginePages'
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from '../Stats/DatabaseInspector'
import { devEndpointsEnabled } from '../Stats/WorldInspector'
import { devClientMiddleware, indexMatcher, staticClientMiddleware } from './ClientMiddleware'
import ErrorPages from './ErrorPages'
import { isLocalRequest } from './localRequest'
import RouteCatalog, { describeAuth, describeRoute } from './RouteCatalog'

export { parseEntityQuery }

export interface MetricsEndpointOptions {
  /**
   * Expose GET /api/game/metrics, GET /api/game/logs, GET /api/game/requests, GET /api/game/routes
   * and GET /api/game/plugins.
   * Defaults to true, but in production it stays off unless a token is set.
   */
  enabled?: boolean

  /**
   * Required as `Authorization: Bearer <token>` or `?token=<token>`.
   * Without a token the endpoint only answers requests from loopback addresses.
   */
  token?: string
}

/** Where the admin token is read from when the server's options don't give one */
export const ADMIN_TOKEN_ENV = 'MAVONENGINE_ADMIN_TOKEN'

/** Where the address to listen on is read from when the server's options don't give one */
export const HTTP_HOST_ENV = 'MAVONENGINE_HTTP_HOST'

export interface HttpServerOptions {
  port?: number
  /** The address to listen on. Default: every address of the machine */
  host?: string
  /**
   * The server's admin token: what `requireAdmin` asks for, and what the metrics endpoints take as well.
   * Without one, `requireAdmin` only lets requests from localhost through, and none in production.
   */
  adminToken?: string
  metrics?: MetricsEndpointOptions
  /** Serves recent log entries on GET /api/game/logs when given */
  logs?: LogBuffer
  /** Records the requests this server receives and serves them on GET /api/game/requests when given */
  requests?: RequestLog
  /** Serve the game client from this server, see `serveClient()` */
  client?: ClientOptions
  /**
   * Serves the scene and the world's entities on GET /api/game/dev/* when given (used by `mavonengine mcp`).
   * These routes only exist outside production (NODE_ENV !== 'production'), whatever token is set,
   * and are protected like the metrics endpoint.
   */
  inspector?: WorldInspector
  /**
   * Serves the recorded packets, network events and the state sync on GET /api/game/dev/net/* when given.
   * Same rules as `inspector`: never in production.
   */
  net?: NetDebugSource
  /** Serves the project's plugins on GET /api/game/plugins when given */
  plugins?(): ServerPluginInfo[]
  /** Serves the database's tables and rows on GET /api/game/database/* when given, to whoever has the admin token */
  database?: DatabaseInspector
  /** The admin panel under `/admin`, see `AdminPanel` */
  admin?: AdminPanelOptions
  /** The game's name, shown in the admin panel and given to the error pages */
  appName?(): string | undefined
  /** The project's own copy of a file the engine publishes, e.g. `errors/404.html`, undefined when it has none */
  publishedFile?(path: string): string | undefined
}

/**
 * How recently metrics must have been requested for a dashboard to count as watching.
 * Comfortably above the dashboard's default 1s poll and its 10s retry backoff.
 */
export const METRICS_CLIENT_TIMEOUT_MS = 15000

/** Shown as the `auth` of the engine's protected routes in GET /api/game/routes */
const METRICS_AUTH = 'The metrics token as `Authorization: Bearer <token>` or `?token=`. Without a configured token: requests from localhost only, and off in production'

/**
 * What `req.ip` is for a request, by the app's `trust proxy`. Also for those that never go through Express and so have
 * no `ip`, like WebSocket upgrades
 */
function clientAddress(app: Express, req: IncomingMessage): string | undefined {
  const asExpress = Object.create(app.request, {
    headers: { value: req.headers },
    socket: { value: req.socket },
  }) as Request
  return asExpress.ip
}

export default class HttpServer {
  readonly app: Express

  /** Lists every route of `app`, see GET /api/game/routes */
  readonly routes: RouteCatalog

  /**
   * Guard for routes that change the server or tell what not everyone should know: put it in front of the handler.
   * With an admin token it wants `Authorization: Bearer <token>`, without one it only lets localhost through, and in
   * production nobody: behind a reverse proxy on the same machine, everyone comes from localhost.
   * One token for the engine and every plugin, so nothing needs a token of its own.
   */
  readonly requireAdmin: RequestHandler

  /** Checks a candidate against the admin token without giving the token away, for logins that take it as a password */
  readonly adminToken: AdminToken

  /**
   * The admin panel: a layout with a sidebar under `/admin` that the engine and plugins add pages to
   * (`ctx.admin.page()` in a plugin). Everything under its path sits behind its login.
   */
  readonly admin: AdminPanel

  /** The HTML pages for errors, see `serveErrorPages()` */
  readonly errorPages: ErrorPages

  private port: number
  private host?: string
  private adminSecret?: string
  private metricsOptions: MetricsEndpointOptions
  private logs?: LogBuffer
  private requests?: RequestLog
  private clientOptions?: ClientOptions
  private inspector?: WorldInspector
  private net?: NetDebugSource
  private plugins?: () => ServerPluginInfo[]
  private database?: DatabaseInspector
  private lastMetricsRequestAt?: number
  private listener?: NodeServer

  constructor(
    private logger: winston.Logger,
    private metrics: ServerMetrics,
    options: HttpServerOptions = {},
    app: Express = express(),
  ) {
    this.app = app
    this.port = options.port ?? 8050
    this.host = options.host || undefined
    const secret = options.adminToken || undefined
    this.adminSecret = secret
    this.adminToken = {
      configured: !!secret,
      matches: candidate => !!secret && typeof candidate === 'string' && safeEqual(candidate, secret),
    }
    this.requireAdmin = describeAuth(
      (req, res, next) => this.authorizeAdmin(req, res, next),
      secret
        ? 'The server\'s admin token as `Authorization: Bearer <token>`'
        : `Requests from localhost only, and none in production. Set the server's admin token (\`adminToken\` in its options, or ${ADMIN_TOKEN_ENV}) to use it from elsewhere`,
    )
    this.metricsOptions = options.metrics ?? {}
    this.logs = options.logs
    this.requests = options.requests
    this.clientOptions = options.client
    this.inspector = options.inspector
    this.net = options.net
    this.plugins = options.plugins
    this.database = options.database
    this.routes = new RouteCatalog(app)
    this.admin = new AdminPanel({
      adminToken: this.adminToken,
      logger,
      appName: options.appName,
      // Only to browsers opening a page: scripts, like the pages' own polling, keep the text
      errorPage: (req, res, status, reason) => !!req.headers.accept?.includes('text/html')
        && this.errorPages.send(req, res, status, { reason }),
    }, options.admin)
    this.errorPages = new ErrorPages({
      logger,
      appName: options.appName,
      publishedFile: options.publishedFile,
      homeUrl: () => this.clientOptions && '/',
    })

    this.routes.registerAs({ source: 'engine' }, () => {
      this.admin.mount(app)
      registerEnginePages(this.admin, {
        health: () => this.metrics.health(),
        routes: () => this.routes.list(),
        plugins: this.plugins,
        inspector: this.inspector,
      })
      this.registerHealthEndpoint()
      this.registerMetricsEndpoint()
      this.registerLogsEndpoint()
      this.registerRequestsEndpoint()
      this.registerRoutesEndpoint()
      this.registerPluginsEndpoint()
      if (this.database)
        this.registerDatabaseEndpoints(this.database)

      if (this.devEndpointsEnabled)
        this.registerDevEndpoints()
      if (this.net && devEndpointsEnabled())
        this.registerNetEndpoints(this.net)
    })
  }

  /**
   * Whether GET /api/game/dev/* is registered: an inspector was given and the server isn't running in production
   */
  get devEndpointsEnabled() {
    return !!this.inspector && devEndpointsEnabled()
  }

  start() {
    this.logger.info('Starting @mavon/engine - HTTP Server')
    this.listener = this.host
      ? this.app.listen(this.port, this.host)
      : this.app.listen(this.port)
    this.requests?.attach(this.listener, req => clientAddress(this.app, req))

    this.logger.info(`Visit game server status: http://localhost:${this.port}/api/game/health`)
    if (this.admin.enabled)
      this.logger.info(`Admin panel: http://localhost:${this.port}${this.admin.path}/`)
  }

  /**
   * The underlying Node HTTP server, once started.
   */
  get server(): NodeServer | undefined {
    return this.listener
  }

  /**
   * Mount the game client configured in `options.client`. Call it after every other route is registered,
   * because the client answers the page requests that are left.
   * Returns whether a client is being served.
   */
  serveClient(): boolean {
    const client = this.clientOptions
    if (!client || !this.listener)
      return false

    if (client.dev) {
      this.app.use(devClientMiddleware(client.root, this.listener, this.logger, client.routes))
      return true
    }

    const dist = client.dist ?? join(client.root, 'dist')
    const middleware = staticClientMiddleware(dist, client.routes)
    if (!middleware) {
      this.logger.warn(`No built client at ${dist}, run the client build to serve it from the game server`)
      const isIndex = indexMatcher(client.routes)
      this.app.use((req, res, next) => {
        if (!isIndex(req) || !this.errorPages.send(req, res, 503))
          next()
      })
      return false
    }

    this.app.use(middleware)
    this.logger.info(`Serving the built client from ${dist}: http://localhost:${this.port}/`)
    return true
  }

  /**
   * Answer page requests nothing else does with the 404 page, and errors of routes with the page for their status.
   * Call it last, after `serveClient()`. API requests and missing files keep Express's short answer.
   */
  serveErrorPages() {
    this.app.use(this.errorPages.notFound)
    this.app.use(this.errorPages.onError)
  }

  get metricsEnabled() {
    const { enabled = true, token } = this.metricsOptions

    if (!enabled)
      return false

    return process.env.NODE_ENV !== 'production' || !!token || !!this.adminSecret
  }

  private registerHealthEndpoint() {
    this.app.get('/api/game/health', describeRoute({
      summary: 'Whether the server is up',
      response: 'Server time, uptime in seconds and how many players, entities, physics bodies and colliders there are',
      auth: 'None',
    }), (_req, res) => {
      res.json(this.metrics.health())
    })
  }

  private registerMetricsEndpoint() {
    this.app.get('/api/game/metrics', describeRoute({
      summary: 'Server statistics',
      description: 'What `mavonengine dashboard` shows: players, CPU, bandwidth, tick times and memory, each with its recent history.',
      response: 'A `ServerMetricsSnapshot`',
      auth: METRICS_AUTH,
    }), (req, res, next) => this.authorizeMetrics(req, res, next), (_req, res) => {
      this.lastMetricsRequestAt = Date.now()
      res.json(this.metrics.snapshot())
    })
  }

  /**
   * Whether something (usually `mavonengine dashboard`) has fetched metrics recently.
   */
  metricsClientActive(now = Date.now()) {
    return this.lastMetricsRequestAt !== undefined && now - this.lastMetricsRequestAt < METRICS_CLIENT_TIMEOUT_MS
  }

  /**
   * GET /api/game/logs?after=<id> returns the entries newer than `after`.
   */
  private registerLogsEndpoint() {
    this.app.get('/api/game/logs', describeRoute({
      summary: 'Recent server log entries',
      query: { after: 'Only entries with an id above this one. Default 0, which returns everything still kept' },
      response: '`{ entries, latestId }`, or 404 when the server keeps no logs',
      auth: METRICS_AUTH,
    }), (req, res, next) => this.authorizeMetrics(req, res, next), (req, res) => {
      if (!this.logs) {
        res.status(404).end()
        return
      }

      const after = Number(req.query.after ?? 0)
      res.json(this.logs.since(Number.isFinite(after)
        ? after
        : 0))
    })
  }

  /**
   * GET /api/game/requests?after=<id> returns the HTTP requests recorded after `after`.
   */
  private registerRequestsEndpoint() {
    this.app.get('/api/game/requests', describeRoute({
      summary: 'Recent HTTP requests to this server',
      query: { after: 'Only requests with an id above this one. Default 0, which returns everything still kept' },
      response: '`{ entries, latestId }`, or 404 when the server records no requests',
      auth: METRICS_AUTH,
    }), (req, res, next) => this.authorizeMetrics(req, res, next), (req, res) => {
      if (!this.requests) {
        res.status(404).end()
        return
      }

      const after = Number(req.query.after ?? 0)
      res.json(this.requests.since(Number.isFinite(after)
        ? after
        : 0))
    })
  }

  /**
   * GET /api/game/routes lists every HTTP endpoint of this server: the engine's, the game's and those of plugins.
   * Read from the app when asked, so it is always what the server answers right now.
   */
  private registerRoutesEndpoint() {
    this.app.get('/api/game/routes', describeRoute({
      summary: 'Every HTTP endpoint of this server',
      description: 'The engine\'s own endpoints, the ones the game registered and those of plugins, read from the running server. Routes say what they do with `describeRoute()`.',
      response: '`{ routes }`, each with its method, path, source and whatever it was described with',
      auth: METRICS_AUTH,
    }), (req, res, next) => this.authorizeMetrics(req, res, next), (_req, res) => {
      res.json({
        routes: this.routes.list(),
      })
    })
  }

  /**
   * GET /api/game/database                        the database plugin, the tables with whose they are and their row counts, the migrations that ran
   * GET /api/game/database/tables/:name?offset=&limit=   a page of a table's rows
   *
   * Only read, and only with the admin token: the database has what players did and said.
   */
  private registerDatabaseEndpoints(database: DatabaseInspector) {
    const failed = (res: Response, err: unknown) => {
      this.logger.error(`Could not read the database: ${(err as Error)?.message ?? err}`)
      res.status(500).json({ error: `Could not read the database: ${(err as Error)?.message ?? err}` })
    }

    this.app.get('/api/game/database', describeRoute({
      summary: 'The database and its tables',
      description: 'Which plugin gives the database, every table with the plugin it belongs to, its columns and its number of rows, and the migrations each plugin ran. `provider` is null when the project has no database plugin.',
      response: '`{ provider, tables, migrations }`',
    }), this.requireAdmin, (_req, res) => {
      database.overview().then(overview => res.json(overview), err => failed(res, err))
    })

    this.app.get('/api/game/database/tables/:name', describeRoute({
      summary: 'Rows of a database table',
      params: { name: 'The table, as GET /api/game/database lists it' },
      query: { offset: 'First row, default 0', limit: `Rows, default ${DEFAULT_PAGE_SIZE}, at most ${MAX_PAGE_SIZE}` },
      response: '`{ table, columns, rows, total, offset, limit }`, or 404 when there is no such table',
    }), this.requireAdmin, (req, res) => {
      const offset = Number(req.query.offset ?? 0)
      const limit = Number(req.query.limit ?? DEFAULT_PAGE_SIZE)
      database.page(String(req.params.name), offset, limit).then((page) => {
        if (page)
          res.json(page)
        else
          res.status(404).json({ error: `No table ${String(req.params.name)}` })
      }, err => failed(res, err))
    })
  }

  /**
   * GET /api/game/plugins lists the plugins of the project: the ones in mavonengine.json and the ones this server runs.
   */
  private registerPluginsEndpoint() {
    this.app.get('/api/game/plugins', describeRoute({
      summary: 'The plugins of this project',
      description: 'Every plugin in mavonengine.json with its version, target and prefabs, and whether its server entry runs in this server. See GET /api/game/routes for the endpoints a plugin registered.',
      response: '`{ plugins }`, or 404 when the server doesn\'t know its plugins',
      auth: METRICS_AUTH,
    }), (req, res, next) => this.authorizeMetrics(req, res, next), (_req, res) => {
      if (!this.plugins) {
        res.status(404).end()
        return
      }

      res.json({
        plugins: this.plugins(),
      })
    })
  }

  /**
   * GET /api/game/dev/scene                    the active scene, `{ scene: null }` without one
   * GET /api/game/dev/entities?type=&near=x,y,z&radius=&limit=&offset=
   * GET /api/game/dev/entities/:id             one entity with its serialized state, `{ entity: null }` when there is none
   *
   * Never registered in production, so there they 404 like any unknown route.
   */
  private registerDevEndpoints() {
    const inspector = this.inspector!
    const authorize = (req: Request, res: Response, next: NextFunction) => this.authorizeMetrics(req, res, next)

    const auth = `${METRICS_AUTH}. Never served in production`

    this.app.get('/api/game/dev/scene', describeRoute({
      summary: 'The active scene',
      response: '`{ scene }`, null without one',
      auth,
      devOnly: true,
    }), authorize, (_req, res) => {
      res.json({
        scene: inspector.scene(),
      })
    })

    this.app.get('/api/game/dev/entities', describeRoute({
      summary: 'The entities in the world',
      query: {
        type: 'Only entities of this type',
        near: 'Only entities around this point, as `x,y,z`',
        radius: 'How far from `near`',
        limit: 'How many to return',
        offset: 'How many to skip',
      },
      response: 'The matching entities, or 400 with `{ error }` for a query it can\'t read',
      auth,
      devOnly: true,
    }), authorize, (req, res) => {
      const query = parseEntityQuery(req.query as Record<string, unknown>)
      if (typeof query === 'string') {
        res.status(400).json({ error: query })
        return
      }

      res.json(inspector.entities(query))
    })

    this.app.get('/api/game/dev/entities/:id', describeRoute({
      summary: 'One entity with its serialized state',
      params: { id: 'Id of the entity' },
      response: '`{ entity }`, null when there is none',
      auth,
      devOnly: true,
    }), authorize, (req, res) => {
      res.json({
        entity: inspector.entity(req.params.id as string),
      })
    })
  }

  /**
   * GET /api/game/dev/net/packets?after=&kind=&direction=&type=&peer=&limit=   recorded packets and events, oldest first
   * GET /api/game/dev/net/packets/:id                                          one record with its payload
   * GET /api/game/dev/net/sync                                                 who is sent which entities
   *
   * Never registered in production.
   */
  private registerNetEndpoints(source: NetDebugSource) {
    const authorize = (req: Request, res: Response, next: NextFunction) => this.authorizeMetrics(req, res, next)

    const auth = `${METRICS_AUTH}. Never served in production`

    this.app.get('/api/game/dev/net/packets', describeRoute({
      summary: 'Recent packets and network events of the game socket',
      query: {
        after: 'Only records with an id above this one',
        kind: '`packet` or `event`',
        direction: '`in` or `out`',
        type: 'Only these message or event names, separated by commas',
        peer: 'Only records of this client',
        limit: 'How many to return, the newest ones',
      },
      response: 'The matching records without their payloads, or 400 with `{ error }` for a query it can\'t read',
      auth,
      devOnly: true,
    }), authorize, (req, res) => {
      const query = parseNetRecordQuery(req.query as Record<string, unknown>)
      if (typeof query === 'string') {
        res.status(400).json({ error: query })
        return
      }

      res.json(source.net.list(query))
    })

    this.app.get('/api/game/dev/net/packets/:id', describeRoute({
      summary: 'One packet with its payload',
      params: { id: 'Id of the record' },
      response: '`{ record }`, null when the server no longer keeps it',
      auth,
      devOnly: true,
    }), authorize, (req, res) => {
      res.json({ record: source.net.get(Number(req.params.id)) ?? null })
    })

    this.app.get('/api/game/dev/net/sync', describeRoute({
      summary: 'Who is sent what by the state sync',
      response: 'A `SyncSnapshot`: every synced entity and each player\'s last state update',
      auth,
      devOnly: true,
    }), authorize, (_req, res) => {
      res.json(source.syncSnapshot())
    })
  }

  private authorizeMetrics(req: Request, res: Response, next: NextFunction) {
    if (!this.metricsEnabled) {
      res.status(404).end()
      return
    }

    // Whoever may administer the server may also read its metrics
    const tokens = [this.metricsOptions.token, this.adminSecret].filter((token): token is string => !!token)

    if (tokens.length) {
      const header = req.headers.authorization
      const provided = header?.startsWith('Bearer ')
        ? header.slice(7)
        : req.query.token

      if (typeof provided !== 'string' || !tokens.some(token => safeEqual(provided, token))) {
        res.status(401).json({ error: 'Invalid metrics token' })
        return
      }
    }
    else if (!isLocalRequest(req)) {
      res.status(403).json({ error: 'Metrics are only available from localhost unless a token is configured' })
      return
    }

    next()
  }

  private authorizeAdmin(req: Request, res: Response, next: NextFunction) {
    if (this.adminSecret) {
      // Only as a header: a token in the URL ends up in logs and browser histories
      const header = req.headers.authorization
      if (!header?.startsWith('Bearer ') || !this.adminToken.matches(header.slice(7))) {
        res.status(401).json({ error: 'Invalid admin token' })
        return
      }
    }
    else if (!isLocalRequest(req)) {
      res.status(403).json({ error: `Only available from localhost, and not in production, unless the server has an admin token (adminToken in its options, or ${ADMIN_TOKEN_ENV})` })
      return
    }

    next()
  }
}

function safeEqual(a: string, b: string) {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)

  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB)
}
