/* Public front-end configuration — no secrets here. */
/* Leave empty to use the built-in keyless free model (Pollinations / GPT-6 Luna).
   Optionally paste a Cloudflare Workers AI proxy URL to use your own free-model worker. */
window.FREE_AI_PROXY_URL = '';

/* Multi-computer realtime sync (Supabase free tier).
   Fill both values after running supabase/setup.sql in your Supabase project.
   URL example: https://abcdefgh.supabase.co
   The anon key is a public client key (safe in front-end); access is guarded
   by table RLS policies in setup.sql. Leave empty to fall back to WorkBuddy Cloud. */
window.SUPABASE_URL = '';
window.SUPABASE_ANON_KEY = '';
