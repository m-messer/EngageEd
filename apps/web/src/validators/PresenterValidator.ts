import { presenterCodeSchema } from "@engageed/shared";
import { zodRule } from "./zodRule";

/** The rule for a projector code as typed: any letter case, with or without the dash and spaces. */
export const presenterCodeRule = zodRule(presenterCodeSchema);
