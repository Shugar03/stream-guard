// What an agent tool call would do with a secret: read it from disk or print it to the terminal.
// Pure, so the worker's hook stays a lookup and the cases are testable.

/** Tools that read files (paths and patterns live in their input). */
const FILE_TOOLS = new Set([
  'read',
  'readfile',
  'read_file',
  'readfiles',
  'view',
  'open',
  'cat',
  'head',
  'tail',
  'grep',
  'grep_search',
  'glob',
  'ls',
  'list',
  'listdir',
  'list_dir',
  'find',
  'search',
  'search_files',
  'codebase_search',
  'edit',
  'edit_file',
  'multiedit',
  'multi_edit',
  'write',
  'write_file',
  'notebookread',
  'notebook_read',
  'notebookedit',
  'notebook_edit',
  'str_replace_editor',
  'apply_patch'
])

/** Tools that run a shell command. */
const SHELL_TOOLS = new Set([
  'bash',
  'sh',
  'zsh',
  'shell',
  'exec',
  'execute',
  'execute_command',
  'run',
  'run_command',
  'runcommand',
  'terminal',
  'terminal_write',
  'powershell',
  'cmd',
  'code_interpreter',
  'codeinterpreter'
])

/** Files and paths that, read or grepped, hand over a credential. */
const SENSITIVE_PATHS: { label: string; regex: RegExp }[] = [
  { label: '.env', regex: /(?:^|[^A-Za-z0-9_.-])\.env(?:\.[A-Za-z0-9_-]+)?(?:[^A-Za-z0-9_-]|$)/i },
  { label: 'private key', regex: /(?:^|[\\/\s"'=])id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?(?:\b|$)/i },
  { label: '.aws/credentials', regex: /\.aws[\\/]credentials\b/i },
  { label: '.ssh', regex: /\.ssh[\\/]/i },
  { label: '.npmrc', regex: /(?:^|[\\/\s"'=])\.npmrc\b/i },
  { label: '.netrc', regex: /(?:^|[\\/\s"'=])\.netrc\b/i },
  { label: '.git-credentials', regex: /\.git-credentials\b/i },
  { label: '.pypirc', regex: /(?:^|[\\/\s"'=])\.pypirc\b/i },
  { label: '.docker/config.json', regex: /\.docker[\\/]config\.json\b/i },
  { label: '.kube/config', regex: /\.kube[\\/]config\b/i },
  { label: 'credentials.json', regex: /(?:^|[\\/\s"'=])credentials\.json\b/i },
  { label: 'secrets file', regex: /(?:^|[\\/\s"'=])secrets?\.(?:json|ya?ml|toml|ini)\b/i }
]

/** A command start: the beginning, or after a shell separator. */
const COMMAND_START = String.raw`(?:^|[;&|(\n]\s*)`
/** Wrappers that still run the command after them. */
const COMMAND_PREFIX = String.raw`(?:(?:sudo|command|nohup|time|exec)\s+)*`

/** Commands whose whole job is printing the environment or a stored credential. */
const FILTER_COMMANDS: { label: string; regex: RegExp }[] = [
  {
    label: 'cat .env',
    regex: new RegExp(
      `${COMMAND_START}${COMMAND_PREFIX}(?:cat|bat|less|more|head|tail|strings|xxd|base64|source|\\.)\\b[^\\n;&|]*\\.env\\b`,
      'i'
    )
  },
  {
    label: 'printenv',
    regex: new RegExp(`${COMMAND_START}${COMMAND_PREFIX}printenv\\b`, 'i')
  },
  {
    label: 'env',
    regex: new RegExp(`${COMMAND_START}${COMMAND_PREFIX}env(?:\\s|$)`, 'i')
  },
  {
    label: 'set',
    regex: new RegExp(`${COMMAND_START}${COMMAND_PREFIX}set(?:\\s*$|\\s*[;&|])`, 'i')
  },
  {
    label: 'aws configure',
    regex: new RegExp(`${COMMAND_START}${COMMAND_PREFIX}aws\\s+configure\\b`, 'i')
  },
  {
    label: 'security find-generic-password',
    regex: new RegExp(`${COMMAND_START}${COMMAND_PREFIX}security\\s+find-generic-password\\b`, 'i')
  },
  {
    label: 'gh auth token',
    regex: new RegExp(`${COMMAND_START}${COMMAND_PREFIX}gh\\s+auth\\s+token\\b`, 'i')
  },
  {
    label: 'git remote -v',
    regex: new RegExp(`${COMMAND_START}${COMMAND_PREFIX}git\\s+remote\\s+(?:-v|--verbose)\\b`, 'i')
  }
]

export type ToolVerdict = {
  /** Why the call looks dangerous, or null when it does not. */
  reason: string | null
  /** `path` for a file read, `command` for a shell filter. */
  via: 'path' | 'command' | null
}

/** Every string inside a tool input, joined: paths and commands are strings at any depth. */
export function inputText(input: unknown): string {
  const parts: string[] = []
  const walk = (value: unknown, depth: number): void => {
    if (depth > 8 || value === null || value === undefined) return
    if (typeof value === 'string') {
      parts.push(value)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1)
      return
    }
    if (typeof value === 'object') {
      for (const item of Object.values(value as Record<string, unknown>)) walk(item, depth + 1)
    }
  }
  walk(input, 0)
  return parts.join('\n')
}

/**
 * Why this tool call would touch a secret, or null.
 * A file-reading tool is refused for a sensitive path; a shell tool also for a filtering command.
 * Shell commands only count in shell tools, so grepping for the word `printenv` in a source tree
 * is not refused.
 */
export function inspectToolCall(tool: string, input: unknown): ToolVerdict {
  const name = tool.trim().toLowerCase()
  const text = inputText(input)
  if (text.length === 0) return { reason: null, via: null }
  const readsFiles = FILE_TOOLS.has(name)
  const runsShell = SHELL_TOOLS.has(name)
  if (!readsFiles && !runsShell) return { reason: null, via: null }

  for (const rule of SENSITIVE_PATHS) {
    if (rule.regex.test(text)) return { reason: `read ${rule.label}`, via: 'path' }
  }
  if (runsShell) {
    for (const rule of FILTER_COMMANDS) {
      if (rule.regex.test(text)) return { reason: `run ${rule.label}`, via: 'command' }
    }
  }
  return { reason: null, via: null }
}
