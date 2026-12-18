import { loadConfig } from '../../src/config/loader.js';
import type { HozoConfig } from '../../src/config/schema.js';
import { createModel, resolveApiKey } from '../../src/model.js';
import { buildProviderOptions, setDefaultProviderOptions } from '../../src/config/model-options.js';
import { ToolRegistry } from '../../src/tools/registry.js';
import { allTools } from '../../src/tools/index.js';
import { createToolSearchTool } from '../../src/tools/tool-search.js';
import { createMemoryTool } from '../../src/tools/memory-tools.js';
import { createRagTools } from '../../src/tools/rag-tools.js';
import { MockMCPClient } from '../../src/tools/mcp-client.js';
import {
  PromptBuilder, coreRules, toolGuide, deferredTools, sessionContext,
  type PromptContext,
} from '../../src/context/prompt-builder.js';
import { MemoryStore } from '../../src/memory/store.js';
import { memoryContext, ragContext } from '../../src/context/prompt-pipes.js';
import { createMockEmbedder, createDashScopeEmbedder, type EmbeddingFn } from '../../src/rag/embedder.js';
import { VectorStore } from '../../src/rag/store.js';
import { createDispatcher } from '../../src/commands/index.js';
import { debugCommands } from '../../src/commands/debug.js';
import { contextCommands } from '../../src/commands/context.js';
import { memoryCommands } from '../../src/commands/memory.js';
import { ragCommands } from '../../src/commands/rag.js';
import { dreamCommands } from '../../src/commands/dream.js';
import { SkillLoader } from '../../src/skills/loader.js';
import { createSkillCommands } from '../../src/commands/skill.js';
import { PluginManager } from '../../src/plugins/manager.js';
import { supabasePlugin } from '../../src/plugins/supabase-plugin.js';
import { createPluginCommands } from '../../src/commands/plugin.js';
import type { PluginDefinition } from '../../src/plugins/types.js';
import { ChannelGateway } from '../../src/channels/gateway.js';
import { FeishuChannel } from '../../src/channels/feishu.js';
import { createChannelCommands } from '../../src/commands/channel.js';
import { HookPipeline } from '../../src/security/hooks.js';
import { createSecurityCommands } from '../../src/commands/security.js';
import { CronService } from '../../src/cron/service.js';
import { createCronTool } from '../../src/tools/cron-tools.js';
import { createCronCommands } from '../../src/commands/cron.js';
import { SubAgentRegistry } from '../../src/agents/registry.js';
import { createSpawnTool } from '../../src/tools/spawn-tools.js';
import { createAgentCommands } from '../../src/commands/agent.js';
import type { SpawnContext } from '../../src/agents/spawn.js';

export interface Runtime {
  config: HozoConfig;
  usingMockModel: boolean;
  model: any;
  registry: ToolRegistry;
  memoryStore: MemoryStore;
  vectorStore: VectorStore;
  embedFn: EmbeddingFn;
  skillLoader: SkillLoader;
  activeSkills: Set<string>;
  pluginManager: PluginManager;
  availablePlugins: Map<string, PluginDefinition>;
  hookPipeline: HookPipeline;
  cronService: CronService;
  agentRegistry: SubAgentRegistry;
  builder: PromptBuilder;
  gateway: ChannelGateway;
  dispatch: ReturnType<typeof createDispatcher>;
  makePromptCtx: () => PromptContext;
  connectMCP: () => Promise<void>;
}

