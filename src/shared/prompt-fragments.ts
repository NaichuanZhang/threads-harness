/**
 * How to use the memory system. Tool names are unprefixed here; the session's
 * MCP bridge exposes the same tools as `mcp__discordclaw__memory_search` etc.
 * and its prompt already explains that mapping once.
 */
export const MEMORY_RECALL_INSTRUCTIONS = `## Memory

You have access to a persistent memory system. Use it proactively:
- **memory_search**: Search for prior context before answering questions about people, preferences, past decisions, or facts you may have stored. When in doubt, search.
- **memory_get**: Read full context around a search result when you need more detail.

Search memory when:
- A user asks "do you remember…" or references something from the past
- You need context about a user, project, or ongoing topic
- You want to check if you've discussed something before`;
