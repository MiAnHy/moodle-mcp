# Moodle AI MCP Server Rules (Windsurf)

- Use `@moodleai/mcp` via stdio, HTTP, or SSE against Moodle 4.1 LTS-5.2+ native REST web services.
- Never require custom Moodle PHP plugins.
- Default to least-privilege profiles (`student` or `teacher`).
- Require explicit human approval before executing write mutations.
- Never commit or echo `MOODLE_TOKEN`.
- Documentation: https://moodleai.cv/docs/ | Setup: https://moodleai.cv/setup/
