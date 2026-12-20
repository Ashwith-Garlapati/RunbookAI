import { describe, expect, it } from "vitest";
import { getSupabaseSlackIdentity } from "../slack/supabaseSlackIdentity.js";

describe("getSupabaseSlackIdentity", () => {
  it("reads Slack provider_id and the nested team ID custom claim", () => {
    expect(
      getSupabaseSlackIdentity({
        identities: [
          {
            provider: "slack_oidc",
            identity_data: {
              sub: "U123456",
              provider_id: "U123456",
              custom_claims: {
                "https://slack.com/team_id": "T123456",
              },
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

  it("uses the OIDC subject when identity_data.provider_id is unavailable", () => {
    expect(
      getSupabaseSlackIdentity({
        identities: [
          {
            provider: "slack_oidc",
            identity_data: {
              sub: "U123456",
              custom_claims: {
                "https://slack.com/team_id": "T123456",
              },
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

  it("reads a team name when supplied in custom_claims", () => {
    expect(
      getSupabaseSlackIdentity({
        identities: [
          {
            provider: "slack_oidc",
            identity_data: {
              provider_id: "U123456",
              custom_claims: {
                "https://slack.com/team_id": "T123456",
                "https://slack.com/team_name": "Acme",
              },
            },
          },
        ],
      })?.teamName,
    ).toBe("Acme");
  });

  it("supports legacy flat custom claims", () => {
    expect(
      getSupabaseSlackIdentity({
        identities: [
          {
            provider: "slack",
            identity_data: {
              provider_id: "U123456",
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

  it("does not treat an unrelated identity as Slack", () => {
    expect(
      getSupabaseSlackIdentity({
        identities: [
          {
            provider: "google",
            identity_data: {
              sub: "google-user",
              custom_claims: {
                "https://slack.com/team_id": "T123456",
              },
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
            identity_data: {
              provider_id: "U123456",
              sub: "U123456",
            },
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
            identity_data: {
              custom_claims: {
                "https://slack.com/team_id": "T123456",
              },
            },
          },
        ],
      }),
    ).toBeNull();
  });
});
