#!/usr/bin/env node
// github-mcp.mjs - compact, read-only GitHub MCP server for Claude Desktop (stdlib only).
// Token: GITHUB_TOKEN / GH_TOKEN env, or the first line of $GITHUB_TOKEN_FILE (default ./token.txt),
// or `gh auth token` (Git Hub CLI keyring). The token is never printed or logged.
// Designed for low context usage: list/search tools return compact summaries and small caps; file reads
// return numbered line ranges and cap both lines and characters.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const LOG = process.env.GITHUB_MCP_LOG || path.join(DIR, 'github-mcp.log');
const VERSION = '1.0.0';
const SERVER_NAME = 'github';
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL = '2024-11-05';
const API = process.env.GITHUB_API_BASE || 'https://api.github.com';
const TIMEOUT_MS = Number(process.env.GITHUB_MCP_TIMEOUT_MS || 25000);
const MAX_FILE_LINES = Math.min(1500, Math.max(50, Number(process.env.GITHUB_MCP_MAX_LINES || 400)));
const MAX_FILE_CHARS = Math.min(60000, Math.max(4000, Number(process.env.GITHUB_MCP_MAX_CHARS || 24000)));

const log = (...args) => {
  const line = new Date().toISOString() + ' ' + args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  try { fs.appendFileSync(LOG, line + '\n'); } catch {}
  try { process.stderr.write(line + '\n'); } catch {}
};
const clip = (s, n) => { const t = String(s == null ? '' : s); return t.length > n ? t.slice(0, n) + '\u2026' : t; };
const oneLine = (s, n) => clip(String(s == null ? '' : s).replace(/\s+/g, ' ').trim(), n);
let cachedToken = null;
function token() {
  if (cachedToken) return cachedToken;
  let t = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim();
  if (!t) {
    const tf = process.env.GITHUB_TOKEN_FILE || path.join(DIR, 'token.txt');
    try { if (fs.existsSync(tf)) t = fs.readFileSync(tf, 'utf8').split(/\r?\n/)[0].trim(); } catch {}
  }
  if (!t) {
    const cands = [process.env.GH_BIN, '/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh'].filter(Boolean);
    const gh = cands.find((p) => p === 'gh' || fs.existsSync(p));
    if (gh) {
      try {
        const r = spawnSync(gh, ['auth', 'token'], { encoding: 'utf8', timeout: 6000 });
        if (r.status === 0 && r.stdout) t = r.stdout.trim();
      } catch {}
    }
  }
  if (!t) throw new Error('GitHub token not found: set GITHUB_TOKEN (or GH_TOKEN), put it in github/token.txt, or run `gh auth login`.');
  cachedToken = t;
  return t;
}
const redact = (s) => { try { const t = cachedToken || token(); return t ? String(s).split(t).join('[redacted]') : String(s); } catch { return String(s); } };

class GhError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function rateInfo(h) {
  const rem = h.get('x-ratelimit-remaining'); const reset = h.get('x-ratelimit-reset');
  if (rem === null) return '';
  let s = ' (rate-limit remaining: ' + rem;
  if (reset) { const d = new Date(Number(reset) * 1000); if (!Number.isNaN(d.getTime())) s += ', resets ' + d.toISOString(); }
  return s + ')';
}
async function ghFetch(pathname, { accept, raw } = {}) {
  const url = pathname.startsWith('http') ? pathname : API + pathname;
  let r;
  try {
    r = await fetch(url, {
      headers: {
        Authorization: 'Bearer ' + token(),
        Accept: accept || (raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json'),
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'oap-github-mcp/' + VERSION,
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    const msg = e && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'GitHub request timed out after ' + TIMEOUT_MS + 'ms' : 'GitHub request failed: ' + String(e && e.message || e);
    throw new GhError(0, msg);
  }
  if (!r.ok) {
    let detail = '';
    try { const j = await r.json(); if (j && j.message) detail = j.message; } catch {}
    const hint = r.status === 401 ? ' [bad or expired token]' : r.status === 404 ? ' [not found or no access]' : '';
    throw new GhError(r.status, 'GitHub HTTP ' + r.status + hint + (detail ? ': ' + oneLine(detail, 240) : '') + rateInfo(r.headers));
  }
  return r;
}
const ghJson = async (p, opts) => (await ghFetch(p, opts)).json();
function ghTextResult(obj) { return { content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj) }] }; }
const toolError = (text) => ({ isError: true, content: [{ type: 'text', text }] });
function fail(tool, e) {
  const msg = redact(String(e && e.message || e));
  log('ERR', tool, msg);
  return toolError(tool + ': ' + msg);
}
const isStr = (v) => typeof v === 'string' && v.trim().length > 0;
const clampInt = (v, d, min, max) => { const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : d; };
function repoArgs(a) {
  const owner = isStr(a.owner) ? a.owner.trim() : '';
  const repo = isStr(a.repo) ? a.repo.trim() : '';
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) throw new Error('"owner" and "repo" must be a GitHub owner and repository name');
  return { owner, repo };
}
function encPath(p) {
  if (!isStr(p) || p.includes('\0')) throw new Error('"path" must be a non-empty repository path');
  return p.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
}
const date10 = (s) => (typeof s === 'string' ? s.slice(0, 10) : '');

