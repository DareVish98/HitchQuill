// Imported first by the entry point, so it runs before any module reads the
// environment: deployments written with Tandem's variable names keep working.
import { adoptLegacyEnv } from "@hitchquill/core/legacy";

adoptLegacyEnv();
