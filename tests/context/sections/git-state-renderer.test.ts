import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { execSync } from 'child_process';
import {
  readGitRepositoryState,
  renderGitStateSection,
} from '../../../src/services/context/sections/GitStateRenderer.js';

describe('GitStateRenderer', () => {
  test('returns null for non-git directory', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'non-git-'));
    try {
      const state = readGitRepositoryState(tempDir);
      expect(state).toBeNull();
      expect(renderGitStateSection(tempDir)).toBe('');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('extracts branch, commits, and status from a git repo', () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'git-test-repo-'));
    try {
      execSync('git init -b feature/test-branch', { cwd: repoDir, stdio: 'ignore' });
      execSync('git config user.name "Test User"', { cwd: repoDir, stdio: 'ignore' });
      execSync('git config user.email "test@example.com"', { cwd: repoDir, stdio: 'ignore' });

      // Create a commit
      writeFileSync(join(repoDir, 'file1.txt'), 'hello world\n');
      execSync('git add file1.txt', { cwd: repoDir, stdio: 'ignore' });
      execSync('git commit -m "initial commit"', { cwd: repoDir, stdio: 'ignore' });

      // Create an untracked file and modify file1
      writeFileSync(join(repoDir, 'untracked.txt'), 'untracked\n');
      writeFileSync(join(repoDir, 'file1.txt'), 'modified\n');

      const state = readGitRepositoryState(repoDir);
      expect(state).not.toBeNull();
      expect(state?.isGitRepo).toBe(true);
      expect(state?.branch).toBe('feature/test-branch');
      expect(state?.recentCommits.length).toBe(1);
      expect(state?.recentCommits[0].message).toBe('initial commit');
      expect(state?.modifiedCount).toBe(1);
      expect(state?.untrackedCount).toBe(1);

      const section = renderGitStateSection(repoDir, 'test-project', 'branch=feature/old-branch');
      expect(section).toContain('# Repository State (test-project)');
      expect(section).toContain('Branch: feature/test-branch');
      expect(section).toContain('Working Tree: 1 modified, 1 untracked');
      expect(section).toContain('initial commit');
      expect(section).toContain("⚠️ Note: Open work state task was recorded on branch 'feature/old-branch', but current git branch is 'feature/test-branch'.");
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
