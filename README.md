# `@moodleai/mcp` — Open-Source Moodle MCP Server

Connect **Moodle 4.1 LTS through 5.2+** to Claude Desktop, Cursor, VS Code, Windsurf, or any Model Context Protocol (MCP) client using Moodle's native REST web services — **no custom Moodle plugins required**.

- **Setup Generator (Free & Ungated):** [https://moodleai.cv/setup/](https://moodleai.cv/setup/)
- **Documentation & IT Admin Checklist:** [https://moodleai.cv/docs/](https://moodleai.cv/docs/)
- **Enterprise Private AI Agents & Managed Moodle Operations:** [https://moodleai.cv/services/](https://moodleai.cv/services/)

---

## Features

- **25 ready-to-use MCP workflows** and **687 supported Moodle REST API capabilities**.
- **Role-scoped profiles:** `student`, `teacher`, `admin`, `all` — least privilege by default.
- **Human-in-the-loop safety:** Write actions pause for review and confirmation before modifying Moodle records.
- **No shared admin passwords:** Each user authenticates with their own Moodle account (`moodle-mcp login` or environment variables).
- **Transports:** `stdio` (default), `http`, and loopback `sse`.

## Moodle Prerequisites (No Plugins)

In Moodle **Site Administration -> Server -> Web services**, verify:
1. Web services are enabled.
2. REST protocol is enabled.
3. Moodle mobile web service (or your institution's approved external service) is enabled.

## Quick Start

```bash
npm install
npm run build
node ./dist/cli/index.js login --url https://moodle.example.edu
```

Generate ready-to-paste configs for Claude Desktop, Cursor, VS Code, Windsurf, or generic stdio/SSE clients at **[https://moodleai.cv/setup/](https://moodleai.cv/setup/)**.

## Security Model

- Keep `MOODLE_TOKEN` out of version control and never commit `.env` or `~/.moodle/auth.json`.
- Always use least-privilege profiles (`--profile=student` or `--profile=teacher`) for everyday workflows.
- Report security issues via [https://moodleai.cv/.well-known/security.txt](https://moodleai.cv/.well-known/security.txt) (`hello@moodleai.cv`).

## License

MIT — see [LICENSE](./LICENSE).
