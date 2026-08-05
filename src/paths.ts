import * as path from 'node:path'

// THE single owner of WHERE webway's per-project artifacts live, mirroring root.ts (which project) and
// runner.ts (how to run). Reader/writer asymmetry: the WRITER (buildOutDir) honors WEBWAY_OUT so a test build
// can target a temp dir without clobbering the real graph; READERS never honor it — they must target the
// project's real state, or the freshness gate would gate the wrong tree.
// Deliberately NOT in continuity's EXTRACTOR_FILES: layout shapes where files are WRITTEN, never graph content
// (same rationale that excludes inline-viewer, src/continuity.ts:12-14).
export const WEBWAY_DIRNAME = '.webway'
export const GRAPH_JSON = 'webway.json'
export const GRAPH_HTML = 'webway.html'
// Semantic application-flow facts evolve independently from the structural graph contract. Keeping the
// overlay beside webway.json lets producers opt in without making every graph producer understand frameworks.
export const FLOW_JSON = 'flow.json'
// Build-side incremental cache: build is its WRITER and sole READER, so both ends honor WEBWAY_OUT — the
// reader/writer asymmetry above protects query-time readers, which never touch the cache.
export const CACHE_JSON = 'webway.cache.json'
export const webwayDir = (root: string): string => path.join(root, WEBWAY_DIRNAME)
export const graphJsonPath = (root: string): string => path.join(webwayDir(root), GRAPH_JSON)
export const graphHtmlPath = (root: string): string => path.join(webwayDir(root), GRAPH_HTML)
export const flowJsonPath = (root: string): string => path.join(webwayDir(root), FLOW_JSON)
export const buildOutDir = (root: string): string => process.env.WEBWAY_OUT ? path.resolve(process.env.WEBWAY_OUT) : webwayDir(root)
// Review evidence bundle default location (`webway review` --out overrides). Inside .webway/ so it is
// gitignored with everything else generated.
export const EVIDENCE_DIRNAME = 'evidence'
export const evidenceDir = (root: string): string => path.join(webwayDir(root), EVIDENCE_DIRNAME)
// Daemon artifacts are a runtime rendezvous (socket, pidfile, log), never build output — they NEVER honor
// WEBWAY_OUT: both writer and readers must target the project's REAL .webway/ or the socket rendezvous misses.
export const DAEMON_SOCK = 'daemon.sock'
export const DAEMON_PID = 'daemon.pid'
export const DAEMON_LOG = 'daemon.log'
export const daemonSockPath = (root: string): string => path.join(webwayDir(root), DAEMON_SOCK)
export const daemonPidPath = (root: string): string => path.join(webwayDir(root), DAEMON_PID)
export const daemonLogPath = (root: string): string => path.join(webwayDir(root), DAEMON_LOG)
