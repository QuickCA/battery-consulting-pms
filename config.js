/* Public front-end configuration — no secrets here.
   everyone who opens the app URL uses the SAME shared dataset. */
window.SYNC_MODE = 'cloud';

/* publicConfig returned by the cloud-service environment for this app.
   publishableKey identifies the app only; the server enforces an exact
   Origin match. Safe to ship in a static front end. */
window.WORKBUDDY_CLOUD_CONFIG = {
  endpoint: 'https://battery-consulting-pms.app.workbuddy.host',
  oauthRelayBaseUrl: 'https://www.workbuddy.cn/v2/as/genie-baas/oauth',
  publishableKey: 'wbpk_2Mao2qvzeFC8nrTzOpeMoa_jMmVGyvUOn6sKutp7vbOLns7bRjlpQxC'
};

/* Optional custom AI proxy. Leave empty: the app uses the built-in keyless
   model on the WorkBuddy-hosted domain. */
window.FREE_AI_PROXY_URL = '';

/* Visible build version — shown next to the sync badge so every computer
   can be checked at a glance. Must match the ?v= tag in index.html. */
window.APP_VERSION = '20261201j';
