import { describe, expect, it } from "vitest";
import { buildTeamInvitationRedirect } from "../slack/workspaceOnboardingRedirect.js";

describe("buildTeamInvitationRedirect", () => {
  it("sends a successful workspace installation to team invitations", () => {
    expect(
      buildTeamInvitationRedirect("http://localhost:3000", "workspace-123"),
    ).toBe("http://localhost:3000/invite-team?workspaceId=workspace-123");
  });

  it("encodes workspace identifiers as a query parameter", () => {
    const redirect = new URL(
      buildTeamInvitationRedirect("https://runbook.example", "workspace/id"),
    );
    expect(redirect.pathname).toBe("/invite-team");
    expect(redirect.searchParams.get("workspaceId")).toBe("workspace/id");
  });

  it("rejects a blank workspace identifier", () => {
    expect(() =>
      buildTeamInvitationRedirect("http://localhost:3000", "  "),
    ).toThrow("workspaceId is required");
  });
});
