import { displayNameSchema, joinCodeSchema } from "@engageed/shared";
import { zodRule } from "./zodRule";

/** The rule for a join code as a student types it: any letter case, spaces around it allowed. */
export const joinCodeRule = zodRule(joinCodeSchema);

/** The rule for the display name a student joins with. */
export const displayNameRule = zodRule(displayNameSchema);
