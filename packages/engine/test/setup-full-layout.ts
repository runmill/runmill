/**
 * Setup for the "full" test project: every new object is created by the
 * migration ladder, as before storage format 32. A test that needs one
 * layout whatever the project names its environment with `setLegacyLayout`.
 */
import { setLegacyLayout } from "../src/index";

setLegacyLayout("*", true);
