// `/config set-project`, `/config clear-project` and the project in `/config show`:
// the folder the threads of a channel work in (sdk/project.ts).

import { ApplicationCommandOptionType, type ApplicationCommandSubCommandData, type ChatInputCommandInteraction } from "discord.js";
import { getChannelConfig, setChannelConfig } from "../db/index.js";
import { createLogger } from "../logging/logger.js";
import { checkProject, ownProjectDir, parseProjectDir, readProject, withProject, type Project } from "../sdk/project.js";
import { hasConversation } from "../sdk/conversations.js";
import { readWorkDir } from "../sdk/work-dir.js";

const log = createLogger("bot");

export const projectOptions: ApplicationCommandSubCommandData[] = [
  {
    name: "set-project",
    description: "Give this channel's threads one project folder to work in",
    type: ApplicationCommandOptionType.Subcommand,
    options: [
      {
        name: "path",
        description: "Full path of a folder on the bot's machine. Left out: the current one, or a new empty one",
        type: ApplicationCommandOptionType.String,
      },
      {
        name: "worktrees",
        description: "True: a git worktree for each thread. False: all threads in the folder itself",
        type: ApplicationCommandOptionType.Boolean,
      },
    ],
  },
  {
    name: "clear-project",
    description: "Give new threads here a folder of their own again",
    type: ApplicationCommandOptionType.Subcommand,
  },
];

const STAYS = "\n-# Threads that already have a conversation stay where they are. `/clear` in one moves it.";

const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The project as asked for. Without a path, what is not said stays as it is. */
function wantedProject(interaction: ChatInputCommandInteraction, channelId: string): Project {
  const current = readProject(getChannelConfig(channelId)?.settings);
  const typed = interaction.options.getString("path");
  const worktrees = interaction.options.getBoolean("worktrees");
  if (typed) return { dir: parseProjectDir(typed), worktrees: worktrees ?? false };
  return { dir: current?.dir ?? ownProjectDir(channelId), worktrees: worktrees ?? current?.worktrees ?? false };
}

export async function handleSetProject(interaction: ChatInputCommandInteraction, channelId: string): Promise<void> {
  // git can take longer than the 3 s Discord waits for an answer.
  await interaction.deferReply({ ephemeral: true });
  try {
    const project = wantedProject(interaction, channelId);
    await checkProject(project);
    setChannelConfig(channelId, {
      guildId: interaction.guildId ?? undefined,
      settings: withProject(getChannelConfig(channelId)?.settings, project),
    });
    const what = project.worktrees
      ? `each get a git worktree of \`${project.dir}\`, on a branch of their own`
      : `all work in the same folder: \`${project.dir}\``;
    await interaction.editReply(`New threads in <#${channelId}> now ${what}.${STAYS}`);
    log.info("Channel project set", { channelId, ...project });
  } catch (err) {
    await interaction.editReply(`Nothing changed. ${reason(err)}`);
  }
}

export async function handleClearProject(interaction: ChatInputCommandInteraction, channelId: string): Promise<void> {
  const settings = getChannelConfig(channelId)?.settings;
  if (!readProject(settings)) {
    await interaction.reply({ content: `<#${channelId}> has no project folder.`, ephemeral: true });
    return;
  }
  setChannelConfig(channelId, { settings: withProject(settings, undefined) });
  await interaction.reply({
    content: `New threads in <#${channelId}> now each work in their own folder. The project's files stay where they are.${STAYS}`,
    ephemeral: true,
  });
  log.info("Channel project cleared", { channelId });
}

/** For `/config show`. In a thread that has started: where that one works. */
export function describeProject(channelId: string, settingsChannelId: string): string {
  const settings = getChannelConfig(channelId)?.settings;
  const work = readWorkDir(settings);
  if (work) {
    return work.worktree
      ? `\`${work.dir}\`\nA git worktree of \`${work.worktree.repo}\``
      : `\`${work.dir}\`\nShared by the threads of this channel`;
  }
  const project = readProject(getChannelConfig(settingsChannelId)?.settings);
  if (!project || hasConversation(settings)) return "_Not set_: each thread works in its own folder";
  return `\`${project.dir}\`\nNew threads ${project.worktrees ? "each get a git worktree of it" : "all work in it"}`;
}
