# GitHub MCP server (`github/github-mcp.mjs`)

A small, **read-only**, token-efficient GitHub MCP server (stdlib Node, no dependencies) for Claude
Desktop. It is a local alternative to the heavy GitHub integrations: 10 focused tools with compact
output, line-range file reads and hard caps so large repositories do not flood the model context.

## Tools

| Tool | What it returns |
|---|---|
| `github_search_repositories` | Repository search (name, description, stars, language, updated); `limit` 1-30 |
| `github_get_repository` | Repo metadata: default branch, description, stars, language, license, topics |
| `github_get_tree` | Recursive tree as compact `type size<TAB>path` lines; filter with `path`, cap with `limit` (default 200, max 1000) |
| `github_read_file` | File with line numbers; default first 400 lines / 24k chars, pass `start_line`/`end_line` (or `ref`) for more; binary files are not shown |
| `github_search_code` | Authenticated code search (optional `owner`+`repo` restriction); path, short sha, one small text fragment per hit |
| `github_list_commits` | Recent commits (short sha, date, author, first message line); optional `path`/`ref` |
| `github_list_issues` | Issue summaries (excludes PRs); optional `state`, `labels`, `limit` |
| `github_get_issue` | One issue (body capped at 4000 chars; optional `include_comments`) |
| `github_list_pull_requests` | PR summaries (state, draft, head/base, updated) |
| `github_get_pull_request` | One PR (body capped, stats, changed files up to `max_files`; patches are not included) |

## Token

Resolved in this order (nothing is printed or logged, including on errors):

1. `GITHUB_TOKEN` or `GH_TOKEN` in the server environment;
2. a one-line token in `github/token.txt` (gitignored; `chmod 600 github/token.txt`) or the file
   named by `GITHUB_TOKEN_FILE`;
3. `gh auth token` from the GitHub CLI keyring (`gh auth login`), looked up at
   `/opt/homebrew/bin/gh` / `/usr/local/bin/gh` / `gh` on `PATH`.

A PAT with `repo` scope (plus `read:org` for org repos) is enough. Classic or fine-grained tokens
both work; code search requires an authenticated token.

## Add it to Claude Desktop

User-level MCP servers live in the profile's `claude_desktop_config.json` (no app re-signing needed):

- native install: `~/Library/Application Support/ClaudeLocal-3p/claude_desktop_config.json`
- dev build: `claude-desktop-local/build/ud-3p/claude_desktop_config.json`

Add a top-level `mcpServers` entry (keep existing keys such as `deploymentMode`):

```json
{
  "mcpServers": {
    "github": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/ABSOLUTE/PATH/TO/OpenClaudeDesctop/github/github-mcp.mjs"],
      "env": { "NODE_USE_ENV_PROXY": "1" }
    }
  }
}
```

Quit and reopen Claude. The app log (`~/Library/Application Support/ClaudeLocal/logs-3p/main.log`)
shows `[LocalMcpServerManager] Connected to github (10 tools)`; the server is then available in
Code sessions and chats as `github` tools. With `"env": {"NODE_USE_ENV_PROXY": "1"}` the server's
Node fetch honors the app's `HTTPS_PROXY`, so requests to `api.github.com` /
`raw.githubusercontent.com` go through the network guard (both hosts are allowed) and appear in
`guard/guard.log`; without it they go directly to GitHub over TLS. Only stdio `command` entries are
supported in 3p mode (URL-only entries are skipped by the app).

## Test without Claude

```bash
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}' \
  | node github/github-mcp.mjs
# {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05",..."serverInfo":{"name":"github",...}}}
```

Debug log: `github/github-mcp.log` (gitignored). Env knobs: `GITHUB_MCP_TIMEOUT_MS`,
`GITHUB_MCP_MAX_LINES`, `GITHUB_MCP_MAX_CHARS`, `GITHUB_API_BASE` (for GitHub Enterprise).
