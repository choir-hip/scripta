// Facade for the code module: repo discovery and the reviewed, approval-gated
// pull-request flow used by chat's coding orchestration (Mission 22 E2).

export {
  listCodeRepositories,
  resolveCodeRepository,
  runCodeCommand,
  type CodeReposDeps,
  type CodeRepository,
  type CodeRunner,
} from "./code.repos";
export {
  codePullRequestApprovalItem,
  executeApprovedCodePullRequest,
  inspectCodeRepository,
  proposeCodePullRequest,
  type CodeChangeDeps,
  type CodePullRequestPlan,
  type ProposeCodePullRequestResult,
} from "./code.pullRequest";
