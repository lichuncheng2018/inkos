import { expect, it } from "vitest";
import { currentExecutionAuthorRequest, recordExecutionEvidence, withExecutionEvidence, withoutExecutionAuthorRequest } from "../harness/execution-evidence.js";

it("hides the author's request from a step the host starts on its own and keeps the episode's evidence", () => {
  const events: string[] = [];
  withExecutionEvidence((type) => { events.push(type); }, () => {
    expect(currentExecutionAuthorRequest()).toBe("写下一章");
    withoutExecutionAuthorRequest(() => {
      expect(currentExecutionAuthorRequest()).toBeUndefined();
      recordExecutionEvidence("worker-result-invalid", { worker: "reviser" });
    });
    expect(currentExecutionAuthorRequest()).toBe("写下一章");
  }, undefined, undefined, "写下一章");
  expect(events).toEqual(["worker-result-invalid"]);
  expect(withoutExecutionAuthorRequest(() => "outside an episode")).toBe("outside an episode");
});