// ---------- tools ----------
async function searchRepositories(a) {
  if (!isStr(a.query)) return toolError('github_search_repositories: "query" must be a non-empty string');
  const limit = clampInt(a.limit, 10, 1, 30);
  const j = await ghJson('/search/repositories?q=' + encodeURIComponent(a.query) + '&per_page=' + limit);
  return ghTextResult({ total_count: j.total_count, items: (j.items || []).map((r) => ({ full_name: r.full_name, description: oneLine(r.description, 160), stars: r.stargazers_count, language: r.language, private: !!r.private, updated: date10(r.updated_at), default_branch: r.default_branch })) });
}
function repoSummary(r) {
  return { full_name: r.full_name, description: oneLine(r.description, 300), default_branch: r.default_branch, private: !!r.private, archived: !!r.archived, language: r.language, stars: r.stargazers_count, forks: r.forks_count, open_issues: r.open_issues_count, size_kb: r.size, pushed_at: r.pushed_at, url: r.html_url, license: r.license && r.license.spdx_id, topics: r.topics || [] };
}
async function getRepository(a) {
  const { owner, repo } = repoArgs(a);
  const r = await ghJson('/repos/' + owner + '/' + repo);
  return ghTextResult(repoSummary(r));
}
async function getTree(a) {
  const { owner, repo } = repoArgs(a);
  const limit = clampInt(a.limit, 200, 1, 1000);
  const refOpt = isStr(a.ref) ? '?ref=' + encodeURIComponent(a.ref) : '';
  const repoInfo = await ghJson('/repos/' + owner + '/' + repo + refOpt);
  const ref = isStr(a.ref) ? a.ref : repoInfo.default_branch;
  const tree = await ghJson('/repos/' + owner + '/' + repo + '/git/trees/' + encodeURIComponent(ref) + '?recursive=1');
  const prefix = isStr(a.path) ? a.path.replace(/^\/+/, '').replace(/\/+$/, '') : '';
  const entries = tree.tree || [];
  const filtered = prefix ? entries.filter((e) => e.path === prefix || e.path.startsWith(prefix + '/')) : entries;
  const shown = filtered.slice(0, limit);
  const lines = shown.map((e) => e.type + (e.type === 'blob' && typeof e.size === 'number' ? ' ' + e.size : '') + '\t' + e.path);
  const head = 'ref=' + ref + ' path=' + (prefix || '/') + ' entries=' + filtered.length + ' shown=' + shown.length + (tree.truncated ? ' (GitHub tree truncated)' : '') + (filtered.length > shown.length ? ' [more: pass path prefix or raise limit]' : '');
  return ghTextResult(head + '\n' + lines.join('\n'));
}
async function readFile(a) {
  const { owner, repo } = repoArgs(a);
  const p = encPath(a.path);
  const ref = isStr(a.ref) ? a.ref : '';
  let content = null, sha = '', size = null, usedRef = ref || 'HEAD';
  try {
    const j = await ghJson('/repos/' + owner + '/' + repo + '/contents/' + p + (ref ? '?ref=' + encodeURIComponent(ref) : ''));
    if (Array.isArray(j)) return toolError('github_read_file: "' + a.path + '" is a directory; use github_get_tree');
    if (!j || typeof j !== 'object' || j.type !== 'file') return toolError('github_read_file: not a file: ' + a.path);
    sha = j.sha || ''; size = j.size; usedRef = ref || (j.ref || 'default');
    if (typeof j.content === 'string' && j.encoding === 'base64') content = Buffer.from(j.content.replace(/\s+/g, ''), 'base64');
  } catch (e) {
    if (!(e instanceof GhError) || e.status !== 404) throw e;
  }
  if (!content) {
    const rawUrl = 'https://raw.githubusercontent.com/' + owner + '/' + repo + '/' + encodeURIComponent(ref || 'HEAD') + '/' + p;
    const r = await ghFetch(rawUrl, { raw: true });
    content = Buffer.from(await r.arrayBuffer());
  }
  if (content.length > 4 * 1024 * 1024) return toolError('github_read_file: file too large (' + content.length + ' bytes) for inline read; use github_get_tree/search_code');
  if (content.includes(0)) return ghTextResult('binary file not shown: ' + a.path + ' (' + content.length + ' bytes, sha ' + String(sha).slice(0, 12) + ')');
  const text = content.toString('utf8');
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const total = lines.length;
  const start = clampInt(a.start_line, 1, 1, Math.max(1, total));
  let end = clampInt(a.end_line, Math.min(total, start + MAX_FILE_LINES - 1), start, total);
  if (end - start + 1 > MAX_FILE_LINES) end = start + MAX_FILE_LINES - 1;
  let out = []; let used = 0; let cut = false;
  for (let i = start; i <= end; i++) {
    const line = String(i).padStart(5) + ' | ' + lines[i - 1];
    if (used + line.length + 1 > MAX_FILE_CHARS) { cut = true; break; }
    out.push(line); used += line.length + 1;
  }
  const lastShown = start + out.length - 1;
  const head = a.path + ' @ ' + usedRef + (sha ? ' (sha ' + sha.slice(0, 12) + ')' : '') + ' - lines ' + start + '-' + lastShown + ' of ' + total + (size != null ? ', ' + size + ' bytes' : '');
  const tail = [];
  if (lastShown < total) tail.push('[truncated: pass start_line=' + (lastShown + 1) + (cut ? ' or a smaller end_line' : '') + ' for the rest]');
  return ghTextResult(head + '\n' + out.join('\n') + (tail.length ? '\n' + tail.join('\n') : ''));
}
async function searchCode(a) {
  if (!isStr(a.query)) return toolError('github_search_code: "query" must be a non-empty string');
  const limit = clampInt(a.limit, 10, 1, 30);
  let q = a.query.trim();
  if (isStr(a.owner) && isStr(a.repo)) q += ' repo:' + a.owner.trim() + '/' + a.repo.trim();
  const j = await ghJson('/search/code?q=' + encodeURIComponent(q) + '&per_page=' + limit, { accept: 'application/vnd.github.text-match+json' });
  const items = (j.items || []).map((it) => {
    const frag = (it.text_matches || []).slice(0, 1).map((m) => clip(String(m.fragment || '').replace(/\s+\n/g, '\n'), 300));
    return { repo: it.repository && it.repository.full_name, path: it.path, sha: String(it.sha || '').slice(0, 10), fragments: frag };
  });
  return ghTextResult({ total_count: j.total_count, incomplete_results: !!j.incomplete_results, items });
}
async function listCommits(a) {
  const { owner, repo } = repoArgs(a);
  const limit = clampInt(a.limit, 10, 1, 30);
  const qs = ['per_page=' + limit];
  if (isStr(a.ref)) qs.push('sha=' + encodeURIComponent(a.ref));
  if (isStr(a.path)) qs.push('path=' + encodeURIComponent(a.path));
  const arr = await ghJson('/repos/' + owner + '/' + repo + '/commits?' + qs.join('&'));
  return ghTextResult((arr || []).map((c) => ({ sha: String(c.sha || '').slice(0, 8), date: date10(c.commit && (c.commit.committer || c.commit.author || {}).date), author: (c.commit && c.commit.author && c.commit.author.name) || (c.author && c.author.login) || '', message: oneLine(c.commit && c.commit.message, 110) })));
}
function issueSummary(i) {
  return { number: i.number, title: oneLine(i.title, 160), state: i.state, user: i.user && i.user.login, labels: (i.labels || []).map((l) => (typeof l === 'string' ? l : l.name)), comments: i.comments, updated: date10(i.updated_at) };
}
async function listIssues(a) {
  const { owner, repo } = repoArgs(a);
  const limit = clampInt(a.limit, 10, 1, 30);
  const state = ['open', 'closed', 'all'].includes(a.state) ? a.state : 'open';
  const qs = ['state=' + state, 'sort=updated', 'direction=desc', 'per_page=' + Math.min(100, limit + 10)];
  if (isStr(a.labels)) qs.push('labels=' + encodeURIComponent(a.labels));
  const arr = await ghJson('/repos/' + owner + '/' + repo + '/issues?' + qs.join('&'));
  const items = (arr || []).filter((i) => !i.pull_request).slice(0, limit).map(issueSummary);
  return ghTextResult(items);
}
async function getIssue(a) {
  const { owner, repo } = repoArgs(a);
  const num = clampInt(a.number, 0, 1, Number.MAX_SAFE_INTEGER);
  if (!num) return toolError('github_get_issue: "number" must be a positive issue number');
  const i = await ghJson('/repos/' + owner + '/' + repo + '/issues/' + num);
  const out = { ...issueSummary(i), url: i.html_url, created: date10(i.created_at), body: clip(String(i.body || ''), 4000) };
  if (a.include_comments === true) {
    const cs = await ghJson('/repos/' + owner + '/' + repo + '/issues/' + num + '/comments?per_page=20');
    out.comment_list = (cs || []).map((c) => ({ user: c.user && c.user.login, date: date10(c.created_at), body: clip(String(c.body || ''), 1200) }));
  }
  return ghTextResult(out);
}
function prSummary(p) {
  return { number: p.number, title: oneLine(p.title, 160), state: p.state, draft: !!p.draft, user: p.user && p.user.login, head: p.head && p.head.ref, base: p.base && p.base.ref, updated: date10(p.updated_at) };
}
async function listPullRequests(a) {
  const { owner, repo } = repoArgs(a);
  const limit = clampInt(a.limit, 10, 1, 30);
  const state = ['open', 'closed', 'all'].includes(a.state) ? a.state : 'open';
  const arr = await ghJson('/repos/' + owner + '/' + repo + '/pulls?state=' + state + '&sort=updated&direction=desc&per_page=' + limit);
  return ghTextResult((arr || []).map(prSummary));
}
async function getPullRequest(a) {
  const { owner, repo } = repoArgs(a);
  const num = clampInt(a.number, 0, 1, Number.MAX_SAFE_INTEGER);
  if (!num) return toolError('github_get_pull_request: "number" must be a positive PR number');
  const p = await ghJson('/repos/' + owner + '/' + repo + '/pulls/' + num);
  const out = { ...prSummary(p), url: p.html_url, merged: !!p.merged, merged_at: p.merged_at || null, created: date10(p.created_at), changed_files: p.changed_files, additions: p.additions, deletions: p.deletions, body: clip(String(p.body || ''), 4000) };
  if (a.include_files !== false) {
    const lim = clampInt(a.max_files, 30, 1, 100);
    const fs = await ghJson('/repos/' + owner + '/' + repo + '/pulls/' + num + '/files?per_page=' + lim);
    out.files = (fs || []).map((f) => ({ filename: f.filename, status: f.status, additions: f.additions, deletions: f.deletions, changes: f.changes }));
    if ((p.changed_files || 0) > out.files.length) out.files_note = 'showing ' + out.files.length + ' of ' + p.changed_files + ' changed files';
  }
  return ghTextResult(out);
}

