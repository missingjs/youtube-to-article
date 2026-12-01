// 固定目录；实际权限与可用性需要在目标账号下验证，不自动回退型号。
export const geminiModels = [
  'gemini-3.1-flash-lite', 'gemini-3.5-flash', 'gemini-3.5-flash-lite',
  'gemini-3.6-flash', 'gemini-3.7-flash', 'gemini-3.8-flash',
] as const;
export const defaultGeminiModel = 'gemini-3.5-flash-lite';
export const articlePromptVersion = 'article-v1';
export const summaryPromptVersion = 'summary-v1';
