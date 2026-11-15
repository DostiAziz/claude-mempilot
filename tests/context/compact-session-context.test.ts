import { afterEach, describe, expect, it } from 'bun:test';
import { execSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Request, Response } from 'express';

import { SettingsDefaultsManager } from '../../src/shared/SettingsDefaultsManager.js';
import {
  COMPACT_SERVER_INSTRUCTIONS,
  COMPACT_WORKER_INSTRUCTIONS,
  MEMORY_PLUGIN_INSTRUCTIONS,
  memoryInstructionsForRuntime,
} from '../../src/shared/memory-instructions.js';
import { TEAM_BRIEF_RESERVE_CHARS, teamBriefReserveChars } from '../../src/shared/teambrain.js';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import { runDistillationMigrations } from '../../src/services/sqlite/migrations/runner.js';
import { ensureServerStorageSchema } from '../../src/storage/sqlite/schema.js';
import { ModeManager } from '../../src/services/domain/ModeManager.js';
import { loadContextConfig } from '../../src/services/context/ContextConfigLoader.js';
import { fitContextToBudget } from '../../src/services/context/ContextBudget.js';
import { condenseObservationsForCompact } from '../../src/services/context/ObservationCompiler.js';
import {
  WORK_STATE_COMPACT_CHARACTER_LIMIT,
  WORK_STATE_COMPACT_EMPTY,
  WORK_STATE_COMPACT_RULE,
  buildWorkStateContextSection,
} from '../../src/services/context/sections/WorkStateRenderer.js';
import {
  renderBriefingExtensions,
  renderBriefingExtensionsWithMeta,
} from '../../src/services/context/sections/BriefingExtensions.js';
import { readGitBranch, readMergedBranches } from '../../src/services/context/sections/GitStateRenderer.js';
import type { ContextConfig, Observation, SessionSummary } from '../../src/services/context/types.js';

function makeObs(overrides: Partial<Observation> & { id: number }): Observation {
  const epoch = overrides.created_at_epoch ?? 1_790_000_000_000 + overrides.id * 60_000;
  return {
    id: overrides.id,
    memory_session_id: overrides.memory_session_id ?? 'mem-s1',
    type: overrides.type ?? 'discovery',
    title: overrides.title ?? `Observation ${overrides.id}`,
    subtitle: overrides.subtitle ?? null,
    narrative: overrides.narrative ?? `Narrative ${overrides.id}`,
    facts: overrides.facts ?? null,
    concepts: overrides.concepts ?? null,
    files_read: overrides.files_read ?? null,
    files_modified: overrides.files_modified ?? null,
    discovery_tokens: overrides.discovery_tokens ?? 1_000,
    created_at: overrides.created_at ?? new Date(epoch).toISOString(),
    created_at_epoch: epoch,
  };
}

function makeSummary(overrides: Partial<SessionSummary> & { id: number }): SessionSummary {
  const epoch = overrides.created_at_epoch ?? 1_790_000_500_000 + overrides.id * 60_000;
  return {
    id: overrides.id,
    memory_session_id: overrides.memory_session_id ?? `mem-s${overrides.id}`,
    request: overrides.request ?? `Session request ${overrides.id}`,
    investigated: overrides.investigated ?? `Investigated ${overrides.id}`,
    learned: overrides.learned ?? `Learned ${overrides.id}`,
    completed: overrides.completed ?? `Completed ${overrides.id}`,
    next_steps: overrides.next_steps ?? `Next steps ${overrides.id}`,
    notes: overrides.notes ?? null,
    created_at: overrides.created_at ?? new Date(epoch).toISOString(),
    created_at_epoch: epoch,
  };
}

