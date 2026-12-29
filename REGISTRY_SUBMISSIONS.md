# MCP Registry & Directory Submission Pack — `@moodleai/mcp`

Ready-to-paste copy for submitting **Moodle AI MCP Server** to registries and directories.

- **Package:** `@moodleai/mcp` (npm, MIT License)
- **GitHub Repo:** https://github.com/MiAnHy/moodle-mcp
- **Website:** https://moodleai.cv/
- **Ungated Setup Generator:** https://moodleai.cv/setup/
- **Docs:** https://moodleai.cv/docs/
- **MCP Server Card:** https://moodleai.cv/.well-known/mcp/server-card.json
- **Category:** Education / LMS / Productivity / Developer Tools

---

## Short Description (1-line)
Open-source Model Context Protocol (MCP) server for Moodle 4.1 LTS–5.2+ using native REST web services — 25 workflows, 687 Moodle capabilities, zero custom plugins required.

## Full Description (for `mcpservers.org`, `mcp.so`, Smithery, Glama)
**Moodle AI MCP Server (`@moodleai/mcp`)** connects Claude Desktop, Cursor, VS Code, Windsurf, and ChatGPT directly to any Moodle 4.1 LTS–5.2+ instance using Moodle's built-in REST web services.

- **Zero custom PHP plugins:** Keeps your Moodle core upgrade path clean.
- **25 ready-to-use workflows & 687 Moodle API capabilities:** Courses, assignments, deadlines, grades, forums, cohorts, enrolments, quizzes, and reporting.
- **Least-privilege profiles:** Choose `student`, `teacher`, `admin`, or `all`.
- **Safe write actions:** Read-first execution with explicit human approval before changing live records.
- **Free & open source (MIT):** Ungated setup configs at https://moodleai.cv/setup/.

## Official MCP Registry Publish Command (`registry.modelcontextprotocol.io`)
```bash
# Install mcp-publisher once, then publish using server.json in this repo:
mcp-publisher login dns --domain moodleai.cv
mcp-publisher publish
```

## Official `skills.sh` Publish Command
```bash
npx skills add MiAnHy/moodle-mcp
```
Included skills under `.moodle/skills/`:
- `moodle-student-tutor`
- `moodle-grading-assistant`
- `moodle-course-designer`
- `moodle-admin-ops`
