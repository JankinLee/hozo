import fs from 'node:fs';
import { type ModelMessage } from 'ai';
import { createInterface } from 'node:readline';
import { LocalTraceRecorder } from '../../src/trace/recorder.js';
import { SessionStore } from '../../src/session/store.js';
import { UsageTracker } from '../../src/usage/tracker.js';
import { agentLoop } from '../../src/agent/loop.js';
import { estimateMessageTokens } from '../../src/context/defense.js';
import { chunkDocument } from '../../src/rag/chunker.js';
import { embed } from '../../src/rag/embedder.js';
import type { CommandContext } from '../../src/commands/index.js';
import type { Runtime } from './bootstrap.js';

export async function runRepl(rt: Runtime): Promise<void> {
  const {
    config, usingMockModel, model, registry, memoryStore, vectorStore, embedFn,
    skillLoader, activeSkills, pluginManager, availablePlugins, hookPipeline,
    cronService, agentRegistry, builder, gateway, dispatch, makePromptCtx,
  } = rt;

  await rt.connectMCP();

  console.log('  加载插件...');
  for (const [name, def] of availablePlugins) {
    try {
      const tools = await pluginManager.load(def);
      console.log(`  ✓ ${name} — ${tools.length} 个工具`);
    } catch {
      console.log(`  ✗ ${name} — 加载失败`);
    }
  }

  console.log('  启动 Channel...');
  await gateway.startAll();

  cronService.load();
  cronService.setExecutor({
    runAgentPrompt: async (prompt, timeout) => {
      const cronMessages: ModelMessage[] = [{ role: 'user', content: prompt }];
      const system = builder.build(makePromptCtx());
      await agentLoop(model, registry, cronMessages, system);
      const lastMsg = cronMessages[cronMessages.length - 1];
      if (!lastMsg) return '(无输出)';
      if (typeof lastMsg.content === 'string') return lastMsg.content;
      if (Array.isArray(lastMsg.content)) {
        return lastMsg.content
          .filter((p: any) => p.type === 'text')
          .map((p: any) => p.text)
          .join('') || '(无输出)';
      }
      return String(lastMsg.content);
    },
    notify: (message) => {
      console.log(`\n${message}`);
    },
  });
  cronService.start();
  cronService.list();

  const store = new SessionStore('default');
  let messages: ModelMessage[] = [];
  const timestamps = new Map<number, number>();
  const tracker = new UsageTracker('.usage/today.jsonl');

  const rl = createInterface({ input: process.stdin, output: process.stdout });

  function ask() {
    rl.question('\nYou: ', async (input) => {
      const trimmed = input.trim();
      if (!trimmed || trimmed === 'exit') {
        console.log('Bye!');
        cronService.stop();
        await gateway.stopAll();
        await pluginManager.unloadAll();
        rl.close();
        return;
      }

      const ctx: CommandContext = {
        messages, timestamps, registry, builder, tracker,
        sessionStore: store, model, makePromptCtx, ask,
        memoryStore, vectorStore, contextWindow: config.model.contextWindow,
      };
      const handled = dispatch(trimmed, ctx);
      if (handled === 'async') return;
      if (handled) { ask(); return; }

      const userMsg: ModelMessage = { role: 'user', content: trimmed };
      messages.push(userMsg);
      timestamps.set(messages.length - 1, Date.now());
      store.append(userMsg);

      const currentSystem = builder.build(makePromptCtx());
      const beforeLen = messages.length;
      const trace = await LocalTraceRecorder.start({
        sessionId: config.session.id,
        model: model?.modelId || config.model.name,
      });
      try {
        await agentLoop(model, registry, messages, currentSystem, tracker, undefined, undefined, undefined, trace);
        await trace.finish('completed');
        console.log(`  [Trace] ${trace.filePath}`);
      } catch (error) {
        await trace.finish('failed', error);
        console.error(`  [Agent] ${error instanceof Error ? error.message : String(error)}`);
        ask();
        return;
      }

      const newMessages = messages.slice(beforeLen);
      const now = Date.now();
      for (let i = beforeLen; i < messages.length; i++) timestamps.set(i, now);
      store.appendAll(newMessages);

      console.log(`  [Token] ~${estimateMessageTokens(messages)} tokens`);
      ask();
    });
  }

  const role = registry.getRole();
  const toolCount = registry.getActiveTools().length;

  console.log('Hozo v1.0 (type "exit" to quit)');
  console.log(`  模型: ${usingMockModel
    ? 'Mock（未设置 API Key 或 provider=mock）'
    : `${config.model.name} (${config.model.provider}${config.model.provider === 'deepseek' ? `, effort=${config.model.reasoningEffort}` : ''})`}`);
  console.log('快捷命令：');
  console.log('  /agents           — 查看子 Agent 记录');
  console.log('  /cron             — 查看定时任务');
  console.log('  /role [角色]      — 查看/切换角色');
  console.log('');
  console.log(`  当前角色: ${role}，可用工具: ${toolCount} 个`);
  console.log(`  Sub-Agent: 最大深度 ${agentRegistry.getConfig().maxSpawnDepth}，最大并发 ${agentRegistry.getConfig().maxConcurrent}`);
  console.log('');
  console.log('  试试：');
  console.log('    帮我对比 Hono、Fastify 和 Express 的性能和生态');
  console.log('    /agents       — 查看子 Agent 执行记录');
  console.log('');

  if (fs.existsSync('docs')) {
    const files = fs.readdirSync('docs').filter(f => f.endsWith('.md'));
    if (files.length > 0) {
      console.log(`  发现 ${files.length} 个文档，自动导入知识库...`);
      for (const f of files) {
        const path = `docs/${f}`;
        const text = fs.readFileSync(path, 'utf-8');
        const chunks = chunkDocument(path, text);
        const embeddings = await embed(embedFn, chunks.map(c => c.text));
        vectorStore.addBatch(chunks.map((c, i) => ({ chunk: c, embedding: embeddings[i] })));
      }
      console.log(`  知识库就绪，共 ${vectorStore.size()} 个片段\n`);
    }
  }

  ask();
}
