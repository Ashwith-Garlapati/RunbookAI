import mongoose, { Schema, Document } from "mongoose";

export interface ISlackUserWorkspaceMembership extends Document {
    supabaseUserId: string;
    slackUserId: string;
    teamId: string;
    teamName?: string;
    email: string;
    slackUserActive: boolean;
    verifiedAt: Date;
    lastRevalidatedAt: Date;
}

const membershipSchema = new Schema<ISlackUserWorkspaceMembership>({
    supabaseUserId: {
        type: String,
        required: true,
    },
    slackUserId: {
        type: String,
        required: true,
    },
    teamId: {
        type: String,
        required: true,
    },
    teamName: {
        type: String,
    },
    email: {
        type: String,
        required: true,
    },
    slackUserActive: {
        type: Boolean,
        required: true,
        default: true,
    },
    verifiedAt: {
        type: Date,
        required: true,
        default: Date.now,
    },
    lastRevalidatedAt: {
        type: Date,
        required: true,
        default: Date.now,
    },
});

// Composite unique index: one membership per Supabase user per Slack workspace
membershipSchema.index(
    { supabaseUserId: 1, teamId: 1 },
    { unique: true, name: "uq_supabase_slack_workspace" }
);

// Index for revalidation queries
membershipSchema.index({ lastRevalidatedAt: 1 });

// Index for email-based lookups
membershipSchema.index({ email: 1, teamId: 1 });

const SlackUserWorkspaceMembershipModel = mongoose.model<ISlackUserWorkspaceMembership>(
    "SlackUserWorkspaceMembership",
    membershipSchema
);

export default SlackUserWorkspaceMembershipModel;
// ISlackUserWorkspaceMembership is exported as a type via the interface declaration above