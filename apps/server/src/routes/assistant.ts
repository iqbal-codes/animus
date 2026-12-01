import { ENV } from "../env.server";
import { createAssistantRoutes } from "../lib/assistant-routes";
import type { GeminiEnvConfig } from "../lib/gemini";
import { auth, flagEvaluator } from "../services";

function getGeminiConfig(): GeminiEnvConfig {
  return {
    nodeEnv: ENV.NODE_ENV,
    provider: ENV.GEMINI_PROVIDER,
    defaultModel: ENV.GEMINI_MODEL,
    configuredModels: ENV.GEMINI_MODELS,
    googleApiKey: ENV.GOOGLE_GENERATIVE_AI_API_KEY,
    vertexProject: ENV.GOOGLE_VERTEX_PROJECT,
    vertexLocation: ENV.GOOGLE_VERTEX_LOCATION,
    vertexApiKey: ENV.GOOGLE_VERTEX_API_KEY,
    googleApplicationCredentials: ENV.GOOGLE_APPLICATION_CREDENTIALS,
  };
}

export const assistant = createAssistantRoutes({
  getSession: (headers) => auth.api.getSession({ headers }),
  flagEvaluator,
  getGeminiConfig,
});
