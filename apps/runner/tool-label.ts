export { bashLabel };

const descriptions = new Map(Object.entries({
  cd: 'Change directory', set: 'Set shell options', export: 'Set environment variables',
  unset: 'Unset shell variables', source: 'Load shell settings', '.': 'Load shell settings',
  trap: 'Set shell trap', sleep: 'Wait', ls: 'List files', pwd: 'Show working directory', find: 'Find files',
  rg: 'Search text', grep: 'Search text', cat: 'Read files', head: 'Read start of files',
  tail: 'Read end of files', stat: 'Show file details', wc: 'Count lines or words',
  sed: 'Process text', awk: 'Process text', jq: 'Process JSON', diff: 'Compare files',
  echo: 'Print text', printf: 'Print text', sort: 'Sort lines', uniq: 'Filter duplicate lines',
  pytest: 'Run tests', vitest: 'Run tests', jest: 'Run tests',
  node: 'Run Node.js', python: 'Run Python', python3: 'Run Python', uv: 'Run uv',
  bash: 'Run shell script', sh: 'Run shell script', curl: 'Make HTTP request',
  make: 'Run make', docker: 'Run Docker command', ssh: 'Run SSH command',
}));

function subcommands(args: string[], withValue: string[]) {
  let i = 0;
  while (args[i]?.startsWith('-')) i += withValue.includes(args[i]) ? 2 : 1;
  return args.slice(i);
}

function bashLabel(command: string): string {
  // Keep quoted words together. Labels use only fixed text and known command names.
  const words = command.replace(/\\\n/g, '').match(/#[^\n]*|(?:\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|`(?:\\[\s\S]|[^`\\])*`|[^\s;&|'"`\\])+|[;&|\n]/g) ?? [];
  let fallback = 'Run shell command';
  let forHeader = false;
  for (let start = 0; start < words.length;) {
    let end = start;
    while (end < words.length && !/^[;&|\n]$/.test(words[end])) end++;
    const args = words.slice(start, end).filter(word => !word.startsWith('#'));
    start = end + 1;
    if (args[0] === 'for' || args[0] === 'select') forHeader = true;
    if (forHeader && args[0] !== 'do') continue;
    forHeader = false;

    // A polling loop often captures the response before checking it.
    if (args[0]) args[0] = args[0].replace(/^[a-zA-Z_]\w*="?\$\(gh$/, 'gh');
    const prefix = /^(?:(?:do|then|else|while|until|if|elif|!|\{|\()$|[a-zA-Z_]\w*=)/;
    while (args[0] && prefix.test(args[0])) args.shift();
    if (args[0] === 'env' && /^[a-zA-Z_]\w*=/.test(args[1] ?? '')) {
      do args.shift(); while (/^[a-zA-Z_]\w*=/.test(args[0] ?? ''));
    }
    const executable = args.shift() ?? '';
    const name = executable.split('/').at(-1);
    if (!name) continue;
    if (/^(?:cd|set|export|unset|source|\.|trap|sleep)$/.test(name)) {
      fallback = descriptions.get(name)!;
      continue;
    }
    if (/^(?:true|false|:|test|\[|\[\[|done|fi|\}|\))$/.test(name) || name.startsWith('((')) continue;

    if (name === 'gh') {
      const [group, action, ...rest] = subcommands(args, ['-R', '--repo']);
      if (group === 'run' && action === 'view') return 'View GitHub Actions run';
      if (group === 'run' && action === 'list') return 'List GitHub Actions runs';
      if (group === 'run' && action === 'watch') return 'Watch GitHub Actions run';
      if (group === 'pr' && action === 'checks') return 'Check pull request status';
      if (group === 'api') {
        const endpoint = [action, ...rest].find(arg => /^['"]?(?:https:\/\/api\.github\.com)?\/?repos\//.test(arg ?? '')) ?? '';
        if (/\/actions\/(?:runs\/[^/]+\/)?jobs(?:[/?'"]|$)/.test(endpoint)) return 'Query GitHub Actions jobs';
        if (/\/actions\/(?:workflows\/[^/]+\/)?runs(?:[/?'"]|$)/.test(endpoint)) return 'Query GitHub Actions runs';
        return 'Query GitHub API';
      }
      return 'Run GitHub CLI';
    }
    if (name === 'git') {
      const [action] = subcommands(args, ['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
      return /^(?:add|blame|branch|checkout|clone|commit|config|diff|fetch|grep|init|log|ls-files|merge|pull|push|rebase|remote|reset|restore|rev-parse|show|stash|status|switch|tag|worktree)$/.test(action ?? '') ? `git ${action}` : 'Run Git command';
    }
    if (/^(?:mise|npm|pnpm|yarn|bun|cargo|go)$/.test(name)) {
      const run = /^(?:run|r)$/.test(args[0] ?? '');
      const task = run ? args[1] : args[0];
      if (/^(?:test|check|lint|build|typecheck|format)$/.test(task ?? '')) return `Run ${task} with ${name}`;
      if (name === 'mise' && /^(?:exec|x)$/.test(task ?? '')) return 'Run with mise';
      return run ? `Run ${name} task` : `Run ${name} command`;
    }
    if ((name === 'node' && args.includes('--test')) ||
      (/^(?:uv|python3?|npx)$/.test(name) && args.some(arg => /^(?:pytest|unittest|vitest|jest)$/.test(arg)))) return 'Run tests';
    return descriptions.get(name) ?? (executable.startsWith('./') ? 'Run local command' : 'Run shell command');
  }
  return fallback;
}
