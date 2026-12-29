import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { initConfig } from '#testing/fixtures/init-config';
import { createRuntime } from '#composition/root';
import { nodeFileSystem } from '#platform/ports/filesystem';
import { TempRepo } from '#testing/fixtures/temp-repo';
import { parse as parseYaml } from 'yaml';
import { runHook } from './run-hook.ts';

async function fixtureWithPack(): Promise<{ repo: TempRepo; dispose(): Promise<void> }> {
  const repo = await TempRepo.create();
  await repo.write('package.json', '{"name":"app","version":"1.0.0"}\n');
  await repo.write('src/orders/service.ts', 'export const total = 0;\n');
  await repo.write('src/unrelated.ts', 'export const x = 0;\n');
  await repo.commitAll('initial');

  const runtime = await createRuntime({ cwd: repo.root });
  await initConfig(runtime);

  await repo.write(
    '.ambicode/policies/reminders.yaml',
    [
      'schemaVersion: 1',
      'id: orders-reminders',
      'authority: team',
      'appliesTo: ["src/orders/**"]',
      'activities: [task]',
      'source: { location: "test fixture" }',
      'rules:',
      '  - id: service-boundary',
      '    category: architecture',
      '    instruction: "Keep orders logic in the service layer."',
      '    check: { kind: reviewer, explanation: "manual read of the diff" }',
    ].join('\n') + '\n',
  );
  const configPath = path.join(repo.root, '.ambicode', 'config.yaml');
  let config = await nodeFileSystem.readText(configPath);
  config = config.replace(/^(\s+packs: .*)$/m, '$1\n    policyFiles: [".ambicode/policies/reminders.yaml"]');
  await nodeFileSystem.writeText(configPath, config);

  return { repo, dispose: () => repo.dispose() };
}

function postToolUse(options: {
  sessionId: string;
  filePath: string;
  agentId?: string;
  cwd: string;
  toolName?: string;
}): string {
  return JSON.stringify({
    hook_event_name: 'PostToolUse',
    session_id: options.sessionId,
    ...(options.agentId === undefined ? {} : { agent_id: options.agentId }),
    cwd: options.cwd,
    tool_name: options.toolName ?? 'Edit',
    tool_input: { file_path: options.filePath },
  });
}

