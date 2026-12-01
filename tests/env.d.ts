declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: import('cloudflare:test').D1Migration[];
      GEMINI_API_KEY: string;
      SUPADATA_API_KEY: string;
      GEMINI_MODEL: string;
    }
  }
}

export {};
