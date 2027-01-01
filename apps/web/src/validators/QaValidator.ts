import { qaQuestionTextSchema } from "@engageed/shared";
import { zodRule } from "./zodRule";

/** The rule for an audience question as a student types it (F18). */
export const qaQuestionRule = zodRule(qaQuestionTextSchema);
