export interface SearchEntry {
  tabId: string;
  labelKey: string;
  subTabId?: string;
  contextKey?: string;
}

export const SEARCH_INDEX: SearchEntry[] = [
  // General
  { tabId: 'general', labelKey: 'settings.appearance.theme' },
  { tabId: 'general', labelKey: 'settings.appearance.language' },
  { tabId: 'general', labelKey: 'settings.general.logLevel' },
  { tabId: 'general', labelKey: 'settings.footer.title' },
  { tabId: 'general', labelKey: 'settings.general.advanced' },
  { tabId: 'general', labelKey: 'settings.general.databasePath' },
  { tabId: 'general', labelKey: 'settings.general.rateLimit' },

  // Models - Router sub-tab
  {
    tabId: 'models',
    subTabId: 'router',
    labelKey: 'settings.models.provider',
    contextKey: 'settings.models.subtabs.router',
  },
  {
    tabId: 'models',
    subTabId: 'router',
    labelKey: 'settings.models.model',
    contextKey: 'settings.models.subtabs.router',
  },
  {
    tabId: 'models',
    subTabId: 'router',
    labelKey: 'settings.models.apiKey',
    contextKey: 'settings.models.subtabs.router',
  },
  {
    tabId: 'models',
    subTabId: 'router',
    labelKey: 'settings.models.baseUrl',
    contextKey: 'settings.models.subtabs.router',
  },
  {
    tabId: 'models',
    subTabId: 'router',
    labelKey: 'settings.models.reasoningModel',
    contextKey: 'settings.models.subtabs.router',
  },
  {
    tabId: 'models',
    subTabId: 'router',
    labelKey: 'settings.models.defaultReasoningLevel',
    contextKey: 'settings.models.subtabs.router',
  },
  {
    tabId: 'models',
    subTabId: 'router',
    labelKey: 'settings.models.fallbackModels',
    contextKey: 'settings.models.subtabs.router',
  },

  // Models - Router sub-tab → auxiliary pane. 'auxiliary' is still a valid
  // deep link: ModelSettings maps it to router + its second pane.
  {
    tabId: 'models',
    subTabId: 'auxiliary',
    labelKey: 'settings.models.embeddingTitle',
    contextKey: 'settings.models.subtabs.auxiliary',
  },
  {
    tabId: 'models',
    subTabId: 'auxiliary',
    labelKey: 'settings.models.memoryAuxModels',
    contextKey: 'settings.models.subtabs.auxiliary',
  },

  // Models - Providers sub-tab
  {
    tabId: 'models',
    subTabId: 'providers',
    labelKey: 'settings.groups.subscriptions',
    contextKey: 'settings.models.subtabs.subscription',
  },
  {
    tabId: 'models',
    subTabId: 'providers',
    labelKey: 'settings.models.customProviders',
    contextKey: 'settings.models.subtabs.providers',
  },

  // Agents
  { tabId: 'agents', labelKey: 'settings.agents.title' },

  // Harness
  { tabId: 'harness', labelKey: 'settings.groups.harness' },
  { tabId: 'harness', labelKey: 'settings.harness.interactive.enabled' },
  { tabId: 'harness', labelKey: 'settings.harness.interactive.channels.title' },
  { tabId: 'harness', labelKey: 'settings.harness.interactive.trigger.title' },
  { tabId: 'harness', labelKey: 'settings.harness.interactive.approval.title' },
  { tabId: 'harness', labelKey: 'settings.harness.interactive.proposal.title' },

  // Channels
  { tabId: 'channels', labelKey: 'settings.channels.title' },
  { tabId: 'channels', labelKey: 'settings.channels.feishu' },
  { tabId: 'channels', labelKey: 'settings.channels.telegram' },
  { tabId: 'channels', labelKey: 'settings.channels.wechat' },
  { tabId: 'channels', labelKey: 'settings.channels.qq' },
  // The WebUI's own switches; they live in the channels tab's WebUI card.
  { tabId: 'channels', labelKey: 'settings.channels.showReasoning' },
  { tabId: 'channels', labelKey: 'settings.channels.expandWorkTrace' },
  { tabId: 'channels', labelKey: 'settings.channels.showToolCalls' },
  { tabId: 'channels', labelKey: 'settings.channels.showSkillCalls' },

  // Tools
  { tabId: 'tools', labelKey: 'settings.groups.toolsPolicy' },
  { tabId: 'tools', labelKey: 'settings.tools.title' },
  { tabId: 'tools', labelKey: 'settings.tools.maxToolCycles' },

  // Web Search
  { tabId: 'websearch', labelKey: 'settings.websearch.title' },

  // Voice (realtime dialogue)
  { tabId: 'voice', labelKey: 'settings.voice.title' },
  { tabId: 'voice', labelKey: 'settings.voice.tabs.general' },
  { tabId: 'voice', labelKey: 'settings.voice.tabs.stt' },
  { tabId: 'voice', labelKey: 'settings.voice.tabs.tts' },
  { tabId: 'voice', labelKey: 'settings.voice.tabs.vad' },
  { tabId: 'voice', labelKey: 'settings.voice.tabs.dialogue' },
  { tabId: 'voice', labelKey: 'settings.voice.tabs.output' },
  { tabId: 'voice', labelKey: 'settings.voice.tabs.advanced' },
  { tabId: 'voice', labelKey: 'settings.voice.groups.sttPrimary' },
  { tabId: 'voice', labelKey: 'settings.voice.groups.ttsPrimary' },
  { tabId: 'voice', labelKey: 'settings.voice.groups.vad' },
  { tabId: 'voice', labelKey: 'settings.voice.groups.turn' },
  { tabId: 'voice', labelKey: 'settings.voice.groups.isolation' },
  { tabId: 'voice', labelKey: 'settings.voice.groups.dialogue' },
  { tabId: 'voice', labelKey: 'settings.voice.groups.dialogueWriter' },
  { tabId: 'voice', labelKey: 'settings.voice.groups.dialogueNarration' },
  { tabId: 'voice', labelKey: 'settings.voice.groups.dialogueDigest' },
  { tabId: 'voice', labelKey: 'settings.voice.voiceprint.title' },
  { tabId: 'voice', labelKey: 'settings.voice.groups.filler' },
  { tabId: 'voice', labelKey: 'settings.voice.groups.rateLimit' },

  // Memory
  { tabId: 'memory', labelKey: 'settings.memory.title' },

  // Notes
  { tabId: 'notes', labelKey: 'settings.groups.notes' },
  { tabId: 'notes', labelKey: 'settings.notes.enabled' },
  { tabId: 'notes', labelKey: 'settings.notes.modelRef' },
  { tabId: 'notes', labelKey: 'settings.notes.includeTools' },
  { tabId: 'notes', labelKey: 'settings.notes.redact' },
  { tabId: 'notes', labelKey: 'settings.notes.bodyMaxChars' },
  { tabId: 'notes', labelKey: 'settings.notes.sessionRows' },
  { tabId: 'notes', labelKey: 'settings.notes.ballShow' },
  { tabId: 'notes', labelKey: 'settings.notes.logRetentionDays' },

  // Multimodal
  { tabId: 'multimodal', labelKey: 'settings.multimodal.title' },
  { tabId: 'multimodal', labelKey: 'settings.multimodal.image' },
  { tabId: 'multimodal', labelKey: 'settings.multimodal.imageGeneration' },
  { tabId: 'multimodal', labelKey: 'settings.multimodal.videoGeneration' },
  { tabId: 'multimodal', labelKey: 'settings.multimodal.stt' },

  // Computer Use
  { tabId: 'computer', labelKey: 'settings.computer.title' },

  // MCP
  { tabId: 'mcp', labelKey: 'settings.groups.mcp' },
  { tabId: 'mcp', labelKey: 'settings.mcp.title' },
  { tabId: 'mcp', labelKey: 'settings.mcp.addServer' },
  { tabId: 'mcp', labelKey: 'settings.mcp.installFromPreset' },
  { tabId: 'mcp', labelKey: 'settings.mcp.form.command' },
  { tabId: 'mcp', labelKey: 'settings.mcp.form.env' },
  { tabId: 'mcp', labelKey: 'settings.mcp.form.url' },
  { tabId: 'mcp', labelKey: 'settings.mcp.form.headers' },
  { tabId: 'mcp', labelKey: 'settings.mcp.form.exposure' },
  { tabId: 'mcp', labelKey: 'settings.mcp.form.oauth' },

  // Gateway
  { tabId: 'gateway', labelKey: 'settings.gateway.title' },

  // About
  { tabId: 'about', labelKey: 'settings.groups.about' },
];
