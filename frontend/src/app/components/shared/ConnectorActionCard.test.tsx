import { render, screen } from "@testing-library/react";
import type { ConnectorApprovalItem } from "@mike/contracts";
import { describe, expect, it } from "vitest";
import { ConnectorActionCard } from "./ConnectorActionCard";

const codeItem: ConnectorApprovalItem = {
  id: "approve-code",
  kind: "approval",
  connector_name: "Git repository (acme/scripta)",
  tool_name: "open_code_pull_request",
  title: "Open pull request in acme/scripta",
  arguments: {
    repository: "acme/scripta",
    branch: "mission-22-demo (base main)",
    pull_request: "Add the Mission 22 demo",
    files: "A\tbackend/src/demo.ts",
    diff: " backend/src/demo.ts | 1 +\n 1 file changed, 1 insertion(+)",
    description: "Adds the demo.",
  },
  binding: {
    type: "code_pr",
    repo_path: "/home/agent/repos/scripta",
    repo_slug: "acme/scripta",
    branch: "mission-22-demo",
    base: "main",
    head_sha: "abc123",
    diff_digest: "digest",
    title: "Add the Mission 22 demo",
    body: "Adds the demo.",
  },
};

describe("ConnectorActionCard code review", () => {
  it("shows the repository, branch, changed files, diff, and push warning for review", () => {
    render(<ConnectorActionCard item={codeItem} />);
    expect(screen.getByText("Open pull request in acme/scripta")).toBeInTheDocument();
    expect(screen.getByText("Git repository (acme/scripta)")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Approving pushes this feature branch to origin and opens a pull request. The base branch is never pushed directly.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Repository")).toBeInTheDocument();
    expect(screen.getByText("acme/scripta")).toBeInTheDocument();
    expect(screen.getByText("mission-22-demo (base main)")).toBeInTheDocument();
    expect(screen.getByText("Files changed")).toBeInTheDocument();
    expect(screen.getAllByText(/backend\/src\/demo\.ts/).length).toBeGreaterThan(0);
    expect(screen.getByText("Diff")).toBeInTheDocument();
    expect(screen.getByText(/1 file changed/)).toBeInTheDocument();
  });
});
