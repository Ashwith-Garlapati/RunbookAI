function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character] ?? character);
}

export interface WorkspaceInvitationEmailInput {
  to: string;
  workspaceName: string;
  role: "admin" | "member";
  invitationUrl: string;
}

export async function sendWorkspaceInvitationEmail(
  input: WorkspaceInvitationEmailInput,
): Promise<boolean> {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.INVITATION_FROM_EMAIL;
  if (!apiKey || !from) return false;

  const roleLabel = input.role === "admin" ? "Admin" : "Member";
  const workspaceName = escapeHtml(input.workspaceName);
  const url = escapeHtml(input.invitationUrl);

  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [input.to],
        subject: `You're invited to join ${input.workspaceName} on RunbookAI`,
        html: `
          <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#172033">
            <h1>You're invited to RunbookAI</h1>
            <p>You've been invited to join <strong>${workspaceName}</strong> as a <strong>${roleLabel}</strong>.</p>
            <p><a href="${url}" style="display:inline-block;padding:12px 18px;background:#2457d6;color:#fff;text-decoration:none;border-radius:6px">Accept invitation</a></p>
            <p>This invitation expires in 7 days. Sign in using the email address that received this message.</p>
            <p style="font-size:12px;color:#667085">If you weren't expecting this invitation, you can ignore this email.</p>
          </div>
        `,
        text: `You've been invited to join ${input.workspaceName} on RunbookAI as a ${roleLabel}. Accept the invitation: ${input.invitationUrl}. This invitation expires in 7 days.`,
      }),
    });

    if (!response.ok) {
      // Do not log the URL, recipient, or API response body. The invitation
      // remains pending and the workspace Owner can copy the one-time link.
      console.warn("Workspace invitation email delivery failed", { status: response.status });
      return false;
    }
    return true;
  } catch {
    console.warn("Workspace invitation email delivery failed");
    return false;
  }
}