function createTempRepo(branches: { merged?: string[]; active: string }): string {
  const dir = mkdtempSync(join(tmpdir(), 'compact-ctx-repo-'));
  execSync('git init -b main', { cwd: dir, stdio: 'ignore' });
  execSync('git config user.name "Test"', { cwd: dir, stdio: 'ignore' });
  execSync('git config user.email "test@example.com"', { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), 'init\n');
  execSync('git add README.md', { cwd: dir, stdio: 'ignore' });
  execSync('git commit -m "chore: init"', { cwd: dir, stdio: 'ignore' });

  for (const merged of branches.merged ?? []) {
    execSync(`git checkout -b ${merged}`, { cwd: dir, stdio: 'ignore' });
    writeFileSync(join(dir, `${merged.replace(/\//g, '_')}.txt`), 'merged\n');
    execSync('git add .', { cwd: dir, stdio: 'ignore' });
    execSync(`git commit -m "feat: ${merged}"`, { cwd: dir, stdio: 'ignore' });
    execSync('git checkout main', { cwd: dir, stdio: 'ignore' });
    execSync(`git merge --no-ff ${merged} -m "merge ${merged}"`, { cwd: dir, stdio: 'ignore' });
  }

  if (branches.active !== 'main') {
    execSync(`git checkout -b ${branches.active}`, { cwd: dir, stdio: 'ignore' });
  }
  writeFileSync(join(dir, 'work.ts'), 'export const x = 1;\n');
  execSync('git add work.ts', { cwd: dir, stdio: 'ignore' });
  execSync('git commit -m "feat: active work"', { cwd: dir, stdio: 'ignore' });
  return dir;
}