// ---------- MCP ----------
const TOOLS = [
  { name: 'github_search_repositories', description: 'Search GitHub repositories (compact results: full_name, description, stars, language, updated).', inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'GitHub repository search query (supports qualifiers like language:rust, org:foo).' }, limit: { type: 'integer', minimum: 1, maximum: 30, description: 'Max results (default 10).' } }, required: ['query'], additionalProperties: false } },
  { name: 'github_get_repository', description: 'Get compact metadata for one repository (default branch, description, stars, language, topics, license).', inputSchema: { type: 'object', properties: { owner: { type: 'string' }, repo: { type: 'string' } }, required: ['owner', 'repo'], additionalProperties: false } },
  { name: 'github_get_tree', description: 'List files/directories of a repository at a ref (default branch if omitted); returns compact "type size path" lines. Use path prefix and limit to avoid huge trees.', inputSchema: { type: 'object', properties: { owner: { type: 'string' }, repo: { type: 'string' }, ref: { type: 'string', description: 'Branch, tag or commit sha (default: repo default branch).' }, path: { type: 'string', description: 'Only entries under this directory/path prefix.' }, limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'Max entries (default 200).' } }, required: ['owner', 'repo'], additionalProperties: false } },
  { name: 'github_read_file', description: 'Read a text file from GitHub with line numbers. Returns a line range (default first 400 lines, max chars capped); pass start_line/end_line to read more.', inputSchema: { type: 'object', properties: { owner: { type: 'string' }, repo: { type: 'string' }, path: { type: 'string', description: 'Repository file path.' }, ref: { type: 'string', description: 'Branch, tag or commit sha (default branch if omitted).' }, start_line: { type: 'integer', minimum: 1 }, end_line: { type: 'integer', minimum: 1 } }, required: ['owner', 'repo', 'path'], additionalProperties: false } },
  { name: 'github_search_code', description: 'Search code on GitHub (authenticated code search). Optionally restrict to one repo. Returns path, short sha and a small text fragment per hit.', inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Code search query (GitHub qualifiers allowed: in:file, language:, path:...).' }, owner: { type: 'string' }, repo: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 30, description: 'Max results (default 10).' } }, required: ['query'], additionalProperties: false } },
  { name: 'github_list_commits', description: 'List recent commits (short sha, date, author, first line of message); optionally for a path/ref.', inputSchema: { type: 'object', properties: { owner: { type: 'string' }, repo: { type: 'string' }, ref: { type: 'string' }, path: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 30, description: 'Max commits (default 10).' } }, required: ['owner', 'repo'], additionalProperties: false } },
  { name: 'github_list_issues', description: 'List issues of a repository (excludes pull requests; compact summaries).', inputSchema: { type: 'object', properties: { owner: { type: 'string' }, repo: { type: 'string' }, state: { type: 'string', enum: ['open', 'closed', 'all'] }, labels: { type: 'string', description: 'Comma-separated label names.' }, limit: { type: 'integer', minimum: 1, maximum: 30, description: 'Max issues (default 10).' } }, required: ['owner', 'repo'], additionalProperties: false } },
  { name: 'github_get_issue', description: 'Read one issue (body capped; optional comments).', inputSchema: { type: 'object', properties: { owner: { type: 'string' }, repo: { type: 'string' }, number: { type: 'integer', minimum: 1 }, include_comments: { type: 'boolean', description: 'Include up to 20 comments (bodies truncated).' } }, required: ['owner', 'repo', 'number'], additionalProperties: false } },
  { name: 'github_list_pull_requests', description: 'List pull requests of a repository (compact summaries).', inputSchema: { type: 'object', properties: { owner: { type: 'string' }, repo: { type: 'string' }, state: { type: 'string', enum: ['open', 'closed', 'all'] }, limit: { type: 'integer', minimum: 1, maximum: 30, description: 'Max PRs (default 10).' } }, required: ['owner', 'repo'], additionalProperties: false } },
  { name: 'github_get_pull_request', description: 'Read one pull request (body capped, stats, changed files; patches are not included).', inputSchema: { type: 'object', properties: { owner: { type: 'string' }, repo: { type: 'string' }, number: { type: 'integer', minimum: 1 }, include_files: { type: 'boolean' }, max_files: { type: 'integer', minimum: 1, maximum: 100 } }, required: ['owner', 'repo', 'number'], additionalProperties: false } },
];
const HANDLERS = {
  github_search_repositories: searchRepositories, github_get_repository: getRepository, github_get_tree: getTree, github_read_file: readFile,
  github_search_code: searchCode, github_list_commits: listCommits, github_list_issues: listIssues, github_get_issue: getIssue,
  github_list_pull_requests: listPullRequests, github_get_pull_request: getPullRequest,
};
const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message, data) => { const error = { code, message }; if (data !== undefined) error.data = data; return { jsonrpc: '2.0', id: id === undefined ? null : id, error }; };

