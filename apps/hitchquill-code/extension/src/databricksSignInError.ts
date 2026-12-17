/** The daemon's wording for a Databricks sign-in that is missing or dead.
 * It says "sign-in expired"; older text said "sign in expired", and a first
 * run that has never signed in says to run "Sign in with Databricks". Kept free
 * of imports so any module (and its tests) can use it. */
export const DATABRICKS_SIGN_IN_ERROR =
	/databricks cli authentication failed|sign[- ]in (?:required|expired)|sign in with databricks/i;