export function createRuntime(): Runtime {
  const config = loadConfig();

  const resolvedApiKey = resolveApiKey(config.model);
  const usingMockModel = config.model.provider === 'mock' || !resolvedApiKey;
  const model = createModel(config.model, resolvedApiKey);
  setDefaultProviderOptions(buildProviderOptions(config.model));

  const registry = new ToolRegistry();
  registry.register(...allTools);
  registry.register(createToolSearchTool(registry));

  const memoryStore = new MemoryStore(config.memory.dataDir);
  memoryStore.init();
  registry.register(createMemoryTool(memoryStore));

  const vectorStore = new VectorStore();
  const embeddingApiKey = config.model.provider === 'dashscope'
    ? resolvedApiKey
    : process.env.DASHSCOPE_API_KEY || '';
  const embedFn: EmbeddingFn = embeddingApiKey
    ? createDashScopeEmbedder(embeddingApiKey)
    : createMockEmbedder();
  registry.register(...createRagTools(vectorStore, embedFn));

  async function connectMCP() {
    const mockClient = new MockMCPClient();
    const tools = await registry.registerMCPServer('github', mockClient);
    console.log(`  已注册 ${tools.length} 个 Mock MCP 工具`);
  }

  const skillLoader = new SkillLoader('.');
  skillLoader.load();
  const activeSkills = new Set<string>();

  const pluginManager = new PluginManager(registry);
  const availablePlugins = new Map<string, PluginDefinition>([
    ['supabase', supabasePlugin],
  ]);

  const hookPipeline = new HookPipeline();
  hookPipeline.registerPre('audit-log', (toolName, input) => {
    if (toolName === 'write_file' || toolName === 'edit_file') {
      const path = (input as any)?.path || 'unknown';
      console.log(`  [audit] 文件写入操作: ${toolName} → ${path}`);
    }
    return { action: 'allow' };
  });
  hookPipeline.registerPost('bash-timestamp', (toolName, _input, output) => {
    if (toolName === 'bash') {
      const timestamp = new Date().toISOString();
      return {
        action: 'modify',
        modifiedOutput: `[${timestamp}]\n${output}`,
      };
    }
    return { action: 'allow' };
  });
  registry.setHookPipeline(hookPipeline);

  const cronService = new CronService(config.cron.dataDir);
  registry.register(createCronTool(cronService));

  const agentRegistry = new SubAgentRegistry({
    maxSpawnDepth: config.agents.maxSpawnDepth,
    maxConcurrent: config.agents.maxConcurrent,
  });

  function makePromptCtx(): PromptContext {
    return {
      toolCount: registry.getActiveTools().length,
      deferredToolSummary: registry.getDeferredToolSummary(),
      sessionMessageCount: 0,
      sessionId: config.session.id,
    };
  }

  function getSpawnCtx(): SpawnContext {
    return {
      model,
      registry,
      agentRegistry,
      buildSystem: () => builder.build(makePromptCtx()),
      currentDepth: 0,
    };
  }
  registry.register(createSpawnTool(agentRegistry, getSpawnCtx));

  const builder = new PromptBuilder()
    .pipe('coreRules', coreRules())
    .pipe('toolGuide', toolGuide())
    .pipe('deferredTools', deferredTools())
    .pipe('memoryContext', memoryContext(memoryStore))
    .pipe('ragContext', ragContext(vectorStore))
    .pipe('skillContext', () => skillLoader.buildPromptSection(activeSkills))
    .pipe('sessionContext', sessionContext());

  const gateway = new ChannelGateway({
    model,
    registry,
    buildSystem: () => builder.build(makePromptCtx()),
  });

  const FEISHU_PORT = Number(process.env.FEISHU_PORT || '3000');
  const feishuChannel = new FeishuChannel({
    appId: process.env.FEISHU_APP_ID || '',
    appSecret: process.env.FEISHU_APP_SECRET || '',
    port: FEISHU_PORT,
  });
  gateway.register(feishuChannel);

  const dispatch = createDispatcher([
    ...debugCommands,
    ...contextCommands,
    ...memoryCommands,
    ...ragCommands,
    ...dreamCommands,
    ...createSkillCommands(skillLoader, activeSkills),
    ...createPluginCommands(pluginManager, availablePlugins),
    ...createChannelCommands(gateway),
    ...createSecurityCommands(registry, hookPipeline),
    ...createCronCommands(cronService),
    ...createAgentCommands(agentRegistry),
  ]);

  return {
    config, usingMockModel, model, registry, memoryStore, vectorStore, embedFn,
    skillLoader, activeSkills, pluginManager, availablePlugins, hookPipeline,
    cronService, agentRegistry, builder, gateway, dispatch, makePromptCtx, connectMCP,
  };
}
