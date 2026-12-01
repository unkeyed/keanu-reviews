import { describe, expect, it } from "vitest";
import { ConfigError, ConfigSchema, SECRET_KEYS, loadConfig } from "./env.ts";

const validEnv = (): NodeJS.ProcessEnv => ({
  GITHUB_APP_ID: "123456",
  GITHUB_APP_PRIVATE_KEY: "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----",
  GITHUB_WEBHOOK_SECRET: "whsec_test_secret",
  GITHUB_INSTALLATION_ID: "42",
  GITHUB_OAUTH_CLIENT_ID: "Iv1.client-id",
  GITHUB_OAUTH_CLIENT_SECRET: "github_oauth_client_secret",
  OAUTH_STATE_SECRET: "oauth_state_secret_with_at_least_32_bytes",
  PUBLIC_URL: "https://bot.example.com/",
  SLACK_BOT_TOKEN: "xoxb-test-token",
  SLACK_SIGNING_SECRET: "slack_signing_secret",
  SLACK_TEAM_ID: "T123",
  DATABASE_URL: "postgres://user:pass@localhost:5432/db",
});

describe("loadConfig", () => {
  it("loads and validates when all required env vars are present", () => {
    const cfg = loadConfig(validEnv());
    expect(cfg.GITHUB_APP_ID).toBe("123456");
    expect(cfg.GITHUB_INSTALLATION_ID).toBe("42");
    expect(cfg.PUBLIC_URL).toBe("https://bot.example.com");
    expect(cfg.PORT).toBe(3000);
    expect(cfg.REMINDER_HOURS).toBe(12);
    expect(cfg.REMINDER_SUPPRESS_APPROVALS).toBe(1);
    expect(cfg.THREAD_COMMENTS).toBe(true);
  });

  it("parses REMINDER_SUPPRESS_APPROVALS and rejects a non-positive value", () => {
    expect(
      loadConfig({ ...validEnv(), REMINDER_SUPPRESS_APPROVALS: "3" }).REMINDER_SUPPRESS_APPROVALS,
    ).toBe(3);
    expect(() => loadConfig({ ...validEnv(), REMINDER_SUPPRESS_APPROVALS: "0" })).toThrowError(
      /REMINDER_SUPPRESS_APPROVALS/,
    );
  });

  it("runs four jobs at once by default and takes WORKER_CONCURRENCY as a positive integer", () => {
    expect(loadConfig(validEnv()).WORKER_CONCURRENCY).toBe(4);
    expect(loadConfig({ ...validEnv(), WORKER_CONCURRENCY: "1" }).WORKER_CONCURRENCY).toBe(1);
    for (const bad of ["0", "-2", "1.5", "many"]) {
      expect(() => loadConfig({ ...validEnv(), WORKER_CONCURRENCY: bad })).toThrowError(
        /WORKER_CONCURRENCY/,
      );
    }
  });

  it("parses THREAD_COMMENTS as a boolean and lets it be disabled", () => {
    expect(loadConfig({ ...validEnv(), THREAD_COMMENTS: "false" }).THREAD_COMMENTS).toBe(false);
    expect(loadConfig({ ...validEnv(), THREAD_COMMENTS: "true" }).THREAD_COMMENTS).toBe(true);
  });

  it("fails fast naming a missing required variable", () => {
    const env = validEnv();
    env.SLACK_BOT_TOKEN = undefined;
    expect(() => loadConfig(env)).toThrowError(ConfigError);
    try {
      loadConfig(env);
    } catch (err) {
      expect((err as ConfigError).message).toContain("SLACK_BOT_TOKEN");
    }
  });

  it("rejects a non-numeric installation id", () => {
    const env = validEnv();
    env.GITHUB_INSTALLATION_ID = "not-a-number";
    expect(() => loadConfig(env)).toThrowError(ConfigError);
  });

  it("rejects multiple GitHub installations for the single-installation release", () => {
    const env = validEnv();
    env.GITHUB_INSTALLATION_ID = "42,43";
    expect(() => loadConfig(env)).toThrowError(/single GitHub installation/i);
  });

  it("rejects an invalid DATABASE_URL", () => {
    const env = validEnv();
    env.DATABASE_URL = "not-a-url";
    expect(() => loadConfig(env)).toThrowError(/DATABASE_URL/);
  });

  it("enumerates every secret key so the logger can redact them", () => {
    const secretLike = Object.keys(ConfigSchema.shape).filter((key) =>
      /SECRET|TOKEN|PRIVATE_KEY|ENC_KEY|DATABASE_URL/.test(key),
    );
    expect(secretLike.length).toBeGreaterThan(0);
    expect(secretLike.filter((key) => !(SECRET_KEYS as readonly string[]).includes(key))).toEqual(
      [],
    );
  });

  const ENC_KEY = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

  it("leaves quiet archiving disabled when none of its vars are set", () => {
    const cfg = loadConfig(validEnv());
    expect(cfg.SLACK_OAUTH_CLIENT_ID).toBeUndefined();
    expect(cfg.SLACK_USER_TOKEN_ENC_KEY).toBeUndefined();
  });

  it("enables quiet archiving when all three vars are set", () => {
    const cfg = loadConfig({
      ...validEnv(),
      SLACK_OAUTH_CLIENT_ID: "1234.5678",
      SLACK_OAUTH_CLIENT_SECRET: "slack-oauth-secret",
      SLACK_USER_TOKEN_ENC_KEY: ENC_KEY,
    });
    expect(cfg.SLACK_OAUTH_CLIENT_ID).toBe("1234.5678");
  });

  it("rejects a partial quiet-archiving configuration naming the missing var", () => {
    const env = {
      ...validEnv(),
      SLACK_OAUTH_CLIENT_ID: "1234.5678",
      SLACK_OAUTH_CLIENT_SECRET: "slack-oauth-secret",
    };
    expect(() => loadConfig(env)).toThrowError(/SLACK_USER_TOKEN_ENC_KEY/);
  });

  it("rejects a token encryption key that is not 32 bytes", () => {
    const env = {
      ...validEnv(),
      SLACK_OAUTH_CLIENT_ID: "1234.5678",
      SLACK_OAUTH_CLIENT_SECRET: "slack-oauth-secret",
      SLACK_USER_TOKEN_ENC_KEY: "too-short",
    };
    expect(() => loadConfig(env)).toThrowError(/SLACK_USER_TOKEN_ENC_KEY/);
  });

  it.each([
    "ftp://bot.example.com",
    "http://bot.example.com",
    "https://user:password@bot.example.com",
    "https://bot.example.com/base-path",
    "https://bot.example.com/?query=not-allowed",
  ])("rejects a PUBLIC_URL that is not an HTTP(S) origin: %s", (publicUrl) => {
    const env = validEnv();
    env.PUBLIC_URL = publicUrl;
    expect(() => loadConfig(env)).toThrowError(/PUBLIC_URL/);
  });

  it.each(["http://localhost:3000/", "http://127.0.0.1:3000/", "http://[::1]:3000/"])(
    "allows an HTTP loopback origin for local development: %s",
    (publicUrl) => {
      const env = validEnv();
      env.PUBLIC_URL = publicUrl;
      expect(loadConfig(env).PUBLIC_URL).toBe(new URL(publicUrl).origin);
    },
  );

  it("parses ALLOWED_BOTS into a normalized set (default empty)", () => {
    expect([...loadConfig(validEnv()).ALLOWED_BOTS]).toEqual([]);
    const cfg = loadConfig({ ...validEnv(), ALLOWED_BOTS: "Pullfrog[bot], dependabot ,," });
    expect([...cfg.ALLOWED_BOTS].sort()).toEqual(["dependabot", "pullfrog"]);
  });

  it("parses PULLFROG_CROSS_REVIEW_REPOS into lowercase owner/repo names (default off)", () => {
    expect([...loadConfig(validEnv()).PULLFROG_CROSS_REVIEW_REPOS]).toEqual([]);
    const cfg = loadConfig({
      ...validEnv(),
      PULLFROG_CROSS_REVIEW_REPOS: " Unkeyed/Unkey, unkeyed/keanu-reviews ,,",
    });
    expect([...cfg.PULLFROG_CROSS_REVIEW_REPOS].sort()).toEqual([
      "unkeyed/keanu-reviews",
      "unkeyed/unkey",
    ]);
  });

  it.each(["unkey", "unkeyed/unkey/extra", "https://github.com/unkeyed/unkey"])(
    "rejects a PULLFROG_CROSS_REVIEW_REPOS entry that is not owner/repo: %s",
    (entry) => {
      const env = { ...validEnv(), PULLFROG_CROSS_REVIEW_REPOS: `unkeyed/unkey,${entry}` };
      expect(() => loadConfig(env)).toThrowError(/PULLFROG_CROSS_REVIEW_REPOS/);
    },
  );

  it("parses CI_COMMAND_REPOS into lowercase owner/repo names (default off)", () => {
    expect([...loadConfig(validEnv()).CI_COMMAND_REPOS]).toEqual([]);
    const cfg = loadConfig({ ...validEnv(), CI_COMMAND_REPOS: " Unkeyed/Unkey ," });
    expect([...cfg.CI_COMMAND_REPOS]).toEqual(["unkeyed/unkey"]);
    expect(() => loadConfig({ ...validEnv(), CI_COMMAND_REPOS: "unkey" })).toThrowError(
      /CI_COMMAND_REPOS/,
    );
  });

  it.each(["workspace-name", "E123", "T-123"])("rejects an invalid SLACK_TEAM_ID: %s", (teamId) => {
    const env = validEnv();
    env.SLACK_TEAM_ID = teamId;
    expect(() => loadConfig(env)).toThrowError(/SLACK_TEAM_ID/);
  });
});
