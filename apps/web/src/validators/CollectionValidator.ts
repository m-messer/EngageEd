import { collectionTitleSchema } from "@engageed/shared";
import { zodRule } from "./zodRule";

/** The rule for a collection's title, on both create and rename. */
export const collectionTitleRule = zodRule(collectionTitleSchema);
