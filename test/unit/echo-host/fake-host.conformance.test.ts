import { runHostConformance } from "../../support/echo-host/conformance-suite.js";
import { FAKE_IDENTITY, FakeHost } from "../../support/echo-host/fake-host.js";

runHostConformance({
  name: "fake host",
  kind: "fake",
  expected: FAKE_IDENTITY,
  capabilities: { injectOutcomes: true },
  create: (options) => Promise.resolve(new FakeHost(options)),
});
