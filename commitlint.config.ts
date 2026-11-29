import type { UserConfig } from "@commitlint/types";
import { RuleConfigSeverity } from "@commitlint/types";

enum RuleApplicable {
    Always = "always",
    Never = "never"
}

const config: UserConfig = {
    extends: ["@commitlint/config-conventional"],
    ignores: [(message) => /wip/i.test(message)],
    rules: {
        // disable subject-case check, as we frequently start with jira ticket names, like ABC-123
        "subject-case": [RuleConfigSeverity.Disabled, RuleApplicable.Never, []],
        "scope-enum": [
            RuleConfigSeverity.Error,
            RuleApplicable.Always,
            [
                // for generic project setup, etc.
                "general",
                "release",
                "ci",
                "security", // CVE scanning, credential/secret handling, TLS — cross-cutting
                "test", // test-only changes (fixture/assertion fixes, flakes) that cut across sub-projects
                // type of sub-project
                "upload",
                "download",
                "docs"
            ]
        ]
    }
};

export default config;
