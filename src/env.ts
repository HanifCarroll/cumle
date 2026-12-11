export type Env = {
  DB: D1Database;
  ASSETS: Fetcher;
  MEDIA?: R2Bucket;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  DEV_ALLOW_INSECURE?: string;
};
export type AppEnv = { Bindings: Env };