async function handleRequest(msg) {
  const method = typeof msg.method === 'string' ? msg.method : '';
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
  switch (method) {
    case 'initialize': {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL;
      let tok = 'missing'; try { token(); tok = 'ok'; } catch {}
      log('initialize', 'client=' + JSON.stringify(clip(String((params.clientInfo && params.clientInfo.name) || ''), 60)), 'protocol=' + protocolVersion, 'token=' + tok);
      return rpcResult(msg.id, { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: { name: SERVER_NAME, version: VERSION }, instructions: 'Read-only GitHub tools with compact output: search repositories/code, inspect repo trees, read files by line range, list commits/issues/PRs. Prefer search + tree + read_file ranges over dumping whole files.' });
    }
    case 'ping': return rpcResult(msg.id, {});
    case 'tools/list': return rpcResult(msg.id, { tools: TOOLS });
    case 'tools/call': {
      const name = typeof params.name === 'string' ? params.name : '';
      const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      const h = HANDLERS[name];
      if (!h) return rpcError(msg.id, -32602, 'Unknown tool: ' + (name || '(missing)'));
      log('tools/call', name, isStr(args.owner) ? args.owner + '/' + (args.repo || '') : '', isStr(args.path) ? clip(args.path, 80) : isStr(args.query) ? clip(args.query, 80) : '');
      try { return rpcResult(msg.id, await h(args)); } catch (e) { return rpcResult(msg.id, fail(name, e)); }
    }
    case 'resources/list': return rpcResult(msg.id, { resources: [] });
    case 'prompts/list': return rpcResult(msg.id, { prompts: [] });
    default: return rpcError(msg.id, -32601, 'Method not found: ' + (method || '(missing)'));
  }
}
async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return rpcError(null, -32600, 'Invalid Request');
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  if (typeof msg.method !== 'string') return hasId ? rpcError(msg.id, -32600, 'Invalid Request') : null;
  if (!hasId) return null;
  try { return await handleRequest(msg); } catch (e) { log('handler ERR', msg.method, redact(String(e && e.message || e))); return rpcError(msg.id, -32603, 'Internal error: ' + redact(String(e && e.message || e))); }
}
async function handleLine(line) {
  const trimmed = line.trim(); if (!trimmed) return null;
  let msg; try { msg = JSON.parse(trimmed); } catch { return rpcError(null, -32700, 'Parse error'); }
  if (Array.isArray(msg)) { const out = []; for (const it of msg) { const r = await handleMessage(it); if (r) out.push(r); } return out.length ? out : null; }
  return handleMessage(msg);
}
const send = (obj) => { if (!obj) return; try { process.stdout.write(JSON.stringify(obj) + '\n'); } catch (e) { log('stdout ERR', redact(String(e && e.message || e))); } };
process.on('uncaughtException', (e) => log('UNCAUGHT', redact(String(e && e.stack || e))));
process.on('unhandledRejection', (e) => log('UNHANDLED_REJECTION', redact(String(e && e.stack || e))));
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
let queue = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => { queue = queue.then(async () => { const resp = await handleLine(line); if (resp) send(resp); }).catch((e) => log('queue ERR', redact(String(e && e.message || e)))); });
rl.on('close', () => { queue.finally(() => process.exit(0)); });
log('github-mcp started pid=' + process.pid, 'node=' + process.version);
