import type { AppAgent, AppAgentMarks } from '../common/managed/agent-tasks.ts'
import { GITHUB_AGENTS, type GithubAgent } from '../common/managed/github-agents.ts'

// Agents known by their GitHub Apps or accounts, beside Claude and Codex: those
// of GITHUB_AGENTS with branches of their own, in its order.
export const APP_AGENTS: readonly (AppAgent & AppAgentMarks)[] = Object.entries<GithubAgent>(GITHUB_AGENTS)
  .flatMap(([id, { name, avatar, prefix, fingerprint }]) => prefix ? [{ id, name, prefix, ...avatar ? { avatar } : {}, ...fingerprint ? { fingerprint } : {} }] : [])
export const AGENT_BRANCH_PREFIXES = ['claude/', 'codex/', ...APP_AGENTS.map(agent => agent.prefix)]
// Bump when the rules for reading agents' marks on commits change, so that
// marks kept by older rules are read again.
export const AGENT_MARKS_READ = 1