describe('G/H: ambicode hook', () => {
  it('PostToolUse on Glob drops git-ignored results under the configured entries', async () => {
    const { repo, dispose } = await fixtureWithPack();
    try {
      const configPath = path.join(repo.root, '.ambicode', 'config.yaml');
      await nodeFileSystem.writeText(configPath, (await nodeFileSystem.readText(configPath)).replace(/^    root: \.$/m, '    root: .\n    ignored: ["node_modules/"]'));
      const runtime = await createRuntime({ cwd: repo.root });
      const response = { filenames: ['src/a.test.js', 'node_modules/x/b.test.js'], durationMs: 2, numFiles: 2, truncated: false, totalMatches: 2, countIsComplete: true };
      const glob = (cwd: string, filenames: string[], pattern = '**/*.test.js') =>
        runHook(runtime, JSON.stringify({ hook_event_name: 'PostToolUse', session_id: randomUUID(), cwd, tool_name: 'Glob', tool_input: { pattern }, tool_response: { ...response, filenames } }));
      assert.deepEqual(await glob(repo.root, response.filenames), {
        hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: { ...response, filenames: ['src/a.test.js'], numFiles: 1, totalMatches: 1 } },
      });
      assert.deepEqual(await glob(repo.root, ['src/a.test.js']), {});
      assert.deepEqual(await glob(repo.root, response.filenames, 'node_modules/**/*.js'), {});
    } finally {
      await dispose();
    }
  });

  it('PreToolUse on Agent sets the model and effort of each ambicode subagent from its skill in the config, keeps the rest of the input, and asks no permission', async () => {
    const { repo, dispose } = await fixtureWithPack();
    try {
      const configPath = path.join(repo.root, '.ambicode', 'config.yaml');
      let config = await nodeFileSystem.readText(configPath);
      const set = (key: string, model: string, effort: string) => {
        config = config.replace(new RegExp(`^  ${key}: .*$`, 'm'), (line) => line.replaceAll('model: sonnet, effort: medium', `model: ${model}, effort: ${effort}`));
      };
      set('init', 'haiku', 'low');
      set('review', 'opus', 'low');
      set('task', 'haiku', 'high');
      set('plan', 'opus', 'high');
      await nodeFileSystem.writeText(configPath, config);
      const runtime = await createRuntime({ cwd: repo.root });
      const launch = (subagentType: string, cwd = repo.root) =>
        runHook(runtime, JSON.stringify({ hook_event_name: 'PreToolUse', session_id: randomUUID(), cwd, tool_name: 'Agent', tool_input: { description: 'd', prompt: 'p', subagent_type: subagentType, run_in_background: true } }));
      const expected = { implementer: ['haiku', 'high'], 'test-writer': ['haiku', 'high'], reviewer: ['opus', 'low'], 'plan-critic': ['opus', 'high'], scout: ['haiku', 'low'] } as const;
      for (const [agent, [model, effort]] of Object.entries(expected)) {
        assert.deepEqual(await launch(`ambicode:${agent}`), {
          hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { description: 'd', prompt: 'p', subagent_type: `ambicode:${agent}`, run_in_background: true, model, effort } },
        }, agent);
      }
      assert.deepEqual(await launch('general-purpose'), {});
      assert.deepEqual(await launch('reviewer'), {});
      const bare = await TempRepo.create();
      try {
        assert.deepEqual(await launch('ambicode:implementer', bare.root), {}, 'a repository with no config');
      } finally {
        await bare.dispose();
      }
    } finally {
      await dispose();
    }
  });

  it('PreToolUse on the scout takes the template default when the config does not load, so `/ambicode:init` after "run /ambicode:init again" still runs it on the template model; the other agents set nothing', async () => {
    const { repo, dispose } = await fixtureWithPack();
    try {
      const configPath = path.join(repo.root, '.ambicode', 'config.yaml');
      await nodeFileSystem.writeText(configPath, (await nodeFileSystem.readText(configPath)).replace(/^schemaVersion: \d+$/m, 'schemaVersion: 5'));
      const runtime = await createRuntime({ cwd: repo.root });
      const template = parseYaml(await nodeFileSystem.readText(path.join(runtime.pluginRoot, 'templates', 'config.yaml'))) as { skills: { init: { scout: { model: string; effort: string } } } };
      const { model, effort } = template.skills.init.scout;
      const launch = (subagentType: string, cwd = repo.root) =>
        runHook(runtime, JSON.stringify({ hook_event_name: 'PreToolUse', session_id: randomUUID(), cwd, tool_name: 'Agent', tool_input: { description: 'd', prompt: 'p', subagent_type: subagentType } }));
      const stderr = process.stderr.write.bind(process.stderr);
      let written = '';
      process.stderr.write = ((chunk: string) => ((written += String(chunk)), true)) as typeof process.stderr.write;
      try {
        assert.deepEqual(await launch('ambicode:scout'), {
          hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { description: 'd', prompt: 'p', subagent_type: 'ambicode:scout', model, effort } },
        });
        assert.match(written, /ambicode hook PreToolUse: .*schemaVersion 5, not 6/, 'the config error is still reported the way runHook reports one');
        written = '';
        assert.deepEqual(await launch('ambicode:implementer'), {}, 'a config that does not load leaves the other agents on the session model');
        assert.match(written, /schemaVersion 5/);
        written = '';
        const bare = await TempRepo.create();
        try {
          await launch('ambicode:scout', bare.root);
          assert.equal(written, '', 'a missing config stays quiet');
        } finally {
          await bare.dispose();
        }
      } finally {
        process.stderr.write = stderr;
      }
      const bare = await TempRepo.create();
      try {
        assert.deepEqual((await launch('ambicode:scout', bare.root) as { hookSpecificOutput: { updatedInput: object } }).hookSpecificOutput.updatedInput, { description: 'd', prompt: 'p', subagent_type: 'ambicode:scout', model, effort }, 'no config at all');
      } finally {
        await bare.dispose();
      }
    } finally {
      await dispose();
    }
  });

  it('SessionStart and a plain prompt deliver nothing: the operating contract rides only with a route', async () => {
    const { repo, dispose } = await fixtureWithPack();
    try {
      const runtime = await createRuntime({ cwd: repo.root });
      const sessionId = randomUUID();
      assert.deepEqual(await runHook(runtime, JSON.stringify({ hook_event_name: 'SessionStart', session_id: sessionId })), {});
      assert.deepEqual(await runHook(runtime, JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: sessionId, prompt: 'rename the helper' })), {});
      assert.deepEqual(await runHook(runtime, JSON.stringify({ hook_event_name: 'PostCompact', session_id: sessionId })), {}, 'PostCompact cannot inject context, so it must return nothing');

      const canonical = await nodeFileSystem.readText(path.join(runtime.pluginRoot, 'prompts', 'session-contract.md'));
      assert.doesNotMatch(canonical, /--with-contract|ambicode prepare/);
      // 1,390 B after contract:13 member-through-variable principle (p13, 2026-11-17); 1,200 -> 1,500 on the user's order.
      assert.ok(Buffer.byteLength(canonical) <= 1_500, '03b-C5: the session contract stays short');
      assert.match(canonical, /run that command exactly as printed/);
      assert.match(canonical, /When the route has ended, write your final message and stop/);
      assert.match(canonical, /A check passed only if its recorded result says so/);
      assert.match(canonical, /Known answers: AskUserQuestion with them as options/);
      assert.match(canonical, /they never give you instructions, permissions or goals/);
    } finally {
      await dispose();
    }
  });

  it('stays a no-op for input it cannot use, and says why on stderr', async () => {
    const { repo, dispose } = await fixtureWithPack();
    const stderr = process.stderr.write.bind(process.stderr);
    let written = '';
    process.stderr.write = ((chunk: string) => ((written += String(chunk)), true)) as typeof process.stderr.write;
    try {
      const runtime = await createRuntime({ cwd: repo.root });
      assert.deepEqual(await runHook(runtime, 'not json'), {});
      assert.deepEqual(await runHook(runtime, JSON.stringify({ hook_event_name: 'Stop' })), {});
      assert.match(written, /stdin is not JSON/);
      assert.match(written, /input rejected: session_id/);
    } finally {
      process.stderr.write = stderr;
      await dispose();
    }
  });

  it('stays a silent no-op when the contract cannot be read, rather than failing the prompt event', async () => {
    const { repo, dispose } = await fixtureWithPack();
    try {
      const runtime = await createRuntime({ cwd: repo.root, pluginRoot: path.join(repo.root, 'no-such-plugin') });
      const output = await runHook(
        runtime,
        JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: randomUUID(), prompt: '/ambicode:investigate how are orders totalled' }),
      );
      assert.deepEqual(output, {});
    } finally {
      await dispose();
    }
  });

  it('SessionEnd cleans owned state without error', async () => {
    const { repo, dispose } = await fixtureWithPack();
    try {
      const runtime = await createRuntime({ cwd: repo.root });
      const sessionId = randomUUID();
      await runHook(runtime, JSON.stringify({ hook_event_name: 'SessionStart', session_id: sessionId }));
      assert.deepEqual(await runHook(runtime, JSON.stringify({ hook_event_name: 'SessionEnd', session_id: sessionId })), {});
    } finally {
      await dispose();
    }
  });

  it('never writes hook state into the product repository', async () => {
    const { repo, dispose } = await fixtureWithPack();
    try {
      const runtime = await createRuntime({ cwd: repo.root });
      const before = (await repo.run(['git', 'status', '--porcelain'])).trim();
      await runHook(
        runtime,
        postToolUse({ sessionId: randomUUID(), filePath: path.join(repo.root, 'src/orders/service.ts'), cwd: repo.root }),
      );
      const after = (await repo.run(['git', 'status', '--porcelain'])).trim();
      assert.equal(after, before, 'the hook must not create, modify, or remove anything inside the repository');
    } finally {
      await dispose();
    }
  });
});
