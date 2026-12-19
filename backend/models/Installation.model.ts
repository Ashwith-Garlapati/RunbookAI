import mongoose, { Schema, Document } from "mongoose";

export interface IInstallation extends Document {
    teamId: string;
    teamName: string;
    /** RunbookAI workspace this Slack team is linked to (MVP: one-to-one). */
    workspaceId?: string;
    botToken: string;
    botUserId: string;
    botId?: string;
    defaultCommanderId?: string;
    /** Legacy name for defaultCommanderId — still read, no longer written. */
    defaultLeadId?: string;
    githubOrgs: string[];
    installedAt: Date;
}

const installationSchema = new Schema<IInstallation>({
    teamId: {
        type: String,
        required: true,
        unique: true
    },
    teamName: {
        type: String,
    },
    workspaceId: {
        type: String,
        trim: true,
    },
    botToken: {
        type: String,
        required: true
    },
    botUserId: {
        type: String,
    },
    botId: {
        type: String,
    },
    defaultCommanderId: {
        type: String,
    },
    defaultLeadId: {
        type: String,
    },
    githubOrgs: {
        type: [String],
        default: []
    },
    installedAt: {
        type: Date,
        default: Date.now
    }
});

// A RunbookAI workspace can be linked to at most one Slack team. Legacy
// installations without workspaceId remain outside this partial unique index.
installationSchema.index(
    { workspaceId: 1 },
    {
        unique: true,
        partialFilterExpression: { workspaceId: { $type: "string" } },
        name: "uniq_installation_workspace_id",
    }
);

const InstallationModel = mongoose.model<IInstallation>("Installation", installationSchema);

export default InstallationModel;