import { describe, expect, it } from "vitest";
import { kernelLauncherFor } from "../index";

// A guest's turn in a shared thread relies on this: without a workstation,
// kernels run as local processes only outside production
// (modules/chat/engine/streaming.ts).
describe("kernelLauncherFor without a workstation", () => {
  it("runs local kernels in development when a directory is set", () => {
    expect(kernelLauncherFor(null, { CODE_MODE_LOCAL_KERNEL_DIR: "/tmp/kernels", NODE_ENV: "development" })).not.toBeNull();
    expect(kernelLauncherFor(null, { CODE_MODE_LOCAL_KERNEL_DIR: "/tmp/kernels" })).not.toBeNull();
  });

  it("never runs local kernels in production, whatever is set", () => {
    expect(kernelLauncherFor(null, { CODE_MODE_LOCAL_KERNEL_DIR: "/tmp/kernels", NODE_ENV: "production" })).toBeNull();
  });

  it("has nowhere to run a kernel when no directory is set", () => {
    expect(kernelLauncherFor(null, { NODE_ENV: "development" })).toBeNull();
    expect(kernelLauncherFor(null, { CODE_MODE_LOCAL_KERNEL_DIR: "  ", NODE_ENV: "development" })).toBeNull();
  });
});
