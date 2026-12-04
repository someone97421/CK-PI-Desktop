export const PLUGIN_REFERENCE_OFFER = "pi:plugin-reference-offer";
export const PLUGIN_REFERENCE_RESULT = "pi:plugin-reference-result";

export type PluginReferenceOffer = {
  requestId: string;
  expiresAt: number;
  pluginId: string;
  sessionId: string;
  references: ({ label: string; send: string } | { file: import("./types/composer.js").ComposerPastedFile })[];
};

export type PluginReferenceAnswer = { requestId: string } & (
  | { inserted: number }
  | { code: "SESSION_CHANGED" | "COMPOSER_UNAVAILABLE"; message: string }
);
