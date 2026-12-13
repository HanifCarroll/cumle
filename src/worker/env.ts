// Cloudflare Worker bindings and optional configuration variables.
export type Env = {
  DB: D1Database;
  ASSETS: Fetcher;
  MEDIA?: R2Bucket;
  APP_HOST?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  DEV_ALLOW_INSECURE?: string;
  DEEPSEEK_API_KEY?: string;
  DEEPSEEK_MODEL?: string;
};
export type AppEnv = { Bindings: Env };
