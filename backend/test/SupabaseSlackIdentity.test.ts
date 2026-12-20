import { describe, expect, it } from "vitest";
import { getSupabaseSlackIdentity } from "../slack/supabaseSlackIdentity.js";

describe("getSupabaseSlackIdentity", () => {
  it("reads the Slack user ID from provider_id and team ID from identity_data", () => {
    expect(
      getSupabaseSlackIdentity({
        identities: [
          {
            provider: "slack_oidc",
            provider_id: "U123456",
            identity_data: {
              sub: "U123456",
              "https://slack.com/team_id": "T123456",
              "https://slack.com/team_name": "Acme",
            },
          },
        ],
      }),
    ).toEqual({
      teamId: "T123456",
      userId: "U123456",
      teamName: "Acme",
    });
  });

  it("supports the OIDC subject when provider_id is unavailable", () => {
    expect(
      getSupabaseSlackIdentity({
        identities: [
          {
            provider: "slack_oidc",
            identity_data: {
              sub: "U123456",
              "https://slack.com/team_id": "T123456",
            },
          },
        ],
      }),
    ).toEqual({
      teamId: "T123456",
      userId: "U123456",
      teamName: null,
    });
  });

  it("supports existing legacy Slack identity records", () => {
    expect(
      getSupabaseSlackIdentity({
        identities: [
          {
            provider: "slack",
            provider_id: "U123456",
            identity_data: { "https://slack.com/team_id": "T123456" },
          },
        ],
      }),
    ).toEqual({
      teamId: "T123456",
      userId: "U123456",
      teamName: null,
    });
  });

  it("does not treat an unrelated identity as Slack", () => {
    expect(
      getSupabaseSlackIdentity({
        identities: [
          {
            provider: "google",
            provider_id: "google-user",
            identity_data: {
              sub: "google-user",
              "https://slack.com/team_id": "T123456",
            },
          },
        ],
      }),
    ).toBeNull();
  });

  it("fails closed when the verified Slack team ID is missing", () => {
    expect(
      getSupabaseSlackIdentity({
        identities: [
          {
            provider: "slack_oidc",
            provider_id: "U123456",
            identity_data: { sub: "U123456" },
          },
        ],
      }),
    ).toBeNull();
  });

  it("fails closed when the Slack user ID is missing", () => {
    expect(
      getSupabaseSlackIdentity({
        identities: [
          {
            provider: "slack_oidc",
            identity_data: { "https://slack.com/team_id": "T123456" },
          },
        ],
      }),
    ).toBeNull();
  });
});
