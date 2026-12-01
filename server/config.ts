import { defaultGeminiModel, geminiModels } from '../shared/model-options';
import { ServiceError } from './errors';

export type Bindings = Env & {
  GEMINI_API_KEY?: string;
  SUPADATA_API_KEY?: string;
  GEMINI_MODEL?: string;
};

export function resolveModel(explicit?: string, configured?: string): string {
  const model = explicit ?? configured ?? defaultGeminiModel;
  if (!geminiModels.some(value => value === model)) {
    throw new ServiceError(explicit ? '请选择列表中的模型。' : '默认模型配置无效，请联系部署者。', explicit ? 400 : 503);
  }
  return model;
}
