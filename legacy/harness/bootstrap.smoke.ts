import { createRuntime } from './bootstrap.js';

const rt = createRuntime();
console.log(JSON.stringify({
  session: rt.config.session.id,
  role: rt.registry.getRole(),
  tools: rt.registry.getActiveTools().length,
  plugins: rt.availablePlugins.size,
  cron: rt.cronService.list().length,
  agents: rt.agentRegistry.getConfig(),
}, null, 2));
