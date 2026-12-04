// Public surface for config and job files, in the agent's checkout (`../src/index.ts`) and in
// a client repo that installs the agent as a package (`artemis-agent`).
export { defineConfig, env, type ArtemisConfig, type ArtemisConfigInput } from "./config.ts";
export { defineJob, type JobContext, type JobDefinition, type PreResult } from "./job.ts";
// Helpers the shipped jobs use, so a client repo can copy any of them and change only the imports.
export { GitHubConnector } from "./connectors/github.ts";
export { productReposStatus, type ProductReposStatus } from "./connectors/repos.ts";
export { pollRepos, type NewChange } from "./triggers/poll.ts";
export { lastFullWeek, localDate } from "./util/dates.ts";
