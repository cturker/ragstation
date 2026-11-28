import type { AccessKey } from "../collections/types.js";

/**
 * The texts the access keys and snippets APIs return, written from the actual state (a key's settings, the server's
 * settings, the caller's choices), so every client shows the same, correct sentences and keeps none of its own.
 */

export type Notice = { code: string; message: string };

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** Whether an address only works on the server's own computer. */
export function isLocalAddress(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return LOCAL_HOSTS.has(host) || host.endsWith(".localhost");
  } catch {
    return false;
  }
}

/** Which web pages may use a key, in words. */
export function websitesSentence(allowedOrigins: string[]): string {
  if (allowedOrigins.includes("*")) return "Web pages on any website may use it, and so may a page opened as a file from a computer.";
  if (allowedOrigins.length === 0) return "No web page may use it (no website is allowed yet).";
  return `Web pages on ${allowedOrigins.join(", ")} may use it; pages on other websites are refused.`;
}

/**
 * Where a server-wide setting is changed. Admins look for it in the panel, but it applies to every tenant, so it is
 * set where the server runs (.env or the config file) and the panel only shows it (System health -> Settings).
 */
export function serverSettingHowTo(env: string, configPath: string): string {
  return `Set ${env} in the .env file next to docker-compose.yml and run docker compose up -d again, or set ${configPath} in config/rag.config.yaml and restart the server. It applies to the whole server, so it is set where the server runs, not in the admin panel; System health > Settings shows its current value.`;
}

/** What a key can do, and what to watch out for, from its settings and the server's. */
export function describeAccessKey(
  key: Pick<AccessKey, "allowedOrigins" | "maxRequestsPerMinute">,
  collectionName: string,
  serverLimit: number,
): { notes: string[]; warnings: Notice[] } {
  const effectiveLimit = key.maxRequestsPerMinute > 0 ? key.maxRequestsPerMinute : serverLimit;
  const notes = [
    `It reads only the collection "${collectionName}": its list entry, readiness, search (retrieve) and answers (query).`,
    websitesSentence(key.allowedOrigins),
    "Apps outside a browser (curl, Python, a server) can use it from anywhere: the website list only binds web pages.",
    effectiveLimit > 0
      ? `${effectiveLimit} requests per minute in total, shared by everyone who uses it${key.maxRequestsPerMinute > 0 ? "" : " (the server's limit; the key has none of its own)"}.`
      : "No request limit (neither the key nor the server has one).",
    "Deleting it stops it at once.",
  ];
  const warnings: Notice[] = [];
  if (key.allowedOrigins.includes("*")) {
    warnings.push({
      code: "ACCESS_KEY_ANY_WEBSITE",
      message: "Any website may use this key: whoever sees it in a page can put it on their own site. List the websites that will use it instead of *.",
    });
  }
  return { notes, warnings };
}

/** What every key of this server is subject to: shown once, above the keys. */
export function accessKeyServerWarnings(input: { adminAuthEnabled: boolean; requireAccessKey: boolean; keyCount: number }): Notice[] {
  const warnings: Notice[] = [];
  if (!input.adminAuthEnabled) {
    warnings.push({
      code: "ADMIN_AUTH_OFF",
      message: "Admin auth is off: anyone who can reach this server can create, read and delete access keys. Turn it on before other people can reach the server: set adminAuth.enabled: true with its users in config/rag.config.yaml (password hashes from npm run admin:hash-password; with Docker, put the file in ./config) and restart the server. It is set only in the config file, not in the admin panel or .env.",
    });
  }
  if (!input.requireAccessKey) {
    warnings.push({
      code: "ACCESS_KEY_NOT_REQUIRED",
      message: `This server also answers /v1/rag without a key: anyone who can reach it can read every collection with just an x-tenant-id header. Keys only stop web pages of other websites. Require a key (it needs admin auth) before the server is reachable from the internet. ${serverSettingHowTo("RAG_REQUIRE_ACCESS_KEY=true", "ragApi.requireAccessKey: true")}`,
    });
  }
  if (input.keyCount === 0) {
    warnings.push({
      code: "NO_ACCESS_KEYS",
      message: "This collection has no access key yet. Create one for each app or website that will use it.",
    });
  }
  return warnings;
}
