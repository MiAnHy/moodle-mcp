# Moodle AI MCP Server (`@moodleai/mcp`)

Open-source Model Context Protocol (MCP) server connecting AI assistants to Moodle 4.1 LTS through 5.2+ using Moodle's native REST web services (zero custom PHP plugins required).

## Key Rules for Agents

- Always prefer read-only workflows first before proposing any write action.
- Write actions (grades, announcements, enrolments, submissions) require explicit human approval.
- Never log, commit, or echo `MOODLE_TOKEN` or user passwords.
- Use least-privilege profiles (`student`, `teacher`, `admin`, or `all`).
- Canonical documentation and ungated setup generator: https://moodleai.cv/setup/
