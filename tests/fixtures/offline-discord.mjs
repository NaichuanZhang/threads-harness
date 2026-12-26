// Loaded before src/index.ts: the bot "connects" without a network.
import discord from "discord.js";

discord.Client.prototype.login = async function (token) {
  Object.defineProperty(this.ws, "status", { value: 0 });
  setImmediate(() => this.emit("ready", this));
  return token;
};
