import { execSync } from 'child_process';
import { existsSync } from 'fs';

export interface GitCommitInfo {
  hash: string;
  relativeTime: string;
  message: string;
}

export interface GitRepositoryState {
  isGitRepo: boolean;
  branch: string | null;
  recentCommits: GitCommitInfo[];
  modifiedCount: number;
  untrackedCount: number;
}

/**
 * Read the current git branch name (or "detached at <sha>"), or null if not a git repo.
 */
export function readGitBranch(cwd: string, timeoutMs: number = 400): string | null {
  if (!cwd || !existsSync(cwd)) return null;
  try {
    let branch = execSync('git rev-parse --abbrev-ref HEAD', {
      cwd,
      encoding: 'utf-8',
      timeout: timeoutMs,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
    if (!branch) return null;
    if (branch === 'HEAD') {
      const shortSha = execSync('git rev-parse --short HEAD', {
        cwd,
        encoding: 'utf-8',
        timeout: timeoutMs,
        stdio: ['pipe', 'pipe', 'pipe'],
      }).trim();
      branch = `detached at ${shortSha}`;
    }
    return branch;
  } catch {
    return null;
  }
}

/**
 * List local branches already merged into the base branch (`main`, `master`, or `HEAD`).
 * Returns an empty set if git is unavailable or the directory is not a git repo.
 */
export function readMergedBranches(cwd: string, timeoutMs: number = 400): Set<string> {
  const merged = new Set<string>();
  if (!cwd || !existsSync(cwd)) return merged;

  for (const target of ['main', 'master', 'HEAD']) {
    try {
      const out = execSync(`git branch --merged ${target}`, {
        cwd,
        encoding: 'utf-8',
        timeout: timeoutMs,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      for (const rawLine of out.split('\n')) {
        const name = rawLine.replace(/^[*+\s]+/, '').trim();
        if (name && name !== 'main' && name !== 'master' && !name.startsWith('(')) {
          merged.add(name);
        }
      }
      if (target !== 'HEAD') break;
    } catch {
      continue;
    }
  }
  return merged;
}

/**
 * Fast, non-blocking check of the local repository's git state.
 * Returns null if not a git repository or if git commands fail/time out.
 */
export function readGitRepositoryState(cwd: string, timeoutMs: number = 800): GitRepositoryState | null {
  if (!cwd || !existsSync(cwd)) return null;

  try {
    const isInside = execSync('git rev-parse --is-inside-work-tree', {
      cwd,
      encoding: 'utf-8',
      timeout: timeoutMs,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
    if (isInside !== 'true') return null;

    const branch = readGitBranch(cwd, timeoutMs);

    const recentCommits: GitCommitInfo[] = [];
    try {
      const logOutput = execSync('git log -n 5 --format="%h%x09%cr%x09%s"', {
        cwd,
        encoding: 'utf-8',
        timeout: timeoutMs,
        stdio: ['pipe', 'pipe', 'pipe'],
      }).trim();
      if (logOutput) {
        for (const line of logOutput.split('\n')) {
          const parts = line.split('\t');
          if (parts.length >= 3) {
            recentCommits.push({
              hash: parts[0],
              relativeTime: parts[1],
              message: parts.slice(2).join('\t'),
            });
          }
        }
      }
    } catch {
      // ignore
    }

    let modifiedCount = 0;
    let untrackedCount = 0;
    try {
      const statusOutput = execSync('git status --porcelain', {
        cwd,
        encoding: 'utf-8',
        timeout: timeoutMs,
        stdio: ['pipe', 'pipe', 'pipe'],
      }).trim();
      if (statusOutput) {
        for (const line of statusOutput.split('\n')) {
          if (!line) continue;
          if (line.startsWith('??')) untrackedCount++;
          else modifiedCount++;
        }
      }
    } catch {
      // ignore
    }

    return {
      isGitRepo: true,
      branch,
      recentCommits,
      modifiedCount,
      untrackedCount,
    };
  } catch {
    return null;
  }
}

/**
 * Format the repository state for injection into SessionStart context.
 */
export function renderGitStateSection(
  cwd: string,
  projectName?: string,
  openWorkStateText?: string,
): string {
  const state = readGitRepositoryState(cwd);
  if (!state || !state.isGitRepo) return '';

  const lines: string[] = [];
  const title = projectName ? `# Repository State (${projectName})` : '# Repository State';
  lines.push(title);

  if (state.branch) {
    lines.push(`Branch: ${state.branch}`);
  }

  if (state.modifiedCount === 0 && state.untrackedCount === 0) {
    lines.push('Working Tree: clean');
  } else {
    const parts: string[] = [];
    if (state.modifiedCount > 0) parts.push(`${state.modifiedCount} modified`);
    if (state.untrackedCount > 0) parts.push(`${state.untrackedCount} untracked`);
    lines.push(`Working Tree: ${parts.join(', ')}`);
  }

  if (state.recentCommits.length > 0) {
    lines.push('Recent Commits:');
    for (const c of state.recentCommits) {
      lines.push(`  • ${c.hash} (${c.relativeTime}) ${c.message}`);
    }
  }

  if (openWorkStateText && state.branch) {
    const branchMatch = openWorkStateText.match(/branch=([a-zA-Z0-9_\-\.\/]+)/);
    if (branchMatch && branchMatch[1] && branchMatch[1] !== state.branch) {
      lines.push(`⚠️ Note: Open work state task was recorded on branch '${branchMatch[1]}', but current git branch is '${state.branch}'.`);
    }
  }

  return lines.join('\n');
}
