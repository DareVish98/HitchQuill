// Imported first by the entry point, so it runs before any module reads the
// environment: Tandem's names and home folder carry over to HitchQuill.
import { homedir } from "node:os";
import {
	adoptLegacyEnv,
	migrateLegacyStateFolder,
} from "@hitchquill/core/legacy";

adoptLegacyEnv();
migrateLegacyStateFolder(homedir());