describe('compact SessionStart context', () => {
  const tempDirs: string[] = [];
  const prevEnv: Record<string, string | undefined> = {};

  function setEnv(key: string, value: string | undefined) {
    if (!(key in prevEnv)) prevEnv[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  afterEach(() => {
    for (const [key, val] of Object.entries(prevEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
      delete prevEnv[key];
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  describe('settings & configuration', () => {
    it('defaults CLAUDE_MEM_CONTEXT_COMPACT and CLAUDE_MEM_BRIEFING_EXTENSIONS to true', () => {
      const defaults = SettingsDefaultsManager.getAllDefaults();
      expect(defaults.CLAUDE_MEM_CONTEXT_COMPACT).toBe('true');
      expect(defaults.CLAUDE_MEM_BRIEFING_EXTENSIONS).toBe('true');
    });

    it('loads compact=true by default and compact=false when disabled', () => {
      ModeManager.getInstance().loadMode('code');
      const dataDir = mkdtempSync(join(tmpdir(), 'compact-cfg-'));
      tempDirs.push(dataDir);
      setEnv('CLAUDE_MEM_DATA_DIR', dataDir);
      setEnv('CLAUDE_MEM_MODES_DIR', join(process.cwd(), 'plugin/modes'));
      setEnv('CLAUDE_MEM_CONTEXT_COMPACT', undefined);

      writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({}));
      expect(loadContextConfig().compact).toBe(true);

      setEnv('CLAUDE_MEM_CONTEXT_COMPACT', 'false');
      expect(loadContextConfig().compact).toBe(false);
    });
  });

  describe('WorkStateRenderer & memory instructions', () => {
    it('renders concise work state stub when empty and enforces compact limit when open', () => {
      const emptyCompact = buildWorkStateContextSection([], 1000, undefined, { compact: true });
      const emptyVerbose = buildWorkStateContextSection([], 1000);
      expect(emptyCompact).toBe(WORK_STATE_COMPACT_EMPTY);
      expect(emptyCompact.length).toBeLessThan(100);
      expect(emptyVerbose.length).toBeGreaterThan(900);

      const openEntries = Array.from({ length: 25 }, (_, i) => ({
        id: i + 1,
        project: 'proj',
        list_name: 'backlog',
        fields: { task: `Task ${i} ${'z'.repeat(60)}`, status: 'todo' as const },
        created_at_epoch: 1000 - i * 1000,
      }));
      const openCompact = buildWorkStateContextSection(openEntries, 2000, undefined, { compact: true });
      expect(openCompact).toStartWith(WORK_STATE_COMPACT_RULE);
      expect(openCompact).toContain('Still open:');
      expect(openCompact.length).toBeLessThanOrEqual(WORK_STATE_COMPACT_CHARACTER_LIMIT);
    });

    it('renders compact runtime-scoped memory instructions and adjusts TeamBrain reserve', () => {
      const workerCompact = memoryInstructionsForRuntime('worker', { compact: true });
      const serverCompact = memoryInstructionsForRuntime('server', { compact: true });
      expect(workerCompact).toBe(COMPACT_WORKER_INSTRUCTIONS);
      expect(workerCompact.length).toBeLessThan(550);
      expect(MEMORY_PLUGIN_INSTRUCTIONS.length).toBeGreaterThan(2000);
      expect(workerCompact).toContain('save_memory');
      expect(workerCompact).not.toContain('CMEM Pro');
      expect(serverCompact).toBe(COMPACT_SERVER_INSTRUCTIONS);
      expect(serverCompact).toContain('observation_add');
      expect(serverCompact).not.toContain('save_memory');

      expect(teamBriefReserveChars({ CLAUDE_MEM_CONTEXT_COMPACT: 'true' })).toBe(workerCompact.length + 2);
      expect(teamBriefReserveChars({
        CLAUDE_MEM_TEAMBRAIN_URL: 'https://cmem.ai',
        CLAUDE_MEM_CONTEXT_COMPACT: 'true',
      })).toBe(TEAM_BRIEF_RESERVE_CHARS + workerCompact.length + 2);
      expect(teamBriefReserveChars({ CLAUDE_MEM_CONTEXT_COMPACT: 'false' })).toBe(MEMORY_PLUGIN_INSTRUCTIONS.length + 2);
    });
  });

  describe('GitStateRenderer branch helpers', () => {
    it('reads active branch and merged branches from a repository', () => {
      const repoDir = createTempRepo({ merged: ['feature/already-landed'], active: 'feature/active-work' });
      tempDirs.push(repoDir);

      expect(readGitBranch(repoDir)).toBe('feature/active-work');
      const merged = readMergedBranches(repoDir);
      expect(merged.has('main')).toBe(false);
      expect(merged.has('feature/already-landed')).toBe(true);
    });
  });

  describe('BriefingExtensions compact mode', () => {
    it('renders active branch distill, drops merged branches, prioritizes current branch, and exposes consumed IDs', () => {
      const store = new SessionStore(':memory:');
      const db = store.db;
      ensureServerStorageSchema(db);
      runDistillationMigrations(db);
      const now = Math.floor(Date.now() / 1000);
      db.prepare(
        'INSERT INTO projects (id, name, root_path, metadata, created_at_epoch, updated_at_epoch) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('proj', 'proj', '/repo/proj', '{}', now, now);

      const insertFeature = db.prepare(
        `INSERT INTO features (id, project_id, branch_name, title, status) VALUES (?, ?, ?, ?, ?)`,
      );
      insertFeature.run(10, 'proj', 'feature/current', 'Compact Context Redesign', 'open');
      insertFeature.run(11, 'proj', 'feature/merged-old', 'Old Merged Feature', 'open');
      insertFeature.run(12, 'proj', 'feature/parallel', 'Parallel WIP', 'open');

      db.prepare(
        `INSERT INTO distilled_reflections (feature_id, consumed_observation_ids, body_md, created_at) VALUES (?, ?, ?, ?)`,
      ).run(10, '[101, 102, 103]', 'Unified header/workstate/timeline compaction is ready for integration.', '2026-11-11 10:00:00');
      db.prepare(
        `INSERT INTO distilled_reflections (feature_id, consumed_observation_ids, body_md, created_at) VALUES (?, ?, ?, ?)`,
      ).run(11, '[90]', 'Already merged noise', '2026-11-01 10:00:00');

      const insertDecision = db.prepare(
        `INSERT INTO decisions (id, feature_id, topic, choice, reason) VALUES (?, ?, ?, ?, ?)`,
      );
      insertDecision.run(201, 12, 'Parallel', 'Other branch decision', 'other');
      insertDecision.run(202, 11, 'Merged', 'Merged branch decision', 'merged');
      insertDecision.run(203, 10, 'Budget Order', 'Drop showLastMessage before timeline rows', 'preserves recent items');

      const insertTodo = db.prepare(
        `INSERT INTO todos (id, feature_id, body, status) VALUES (?, ?, ?, 'open')`,
      );
      insertTodo.run(301, 12, 'Parallel todo',);
      insertTodo.run(302, 11, 'Merged todo');
      insertTodo.run(303, 10, 'Run build-and-sync verification');

      const meta = renderBriefingExtensionsWithMeta(db, ['proj'], {
        compact: true,
        currentBranch: 'feature/current',
        mergedBranches: new Set(['main', 'feature/merged-old']),
      });

      expect(meta.activeBranch).toBe('feature/current');
      expect(meta.consumedObservationIds).toEqual([101, 102, 103]);
      expect(meta.text).toContain('## Active feature: F#10 — Compact Context Redesign (`feature/current`');
      expect(meta.text).toContain('Unified header/workstate/timeline compaction is ready for integration.');
      expect(meta.text).not.toContain('feature/merged-old');
      expect(meta.text).not.toContain('Merged branch decision');
      expect(meta.text).not.toContain('Merged todo');
      // Prioritizes active branch decision & todo first without markdown pipe tables.
      expect(meta.text).not.toContain('| ID |');
      expect(meta.text.indexOf('D#203')).toBeLessThan(meta.text.indexOf('D#201'));
      expect(meta.text.indexOf('T#303')).toBeLessThan(meta.text.indexOf('T#301'));

      // Verbose default preserves table layout when compact is not set.
      const verboseText = renderBriefingExtensions(db, ['proj']);
      expect(verboseText).toContain('## Open features');
      expect(verboseText).toContain('| ID |');
    });
  });

  describe('ObservationCompiler.condenseObservationsForCompact', () => {
    it('drops distilled observations, collapses older summarized non-critical rows, deduplicates titles, and caps with signal priority', () => {
      const summaries: SessionSummary[] = [
        makeSummary({ id: 2, memory_session_id: 's-current' }),
        makeSummary({ id: 1, memory_session_id: 's-older' }),
      ];

      const observations: Observation[] = [
        // Older session rows: refactor dropped, decision kept
        makeObs({ id: 1, memory_session_id: 's-older', type: 'refactor', title: 'Old refactor noise' }),
        makeObs({ id: 2, memory_session_id: 's-older', type: 'decision', title: 'Older critical decision' }),
        // Current session distilled rows -> skipped
        makeObs({ id: 3, memory_session_id: 's-current', type: 'feature', title: 'Distilled feature obs' }),
        // Duplicate normalized titles -> collapsed with duplicateCounts=3 on newest (id 6)
        makeObs({ id: 4, memory_session_id: 's-current', type: 'refactor', title: 'Code Writer module updated' }),
        makeObs({ id: 5, memory_session_id: 's-current', type: 'refactor', title: 'Code Writer module updated' }),
        makeObs({ id: 6, memory_session_id: 's-current', type: 'refactor', title: 'Code Writer module updated' }),
        // High-signal & low-signal current rows for cap test (oldest to newest order simulated)
        makeObs({ id: 7, memory_session_id: 's-current', type: 'bugfix', title: 'Fixed crash bug' }),
        makeObs({ id: 8, memory_session_id: 's-current', type: 'security_alert', title: 'Secret leak prevented' }),
        makeObs({ id: 9, memory_session_id: 's-current', type: 'refactor', title: 'Low signal A' }),
        makeObs({ id: 10, memory_session_id: 's-current', type: 'refactor', title: 'Low signal B' }),
        makeObs({ id: 11, memory_session_id: 's-current', type: 'refactor', title: 'Low signal C' }),
      ].reverse(); // newest-first

      const result = condenseObservationsForCompact(observations, summaries, {
        distilledObservationIds: [3],
        maxObservations: 4,
      });

      const ids = result.observations.map(o => o.id);
      expect(ids).not.toContain(1);
      expect(ids).not.toContain(3);
      // High-signal rows survive cap even at maxObservations=4
      expect(ids).toContain(8);
      expect(ids).toContain(7);
      expect(ids).toContain(2);
      expect(ids).toHaveLength(4);
      // Collapsed count = 1 (older non-critical id=1) + 2 (duplicates id=4,5) + 3 (capped low-signal) = 6
      expect(result.collapsedCount).toBe(6);
      // Verify duplicate counting independently without cap interference
      const uncapped = condenseObservationsForCompact(observations, summaries, {
        distilledObservationIds: [3],
        maxObservations: 15,
      });
      expect(uncapped.duplicateCounts.get(6)).toBe(3);
      expect(uncapped.observations.map(o => o.id).filter(id => id === 4 || id === 5 || id === 6)).toEqual([6]);
    });

    it('falls back to newest 3 observations if distilled filtering removes all observations and no summaries exist', () => {
      const obs = [1, 2, 3, 4].map(id => makeObs({ id })).reverse();
      const result = condenseObservationsForCompact(obs, [], {
        distilledObservationIds: [1, 2, 3, 4],
      });
      expect(result.observations.map(o => o.id)).toEqual([4, 3, 2]);
    });
  });

  describe('ContextBudget compact eviction order', () => {
    it('retains showLastSummary and drops showLastMessage before shrinking condensed observations', () => {
      const observations = Array.from({ length: 10 }, (_, idx) => makeObs({ id: idx + 1 }));
      const baseConfig: ContextConfig = {
        totalObservationCount: 50,
        fullObservationCount: 0,
        sessionCount: 5,
        showReadTokens: false,
        showWorkTokens: false,
        showSavingsAmount: false,
        showSavingsPercent: false,
        observationTypes: new Set(['discovery']),
        observationConcepts: new Set(),
        fullObservationField: 'narrative',
        showLastSummary: true,
        showLastMessage: true,
        mainAgentOnly: true,
        compact: true,
      };

      const fitted = fitContextToBudget(
        observations,
        baseConfig,
        (items, cfg) => {
          const msg = cfg.showLastMessage ? 'M'.repeat(400) : '';
          const summary = cfg.showLastSummary ? 'SUMMARY' : '';
          return `${summary}|${msg}|${items.map(i => `o${i.id}`).join(',')}`;
        },
        200,
      );

      expect(fitted.overBudget).toBe(false);
      expect(fitted.config.showLastMessage).toBe(false);
      expect(fitted.config.showLastSummary).toBe(true);
      expect(fitted.observationCount).toBe(10);
    });
  });

  describe('end-to-end compact ContextBuilder & /api/context/inject', () => {
    it('dramatically reduces SessionStart payload by default while full=true / COMPACT=false preserves legacy output', () => {
      const dataDir = mkdtempSync(join(tmpdir(), 'compact-e2e-data-'));
      tempDirs.push(dataDir);
      writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
        CLAUDE_MEM_CONTEXT_SHOW_LAST_SUMMARY: 'true',
      }));

      const repoDir = createTempRepo({ merged: ['feature/landed-branch'], active: 'feature/compact-test' });
      tempDirs.push(repoDir);

      const childScript = `
        import { SessionStore } from './src/services/sqlite/SessionStore.ts';
        import { ensureServerStorageSchema } from './src/storage/sqlite/schema.ts';
        import { runDistillationMigrations } from './src/services/sqlite/migrations/runner.ts';
        import { ModeManager } from './src/services/domain/ModeManager.ts';
        import { SearchRoutes } from './src/services/worker/http/routes/SearchRoutes.ts';
        import { generateContextWithStats } from './src/services/context/ContextBuilder.ts';

        ModeManager.getInstance().loadMode('code');
        const repoDir = process.env.TEST_REPO_DIR;
        const store = new SessionStore(process.env.CLAUDE_MEM_DATA_DIR + '/claude-mem.db');
        ensureServerStorageSchema(store.db);
        runDistillationMigrations(store.db);
        const now = Math.floor(Date.now() / 1000);
        store.db.prepare('INSERT INTO projects (id, name, root_path, metadata, created_at_epoch, updated_at_epoch) VALUES (?, ?, ?, ?, ?, ?)').run(repoDir, repoDir, repoDir, '{}', now, now);

        const s1 = store.createSDKSession('c-s1', repoDir, 'Initial work');
        store.updateMemorySessionId(s1, 'mem-s1');
        const s2 = store.createSDKSession('c-s2', repoDir, 'Second work');
        store.updateMemorySessionId(s2, 'mem-s2');

        const obsIds = [];
        for (let i = 1; i <= 30; i++) {
          const isOldNoise = i <= 4;
          const isRepeat = i >= 20 && i <= 23;
          const isHighSignal = i === 15 || i === 24;
          const stored = store.storeObservation(
            i <= 10 ? 'mem-s1' : 'mem-s2',
            repoDir,
            {
              type: isHighSignal ? 'decision' : (isOldNoise || isRepeat) ? 'refactor' : 'change',
              title: isRepeat
                ? 'Code Writer Agent module structure updated'
                : isHighSignal
                  ? 'Critical architecture choice ' + i
                  : 'Routine step ' + i,
              subtitle: null,
              narrative: ('Detailed narrative ' + i + ' ').repeat(10),
              facts: [],
              concepts: ['how-it-works'],
              files_read: [],
              files_modified: [],
            },
            i,
            1200,
            1_790_000_000_000 + i * 60_000,
            undefined,
            { skipTitleDedup: true },
          );
          obsIds.push(stored.id);
        }

        store.storeSummary('mem-s1', repoDir, {
          request: 'Session 1 cleanup',
          investigated: 'Legacy code',
          learned: 'Clean boundaries help',
          completed: 'Removed old shims',
          next_steps: 'Start S2',
          notes: null,
        }, 1, 200, 1_790_000_700_000);
        store.storeSummary('mem-s2', repoDir, {
          request: 'Implement compact SessionStart',
          investigated: 'Bloated WorkState and Briefing tables',
          learned: 'Distill reflections replace raw timeline rows',
          completed: 'Wired compact pipeline',
          next_steps: 'Verify size budget',
          notes: null,
        }, 2, 300, 1_790_002_500_000);

        store.db.prepare("INSERT INTO features (id, project_id, branch_name, title, status) VALUES (1, ?, 'feature/compact-test', 'Compact Pre-Session Context', 'open')").run(repoDir);
        store.db.prepare("INSERT INTO features (id, project_id, branch_name, title, status) VALUES (2, ?, 'feature/landed-branch', 'Old Landed Work', 'open')").run(repoDir);
        store.db.prepare("INSERT INTO distilled_reflections (feature_id, consumed_observation_ids, body_md) VALUES (1, ?, 'Core compaction modules implemented and wired.')").run(JSON.stringify([obsIds[27], obsIds[28]]));
        store.db.prepare("INSERT INTO decisions (id, feature_id, topic, choice) VALUES (501, 1, 'Compact Default', 'Default CLAUDE_MEM_CONTEXT_COMPACT to true')").run();
        store.db.prepare("INSERT INTO decisions (id, feature_id, topic, choice) VALUES (502, 2, 'Old Choice', 'Should be filtered out')").run();
        store.db.prepare("INSERT INTO todos (id, feature_id, body, status) VALUES (601, 1, 'Verify bun test suite', 'open')").run();

        const routes = new SearchRoutes({ getSessionStore: () => store });
        let handler;
        routes.setupRoutes({
          get: (p, fn) => { if (p === '/api/context/inject') handler = fn; },
          post: () => {},
          delete: () => {},
          use: () => {},
        });

        const invokeRoute = async (query) => {
          let body = '';
          const res = {
            setHeader: () => {},
            send: (b) => { body = b; },
            status: () => res,
            json: () => {},
          };
          handler({ query }, res);
          for (let attempt = 0; attempt < 50 && !body; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          return body;
        };

        process.env.CLAUDE_MEM_CONTEXT_COMPACT = 'true';
        const compactBody = await invokeRoute({ projects: repoDir, cwd: repoDir });

        process.env.CLAUDE_MEM_CONTEXT_COMPACT = 'false';
        const verboseBody = await invokeRoute({ projects: repoDir, cwd: repoDir });

        process.env.CLAUDE_MEM_CONTEXT_COMPACT = 'true';
        const fullQueryBody = await invokeRoute({ projects: repoDir, cwd: repoDir, full: 'true' });

        const directCompact = await generateContextWithStats({ projects: [repoDir], cwd: repoDir, compact: true });
        store.close();
        console.log(JSON.stringify({ compactBody, verboseBody, fullQueryBody, directCompactText: directCompact.text }));
      `;

      const child = Bun.spawnSync([process.execPath, '-e', childScript], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          CLAUDE_MEM_DATA_DIR: dataDir,
          CLAUDE_MEM_MODES_DIR: join(process.cwd(), 'plugin/modes'),
          TEST_REPO_DIR: repoDir,
        },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 15_000,
      });
      if (child.exitCode !== 0) {
        throw new Error(`Child failed (${child.exitCode}): ${child.stderr.toString()}`);
      }
      const { compactBody, verboseBody, fullQueryBody, directCompactText } = JSON.parse(
        child.stdout.toString().trim().split('\n').at(-1)!,
      );

      // Compact output drops noise and stays significantly smaller than verbose
      expect(compactBody.length).toBeLessThan(verboseBody.length * 0.65);
      expect(compactBody).toContain(WORK_STATE_COMPACT_EMPTY);
      expect(compactBody).not.toContain('Legend: 🎯session');
      expect(compactBody).not.toContain('Stats: ');
      expect(compactBody).not.toContain('tokens of past work');
      expect(compactBody).toContain('## Active feature: F#1 — Compact Pre-Session Context (`feature/compact-test`');
      expect(compactBody).toContain('Core compaction modules implemented and wired.');
      expect(compactBody).not.toContain('feature/landed-branch');
      expect(compactBody).toContain('D#501');
      expect(compactBody).toContain('T#601');
      expect(compactBody).toContain('**Completed**: Wired compact pipeline');
      expect(compactBody).toContain('(×4)');
      expect(compactBody).toContain('older/duplicate observations collapsed');
      expect(compactBody).not.toContain('Routine step 28');
      expect(compactBody).not.toContain('Routine step 29');

      // Verbose & ?full=true preserve legacy format
      expect(verboseBody).toContain('Legend: 🎯session');
      expect(verboseBody).toContain('| ID |');
      expect(fullQueryBody).toContain('Legend: 🎯session');
      expect(fullQueryBody).toContain('Code Writer Agent module structure updated');

      // Also check direct generateContextWithStats compact flag behavior
      expect(directCompactText).not.toContain('Legend: 🎯session');
    }, 15_000);

    it('bypasses cached SessionStart block in contextHandler when active feature branch mismatches checked-out branch', () => {
      const dataDir = mkdtempSync(join(tmpdir(), 'compact-cache-branch-'));
      tempDirs.push(dataDir);
      writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
        CLAUDE_MEM_CONTEXT_COMPACT: 'true',
        CLAUDE_MEM_WORKER_AUTOSTART: 'false',
        CLAUDE_MEM_CONTEXT_SHOW_TERMINAL_OUTPUT: 'false',
        CLAUDE_MEM_CONTEXT_SHOW_LAST_MESSAGE: 'false',
        CLAUDE_MEM_WELCOME_HINT_ENABLED: 'false',
        CLAUDE_MEM_MEMORY_INSTRUCTIONS_ENABLED: 'false',
      }));

      const repoDir = createTempRepo({ active: 'feature/branch-b' });
      tempDirs.push(repoDir);

      const childScript = `
        import express from 'express';
        import { execSync } from 'child_process';
        import { readFileSync } from 'fs';
        const pkgVersion = JSON.parse(readFileSync('./package.json', 'utf-8')).version;
        const app = express();
        let injectCalls = 0;
        app.get('/api/health', (_req, res) => res.json({ status: 'ok', initialized: true, mcpReady: true, version: pkgVersion }));
        app.get('/api/readiness', (_req, res) => res.json({ status: 'ready', mcpReady: true }));
        app.get('/api/ready', (_req, res) => {
          res.setHeader('Content-Type', 'text/event-stream');
          res.end('event: phase\\ndata: ' + JSON.stringify({ phase: 'ready', version: pkgVersion, pid: process.pid }) + '\\n\\n');
        });
        app.get('/api/context/inject', (_req, res) => {
          injectCalls++;
          res.send('LIVE_FRESH_BRANCH_CONTEXT');
        });
        const server = app.listen(0, '127.0.0.1');
        await new Promise(resolve => server.once('listening', resolve));
        const port = server.address().port;
        process.env.CLAUDE_MEM_WORKER_PORT = String(port);
        process.env.CLAUDE_MEM_WORKER_HOST = '127.0.0.1';

        const { getProjectContext } = await import('./src/utils/project-name.ts');
        const { contextCacheKeys, writeContextCache } = await import('./src/shared/context-cache.ts');
        const { contextHandler } = await import('./src/cli/handlers/context.ts');

        const repoDir = process.env.TEST_REPO_DIR;
        const projects = getProjectContext(repoDir).allProjects;
        const keys = contextCacheKeys(projects, 'claude', false, repoDir);

        writeContextCache(
          keys,
          '## Active feature: F#99 — Stale Branch (\x60feature/branch-a\x60, 2026-11-11)\\nSTALE_CACHED_BODY',
          Date.now(),
        );
        const onBranchB = await contextHandler.execute({ sessionId: 's-b', cwd: repoDir, platform: 'claude-code' });

        // Now checkout feature/branch-a so cache matches checked-out branch
        execSync('git checkout -b feature/branch-a', { cwd: repoDir, stdio: 'ignore' });
        const onBranchA = await contextHandler.execute({ sessionId: 's-a', cwd: repoDir, platform: 'claude-code' });

        server.closeAllConnections?.();
        await new Promise(resolve => server.close(resolve));
        console.log(JSON.stringify({
          injectCalls,
          ctxB: onBranchB.hookSpecificOutput?.additionalContext,
          ctxA: onBranchA.hookSpecificOutput?.additionalContext,
        }));
      `;

      const child = Bun.spawnSync([process.execPath, '-e', childScript], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          CLAUDE_MEM_DATA_DIR: dataDir,
          CLAUDE_MEM_MODES_DIR: join(process.cwd(), 'plugin/modes'),
          TEST_REPO_DIR: repoDir,
        },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 15_000,
      });
      if (child.exitCode !== 0) {
        throw new Error(`Child failed (${child.exitCode}): ${child.stderr.toString()}`);
      }
      const parsed = JSON.parse(child.stdout.toString().trim().split('\n').at(-1)!);
      expect(parsed.injectCalls).toBe(1);
      expect(parsed.ctxB).toContain('LIVE_FRESH_BRANCH_CONTEXT');
      expect(parsed.ctxB).not.toContain('STALE_CACHED_BODY');
      expect(parsed.ctxA).toContain('STALE_CACHED_BODY');
    }, 15_000);
  });
});
