/**
 * plugins/zod.ts
 *
 * Zod compiles faster parsers with the Function constructor when it may. The
 * app's Content-Security-Policy forbids that, so the browser would report a
 * violation the first time zod tried: tell it not to try.
 */

import { z } from "zod";

z.config({ jitless: true });
