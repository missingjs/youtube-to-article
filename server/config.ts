import { defaultGeminiModel, geminiModels } from '../shared/model-options';
import { ServiceError } from './errors';

export type Bindings = Pick<Env, 'DB' | 'ASSETS'> & {
  GEMINI_API_KEY?: string;
  SUPADATA_API_KEY?: string;
  GEMINI_MODEL?: string;
  DEMO_PASSWORD?: string;
  GENERATION_ENABLED?: string;
  ARTICLE_RATE_LIMIT?: string;
  SUMMARY_RATE_LIMIT?: string;
  UNLOCK_RATE_LIMIT?: string;
  DAILY_ARTICLE_LIMIT?: string;
  DAILY_SUMMARY_LIMIT?: string;
};

export function resolveModel(explicit?: string, configured?: string): string {
  const model = explicit ?? configured ?? defaultGeminiModel;
  if (!geminiModels.some(value => value === model)) {
    throw new ServiceError(explicit ? '请选择列表中的模型。' : '默认模型配置无效，请联系部署者。', explicit ? 400 : 503);
  }
  return model;
}
