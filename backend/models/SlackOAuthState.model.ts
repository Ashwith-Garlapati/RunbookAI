import mongoose, { Schema } from "mongoose";

/**
 * Short-lived, single-use records used to bind Slack OAuth to an authenticated
 * RunbookAI workspace setup request. The same collection stores the launch
 * token and the opaque OAuth state token.
 */
export type SlackOAuthStateKind = "install_launch" | "oauth_state";

export interface ISlackOAuthState {
  token: string;
  kind: SlackOAuthStateKind;
  workspaceId?: string;
  initiatedByUserId?: string;
  expectedSlackTeamId?: string;
  installOptions?: Record<string, unknown>;
  expiresAt: Date;
}

const SlackOAuthStateSchema = new Schema<ISlackOAuthState>(
  {
    token: { type: String, required: true, unique: true, trim: true },
    kind: {
      type: String,
      enum: ["install_launch", "oauth_state"],
      required: true,
    },
    workspaceId: { type: String, trim: true },
    initiatedByUserId: { type: String, trim: true },
    expectedSlackTeamId: { type: String, trim: true },
    installOptions: { type: Schema.Types.Mixed },
    expiresAt: { type: Date, required: true },
  },
  {
    versionKey: false,
  },
);

SlackOAuthStateSchema.index(
  { expiresAt: 1 },
  { expireAfterSeconds: 0, name: "ttl_slack_oauth_state" },
);

export const SlackOAuthStateModel = mongoose.model<ISlackOAuthState>(
  "SlackOAuthState",
  SlackOAuthStateSchema,
);
